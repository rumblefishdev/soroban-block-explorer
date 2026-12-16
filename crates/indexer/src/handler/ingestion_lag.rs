//! `IngestionLagSeconds`: how long after its close each ledger was stored.

use std::io::Write;
use std::time::Duration;
use tracing::warn;

/// Wall-clock ingestion lag in seconds, clamped to 0. The clamp guards clock
/// skew where a validator's ledger close time is briefly ahead of this host's
/// clock (would otherwise report a spurious negative lag).
fn ingestion_lag_secs(now_secs: i64, ledger_closed_at_secs: i64) -> i64 {
    (now_secs - ledger_closed_at_secs).max(0)
}

/// `IngestionLagSeconds` as one EMF line on stdout (task 0673): CloudWatch
/// Logs turns it into the metric, with no PutMetricData call per ledger.
/// Wall-clock seconds between ledger close and this write; feeds
/// `*-ingestion-stall`, the dashboards' lag widget and the SCF 7-day report.
pub(super) fn emit_ingestion_lag(ledger_closed_at_secs: i64) {
    let env_name = std::env::var("ENV_NAME").unwrap_or_else(|_| "unknown".to_string());
    // A clock before the epoch falls back to the close time: lag 0 and a
    // Timestamp CloudWatch accepts (0 would be dropped as too old).
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_else(|_| Duration::from_secs(ledger_closed_at_secs.max(0) as u64));
    let now_secs = i64::try_from(now.as_secs()).unwrap_or(ledger_closed_at_secs);
    let lag_secs = ingestion_lag_secs(now_secs, ledger_closed_at_secs);
    // A raw line, not `tracing`: EMF must be the whole log event, and the
    // tracing formatter wraps fields in its own JSON. Best-effort, as the
    // PutMetricData call was: a failed write warns, it does not panic the
    // batch the way `println!` would.
    let line = ingestion_lag_emf(&env_name, lag_secs, now.as_millis());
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
                "Namespace": "SorobanBlockExplorer/Indexer",
                "Dimensions": [["Environment"]],
                "Metrics": [{ "Name": "IngestionLagSeconds", "Unit": "Seconds" }],
            }],
        },
        "Environment": env_name,
        "IngestionLagSeconds": lag_secs,
    })
}

#[cfg(test)]
mod tests;
