//! `serve`: the reconcile as a long-running service (task 0693).
//!
//! The Lambda is woken by a doorbell per file. A service has no doorbell —
//! the ingest queue goes silent once Galexie leaves S3 (0691) — so it asks
//! for the next key itself. Nothing else differs: the same [`reconcile`], one
//! runner at a time (two would race the cursor), mainnet only. Neither is
//! checked here: the cutover (task 0694) stops the Lambda before starting it.

use std::time::Duration;

use aws_sdk_cloudwatch::Client as CloudWatchClient;
use aws_sdk_cloudwatch::primitives::DateTime;
use aws_sdk_cloudwatch::types::{Dimension, MetricDatum, StandardUnit, StatisticSet};
use tracing::{error, warn};

use crate::handler::ingestion_lag::{LagStat, METRIC_NAME, MinuteLag, NAMESPACE};
use crate::handler::reconcile::{HandlerState, Reconciled, reconcile};

/// Wait before asking for the next key again when it was not there. Ledgers
/// close about every 5 s, so this adds half a second of lag on average.
const IDLE_POLL: Duration = Duration::from_secs(1);

/// Wait after a failed reconcile: about the pace at which doorbells retried
/// the Lambda. Doubled for each failure in a row, up to [`RETRY_PAUSE_MAX`]: a
/// ledger that cannot be stored is written again in part at every attempt.
const RETRY_PAUSE: Duration = Duration::from_secs(5);
const RETRY_PAUSE_MAX: Duration = Duration::from_secs(60);

/// Wait when the `ledgers` table is empty: nothing changes until a backfill
/// seeds it, and each look logs a warning.
const EMPTY_TABLE_POLL: Duration = Duration::from_secs(60);

/// The longest one reconcile may take: its own 540 s budget plus one file at
/// its limit (`reconcile::FILE_TIMEOUT`) and a margin. The Lambda's function
/// timeout did this. Each step has its own limit, so this is a backstop.
const RECONCILE_TIMEOUT: Duration = Duration::from_secs(720);

/// How often recorded lag is sent. The stall alarm reads one-minute periods,
/// so a datapoint must not arrive a minute late.
const LAG_SEND_EVERY: Duration = Duration::from_secs(15);

/// The longest one `PutMetricData` may take, so that a call that never
/// answers cannot hold back the next ones.
const LAG_SEND_TIMEOUT: Duration = Duration::from_secs(10);

/// Reconcile until `state.stop` is set. A failure is logged and retried from
/// the cursor; it never ends the process, and nothing is skipped: a ledger
/// that cannot be stored holds the cursor until `*-ingestion-stall` pages, as
/// in the Lambda.
///
/// A stop is taken between files, never inside one. A ledger's `ledgers` row
/// is written last, so a process killed before it repeats the ledger; but a
/// file's enrichment candidates are published after that row, and a kill in
/// between loses them. So SIGTERM sets `stop`, and SIGKILL stays the only
/// way to lose them.
pub async fn run(state: &HandlerState) {
    let mut stop = state.stop.clone();
    let mut failures_in_a_row = 0u32;
    loop {
        if *stop.borrow() {
            return;
        }
        // Dropping a reconcile mid-ledger is a kill mid-ledger: safe, as above.
        let outcome = tokio::time::timeout(RECONCILE_TIMEOUT, reconcile(state)).await;
        // `alarm` and `cause` as the Lambda's handler logs them, so the line
        // reads the same wherever the reconcile runs.
        match &outcome {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => error!(
                alarm = "indexer_failure",
                cause = e.cause(),
                error = %e,
                "reconcile failed — retrying"
            ),
            Err(_) => error!(
                alarm = "indexer_failure",
                cause = "timeout",
                seconds = RECONCILE_TIMEOUT.as_secs(),
                "reconcile did not finish — abandoned, retrying"
            ),
        }
        let pause = match outcome {
            Ok(Ok(reconciled)) => {
                failures_in_a_row = 0;
                pause_after(reconciled)
            }
            _ => {
                failures_in_a_row += 1;
                retry_pause(failures_in_a_row)
            }
        };
        tokio::select! {
            () = tokio::time::sleep(pause) => {}
            // `Err` is a dropped sender that never asked: keep sleeping.
            Ok(_) = stop.wait_for(|asked| *asked) => return,
        }
    }
}

