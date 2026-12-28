//! `IngestionLagSeconds`: how long after its close each ledger was stored.
//!
//! The measure is one; where it goes depends on who runs the reconcile
//! ([`LagSink`]). The Lambda prints an EMF line per ledger. `serve` has no
//! log pipeline to CloudWatch, so it keeps per-minute statistics and sends
//! them itself every few seconds (`crate::serve`).

use std::collections::BTreeMap;
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tracing::warn;

pub const NAMESPACE: &str = "SorobanBlockExplorer/Indexer";
pub const METRIC_NAME: &str = "IngestionLagSeconds";

/// Where a stored ledger's lag is recorded.
#[derive(Clone)]
pub enum LagSink {
    /// One EMF line on stdout per ledger (task 0673): CloudWatch Logs turns
    /// it into the metric. The Lambda.
    Emf,
    /// Per-minute statistics kept in memory until `serve` sends them (task
    /// 0693).
    Minutes(MinuteLag),
}

impl LagSink {
    /// Record the lag of a ledger stored just now. Wall-clock seconds between
    /// ledger close and this call; feeds `*-ingestion-stall`, the dashboards'
    /// lag widget and the SCF 7-day report.
    pub(super) fn record(&self, ledger_closed_at_secs: i64) {
        // A clock before the epoch falls back to the close time: lag 0 and a
        // Timestamp CloudWatch accepts (0 would be dropped as too old).
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_else(|_| Duration::from_secs(ledger_closed_at_secs.max(0) as u64));
        let now_secs = i64::try_from(now.as_secs()).unwrap_or(ledger_closed_at_secs);
        let lag_secs = ingestion_lag_secs(now_secs, ledger_closed_at_secs);
        match self {
            Self::Emf => emit_emf(lag_secs, now.as_millis()),
            Self::Minutes(minutes) => minutes.add(now_secs, lag_secs),
        }
    }
}

/// Wall-clock ingestion lag in seconds, clamped to 0. The clamp guards clock
/// skew where a validator's ledger close time is briefly ahead of this host's
/// clock (would otherwise report a spurious negative lag).
fn ingestion_lag_secs(now_secs: i64, ledger_closed_at_secs: i64) -> i64 {
    (now_secs - ledger_closed_at_secs).max(0)
}

fn emit_emf(lag_secs: i64, timestamp_ms: u128) {
    let env_name = std::env::var("ENV_NAME").unwrap_or_else(|_| "unknown".to_string());
    // A raw line, not `tracing`: EMF must be the whole log event, and the
    // tracing formatter wraps fields in its own JSON. Best-effort, as the
    // PutMetricData call was: a failed write warns, it does not panic the
    // batch the way `println!` would.
    let line = ingestion_lag_emf(&env_name, lag_secs, timestamp_ms);
    if let Err(e) = writeln!(std::io::stdout().lock(), "{line}") {
        warn!(error = %e, "failed to write the IngestionLagSeconds EMF line");
    }
}

/// The EMF document: namespace, metric name, unit and `Environment`
/// dimension as the PutMetricData call had them.
fn ingestion_lag_emf(env_name: &str, lag_secs: i64, timestamp_ms: u128) -> serde_json::Value {
    serde_json::json!({
        "_aws": {
            "Timestamp": timestamp_ms as u64,
            "CloudWatchMetrics": [{
                "Namespace": NAMESPACE,
                "Dimensions": [["Environment"]],
                "Metrics": [{ "Name": METRIC_NAME, "Unit": "Seconds" }],
            }],
        },
        "Environment": env_name,
        "IngestionLagSeconds": lag_secs,
    })
}

/// One minute's lag samples as CloudWatch's statistic set: what a reader of
/// Maximum, Average or SampleCount over a period of a minute or more gets
/// from the per-ledger datapoints. Percentiles are lost; nothing reads them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LagStat {
    pub samples: u64,
    pub sum: i64,
    pub min: i64,
    pub max: i64,
}

impl LagStat {
    fn of(lag_secs: i64) -> Self {
        Self {
            samples: 1,
            sum: lag_secs,
            min: lag_secs,
            max: lag_secs,
        }
    }

    fn merge(&mut self, other: Self) {
        self.samples += other.samples;
        self.sum += other.sum;
        self.min = self.min.min(other.min);
        self.max = self.max.max(other.max);
    }
}

/// Lag statistics per UTC minute (unix seconds / 60), shared between the
/// reconcile that measures and the task that sends.
#[derive(Clone, Default)]
pub struct MinuteLag(Arc<Mutex<BTreeMap<i64, LagStat>>>);

/// Minutes kept while CloudWatch refuses them. Past this the oldest go: a
/// stall alarm that has been silent for two hours has already paged.
const MAX_UNSENT_MINUTES: usize = 120;

impl MinuteLag {
    fn add(&self, now_secs: i64, lag_secs: i64) {
        self.merge_in(now_secs.div_euclid(60), LagStat::of(lag_secs));
    }

    fn merge_in(&self, minute: i64, stat: LagStat) {
        let mut minutes = self.0.lock().unwrap_or_else(|e| e.into_inner());
        minutes
            .entry(minute)
            .and_modify(|s| s.merge(stat))
            .or_insert(stat);
    }

    /// Remove and return everything recorded so far, the running minute
    /// included: CloudWatch adds the statistic sets it gets for one minute, so
    /// a minute may be sent in parts. A minute with no stored ledger is
    /// absent: silence must stay missing data, which the stall alarm treats as
    /// breaching.
    pub fn take(&self) -> BTreeMap<i64, LagStat> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Put back what a failed send returned, for the next attempt, joined
    /// with whatever the same minutes recorded meanwhile.
    pub fn put_back(&self, unsent: BTreeMap<i64, LagStat>) {
        for (minute, stat) in unsent {
            self.merge_in(minute, stat);
        }
        let mut minutes = self.0.lock().unwrap_or_else(|e| e.into_inner());
        while minutes.len() > MAX_UNSENT_MINUTES {
            minutes.pop_first();
        }
    }
}

#[cfg(test)]
mod tests;
