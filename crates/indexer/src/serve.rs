//! `serve`: the reconcile as a long-running service (task 0693).
//!
//! The Lambda is woken by a doorbell per file. A service has no doorbell —
//! the ingest queue goes silent once Galexie leaves S3 (0691) — so it asks
//! for the next key itself. Nothing else differs: the same [`reconcile`], one
//! runner at a time (two would race the cursor), mainnet only.

use std::time::Duration;

use aws_sdk_cloudwatch::Client as CloudWatchClient;
use aws_sdk_cloudwatch::primitives::DateTime;
use aws_sdk_cloudwatch::types::{Dimension, MetricDatum, StandardUnit, StatisticSet};
use tracing::{error, warn};

use crate::handler::HandlerError;
use crate::handler::ingestion_lag::{LagStat, METRIC_NAME, MinuteLag, NAMESPACE};
use crate::handler::reconcile::{HandlerState, Reconciled, reconcile};

/// Wait before asking for the next key again when it was not there. Ledgers
/// close about every 5 s, so this adds half a second of lag on average.
const IDLE_POLL: Duration = Duration::from_secs(1);

/// Wait after a failed reconcile: about the pace at which doorbells retried
/// the Lambda.
const RETRY_PAUSE: Duration = Duration::from_secs(5);

/// The longest one reconcile may take: its own 540 s budget plus a ledger. The
/// Lambda's function timeout did this; without it a request that never
/// answers would hold the loop for good.
const RECONCILE_TIMEOUT: Duration = Duration::from_secs(600);

/// How often recorded lag is sent. The stall alarm reads one-minute periods,
/// so a datapoint must not arrive a minute late.
const LAG_SEND_EVERY: Duration = Duration::from_secs(15);

/// The longest one `PutMetricData` may take, so that a call that never
/// answers cannot hold back the next ones.
const LAG_SEND_TIMEOUT: Duration = Duration::from_secs(10);

/// Reconcile forever. A failure is logged and retried from the cursor; it
/// never ends the process, and nothing is skipped: a ledger that cannot be
/// stored holds the cursor until `*-ingestion-stall` pages, as in the Lambda.
///
/// No signal handling: a ledger's `ledgers` row is written last, so a process
/// killed mid-ledger repeats that ledger on restart. The container runs with
/// an init as PID 1 so that SIGTERM ends it at once.
pub async fn run(state: &HandlerState) -> ! {
    loop {
        // Dropping a reconcile mid-ledger is a kill mid-ledger: safe, as above.
        let pause = match tokio::time::timeout(RECONCILE_TIMEOUT, reconcile(state)).await {
            Ok(outcome) => {
                if let Err(e) = &outcome {
                    // `alarm` and `cause` as the Lambda's handler logs them, so
                    // the line reads the same wherever the reconcile runs.
                    error!(
                        alarm = "indexer_failure",
                        cause = e.cause(),
                        error = %e,
                        "reconcile failed — retrying"
                    );
                }
                pause_after(&outcome)
            }
            Err(_) => {
                error!(
                    alarm = "indexer_failure",
                    cause = "timeout",
                    seconds = RECONCILE_TIMEOUT.as_secs(),
                    "reconcile did not finish — abandoned, retrying"
                );
                RETRY_PAUSE
            }
        };
        tokio::time::sleep(pause).await;
    }
}

/// A reconcile that stored something may have stopped at its time budget, so
/// the next one starts at once; one that found nothing waits for the file.
fn pause_after(outcome: &Result<Reconciled, HandlerError>) -> Duration {
    match outcome {
        Ok(r) if r.persisted > 0 => Duration::ZERO,
        Ok(_) => IDLE_POLL,
        Err(_) => RETRY_PAUSE,
    }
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
