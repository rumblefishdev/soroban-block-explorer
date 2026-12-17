#[test]
fn ingestion_lag_clamps_and_computes() {
    assert_eq!(super::ingestion_lag_secs(1_000, 970), 30);
    assert_eq!(super::ingestion_lag_secs(1_000, 1_005), 0); // clock skew → 0
}

#[test]
fn ingestion_lag_emf_matches_the_alarm() {
    let v = super::ingestion_lag_emf("production", 4, 1_764_000_000_000);
    let m = &v["_aws"]["CloudWatchMetrics"][0];
    assert_eq!(m["Namespace"], "SorobanBlockExplorer/Indexer");
    assert_eq!(m["Dimensions"], serde_json::json!([["Environment"]]));
    assert_eq!(m["Metrics"][0]["Name"], "IngestionLagSeconds");
    assert_eq!(m["Metrics"][0]["Unit"], "Seconds");
    assert_eq!(v["_aws"]["Timestamp"], 1_764_000_000_000_u64);
    assert_eq!(v["Environment"], "production");
    assert_eq!(v["IngestionLagSeconds"], 4);
    // One log event per line.
    assert!(!v.to_string().contains('\n'));
}

// -------------------------------------------------------------------
// MinuteLag — what `serve` sends instead of a datapoint per ledger
// -------------------------------------------------------------------

use super::{LagStat, MinuteLag};

#[test]
fn a_minute_keeps_the_statistics_of_its_ledgers() {
    let lag = MinuteLag::default();
    lag.add(600, 5);
    lag.add(630, 3);
    lag.add(659, 9);
    let sent = lag.take();
    assert_eq!(
        sent.get(&10),
        Some(&LagStat {
            samples: 3,
            sum: 17,
            min: 3,
            max: 9
        })
    );
    assert_eq!(sent.len(), 1);
}

#[test]
fn what_was_taken_is_not_sent_again() {
    // A minute goes out in parts; CloudWatch adds them up.
    let lag = MinuteLag::default();
    lag.add(600, 5);
    assert_eq!(lag.take()[&10].samples, 1);
    lag.add(610, 4);
    let sent = lag.take();
    assert_eq!(sent[&10], LagStat::of(4));
    assert!(lag.take().is_empty());
}

#[test]
fn a_minute_without_ledgers_is_absent_not_zero() {
    // Silence must reach the stall alarm as missing data.
    let lag = MinuteLag::default();
    lag.add(600, 5);
    lag.add(780, 5);
    let sent = lag.take();
    assert_eq!(sent.keys().copied().collect::<Vec<_>>(), vec![10, 13]);
}

#[test]
fn a_refused_part_joins_what_its_minute_recorded_meanwhile() {
    let lag = MinuteLag::default();
    lag.add(600, 5);
    let unsent = lag.take();
    lag.add(610, 9);
    lag.add(661, 7);
    lag.put_back(unsent);
    let sent = lag.take();
    assert_eq!(
        sent[&10],
        LagStat {
            samples: 2,
            sum: 14,
            min: 5,
            max: 9
        }
    );
    assert_eq!(sent[&11], LagStat::of(7));
}

#[test]
fn unsent_minutes_are_bounded_and_the_oldest_go_first() {
    let lag = MinuteLag::default();
    for minute in 0..200 {
        lag.add(minute * 60, 1);
    }
    lag.put_back(lag.take());
    let kept = lag.take();
    assert_eq!(kept.len(), 120);
    assert_eq!(kept.keys().next(), Some(&80));
}
