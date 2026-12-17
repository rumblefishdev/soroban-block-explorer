use super::*;

fn reconciled(persisted: u64, newest: i64) -> Reconciled {
    Reconciled { persisted, newest }
}

#[test]
fn a_reconcile_that_stored_ledgers_is_followed_at_once() {
    assert_eq!(pause_after(reconciled(3, 100)), Duration::ZERO);
}

#[test]
fn a_reconcile_that_found_nothing_waits_for_the_next_file() {
    assert_eq!(pause_after(reconciled(0, 100)), IDLE_POLL);
}

#[test]
fn an_empty_table_is_looked_at_once_a_minute() {
    assert_eq!(pause_after(reconciled(0, 0)), EMPTY_TABLE_POLL);
}

#[test]
fn failures_in_a_row_are_retried_ever_later_up_to_a_minute() {
    let secs: Vec<u64> = (1..=6).map(|n| retry_pause(n).as_secs()).collect();
    assert_eq!(secs, vec![5, 10, 20, 40, 60, 60]);
    assert_eq!(retry_pause(u32::MAX), RETRY_PAUSE_MAX);
}

#[test]
fn our_own_bucket_is_accepted() {
    assert!(check_reads_own_bucket("production-stellar-ledger-data", None).is_ok());
}

#[test]
fn the_public_data_lake_is_refused() {
    let err = check_reads_own_bucket("aws-public-blockchain", None).unwrap_err();
    assert!(err.contains("aws-public-blockchain"), "{err}");
}

#[test]
fn a_ledger_folder_is_refused() {
    let folder = "v1.1/stellar/ledgers/testnet/2025-12-18";
    let err = check_reads_own_bucket("production-stellar-ledger-data", Some(folder)).unwrap_err();
    assert!(err.contains(folder), "{err}");
}

#[test]
fn a_minute_is_sent_as_the_series_the_alarm_reads() {
    let stat = LagStat {
        samples: 12,
        sum: 60,
        min: 3,
        max: 9,
    };
    // Minute 29_400_000 starts at 1_764_000_000 s.
    let datum = lag_datum("production", 29_400_000, &stat);
    assert_eq!(datum.metric_name(), Some("IngestionLagSeconds"));
    assert_eq!(datum.unit(), Some(&StandardUnit::Seconds));
    assert_eq!(datum.timestamp().map(|t| t.secs()), Some(1_764_000_000));
    let dimensions = datum.dimensions();
    assert_eq!(dimensions.len(), 1, "the alarm names exactly one dimension");
    assert_eq!(dimensions[0].name(), Some("Environment"));
    assert_eq!(dimensions[0].value(), Some("production"));
    let values = datum.statistic_values().expect("a statistic set");
    assert_eq!(values.sample_count(), Some(12.0));
    assert_eq!(values.sum(), Some(60.0));
    assert_eq!(values.minimum(), Some(3.0));
    assert_eq!(values.maximum(), Some(9.0));
    assert!(datum.value().is_none(), "one datum, not a value and a set");
}
