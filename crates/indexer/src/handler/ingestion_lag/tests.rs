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