/// A reconcile that stored something may have stopped at its time budget, so
/// the next one starts at once; one that found nothing waits for the file.
fn pause_after(reconciled: Reconciled) -> Duration {
    match reconciled {
        Reconciled { persisted: 1.., .. } => Duration::ZERO,
        Reconciled { newest: ..=0, .. } => EMPTY_TABLE_POLL,
        _ => IDLE_POLL,
    }
}

/// The wait after the `failures_in_a_row`-th failure: 5, 10, 20, 40, 60 s.
fn retry_pause(failures_in_a_row: u32) -> Duration {
    let doublings = failures_in_a_row.saturating_sub(1).min(8);
    (RETRY_PAUSE * 2u32.pow(doublings)).min(RETRY_PAUSE_MAX)
}

/// `serve` reads our own ledger bucket only. Testnet reads the public data
/// lake and stays a Lambda: the lake sends no events and the Lambda paces
/// itself through its queue, which `serve` does not do.
pub fn check_reads_own_bucket(bucket: &str, archive_prefix: Option<&str>) -> Result<(), String> {
    if bucket == xdr_parser::public_archive::PUBLIC_BUCKET {
        return Err(format!(
            "BUCKET_NAME is `{bucket}`, the public data lake: serve reads only our own bucket"
        ));
    }
    if let Some(prefix) = archive_prefix {
        return Err(format!(
            "PUBLIC_ARCHIVE_PREFIX is `{prefix}`: a ledger folder is read only from the public \
             data lake, which serve does not read"
        ));
    }
    Ok(())
}

/// Send the recorded `IngestionLagSeconds` to CloudWatch every few seconds,
/// forever.
///
/// Its own task, not a step after `reconcile`: one reconcile can run for nine
/// minutes while catching up, and lag sent that late would page the stall
/// alarm during a healthy catch-up.
pub async fn send_lag_each_interval(
    cloudwatch: CloudWatchClient,
    env_name: String,
    lag: MinuteLag,
) -> ! {
    loop {
        tokio::time::sleep(LAG_SEND_EVERY).await;
        let recorded = lag.take();
        if recorded.is_empty() {
            continue;
        }
        let data = recorded
            .iter()
            .map(|(minute, stat)| lag_datum(&env_name, *minute, stat))
            .collect();
        let send = cloudwatch
            .put_metric_data()
            .namespace(NAMESPACE)
            .set_metric_data(Some(data))
            .send();
        // Best-effort, as every lag publish has been: the reconcile goes on,
        // and if this lasts the missing datapoints page the alarm.
        let failure = match tokio::time::timeout(LAG_SEND_TIMEOUT, send).await {
            Ok(Ok(_)) => continue,
            Ok(Err(e)) => aws_sdk_cloudwatch::error::DisplayErrorContext(&e).to_string(),
            Err(_) => format!("no answer in {} s", LAG_SEND_TIMEOUT.as_secs()),
        };
        warn!(
            error = %failure,
            minutes = recorded.len(),
            "sending IngestionLagSeconds failed — kept for the next attempt"
        );
        lag.put_back(recorded);
    }
}

/// What one minute recorded since the last send, as a datum of the series the
/// EMF line fed: same name, unit and single `Environment` dimension, stamped
/// with the minute it measured.
fn lag_datum(env_name: &str, minute: i64, stat: &LagStat) -> MetricDatum {
    MetricDatum::builder()
        .metric_name(METRIC_NAME)
        .timestamp(DateTime::from_secs(minute * 60))
        .unit(StandardUnit::Seconds)
        .dimensions(
            Dimension::builder()
                .name("Environment")
                .value(env_name)
                .build(),
        )
        .statistic_values(
            StatisticSet::builder()
                .sample_count(stat.samples as f64)
                .sum(stat.sum as f64)
                .minimum(stat.min as f64)
                .maximum(stat.max as f64)
                .build(),
        )
        .build()
}

#[cfg(test)]
mod tests;
