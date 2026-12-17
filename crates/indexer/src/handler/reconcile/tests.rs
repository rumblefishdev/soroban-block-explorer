use super::*;

// -------------------------------------------------------------------
// first_ledger_to_read — where a reconcile starts (task 0553)
// -------------------------------------------------------------------

#[test]
fn a_reconcile_continues_after_the_newest_stored_ledger() {
    assert_eq!(
        first_ledger_to_read(100, "production-stellar-ledger-data"),
        Some(101)
    );
    assert_eq!(
        first_ledger_to_read(100, "aws-public-blockchain"),
        Some(101)
    );
}

#[test]
fn an_empty_lake_table_starts_at_the_first_closed_ledger() {
    assert_eq!(first_ledger_to_read(0, "aws-public-blockchain"), Some(2));
}

#[test]
fn an_empty_table_reading_our_own_bucket_waits_for_a_backfill() {
    assert_eq!(
        first_ledger_to_read(0, "production-stellar-ledger-data"),
        None
    );
}

// -------------------------------------------------------------------
// ledger_s3_key — Galexie datastore key derivation (correctness-critical:
// a wrong key reads as a gap and stalls the tail)
// -------------------------------------------------------------------

#[test]
fn ledger_s3_key_matches_galexie_scheme() {
    // Verified against a live key observed in the cutover S3 bucket.
    assert_eq!(
        ledger_s3_key("", 62_528_059),
        "FC45E5FF--62528000-62591999/FC45E5C4--62528059.xdr.zst"
    );
}

#[test]
fn ledger_s3_key_partition_boundaries() {
    // First ledger of a partition: partition start == ledger.
    assert_eq!(
        ledger_s3_key("", 62_528_000),
        "FC45E5FF--62528000-62591999/FC45E5FF--62528000.xdr.zst"
    );
    // Last ledger of the same 64000-wide partition (62528000 + 63999).
    assert_eq!(
        ledger_s3_key("", 62_591_999),
        "FC45E5FF--62528000-62591999/FC44EC00--62591999.xdr.zst"
    );
    // First ledger of the next partition rolls the partition prefix.
    assert!(ledger_s3_key("", 62_592_000).starts_with("FC44EBFF--62592000-62655999/"));
}

#[test]
fn ledger_s3_key_under_the_public_data_lake_prefix() {
    // A key listed in the public testnet data lake on 2026-09-28 (lore-0553):
    // the same Galexie scheme, one folder per network and genesis.
    assert_eq!(
        ledger_s3_key("v1.1/stellar/ledgers/testnet/2025-12-18/", 4_921_419),
        "v1.1/stellar/ledgers/testnet/2025-12-18/FFB5C7FF--4864000-4927999/FFB4E7B4--4921419.xdr.zst"
    );
}

// -------------------------------------------------------------------
// S3 failure detail — the log line is the only record of why a reconcile
// failed, and the SDK's plain Display says just "dispatch failure"
// -------------------------------------------------------------------

fn s3_client_nothing_listens_on() -> S3Client {
    let config = aws_sdk_s3::Config::builder()
        .behavior_version_latest()
        .region(aws_sdk_s3::config::Region::new("eu-central-1"))
        .credentials_provider(aws_sdk_s3::config::Credentials::new(
            "test", "test", None, None, "test",
        ))
        .endpoint_url("http://127.0.0.1:1")
        .force_path_style(true)
        .retry_config(aws_sdk_s3::config::retry::RetryConfig::disabled())
        .build();
    S3Client::from_conf(config)
}

#[tokio::test]
async fn a_failed_existence_check_logs_why_it_failed() {
    let err = s3_object_exists(&s3_client_nothing_listens_on(), "bucket", "key")
        .await
        .unwrap_err();
    assert!(err.to_string().to_lowercase().contains("refused"), "{err}");
}

#[tokio::test]
async fn a_failed_download_logs_why_it_failed() {
    let err = download_s3_object(&s3_client_nothing_listens_on(), "bucket", "key")
        .await
        .unwrap_err();
    assert!(err.to_string().to_lowercase().contains("refused"), "{err}");
}

// -------------------------------------------------------------------
// within — a step that never answers is an error, not a held reconcile
// -------------------------------------------------------------------

#[tokio::test]
async fn a_step_that_never_answers_is_a_timeout_error() {
    let never = std::future::pending::<Result<(), HandlerError>>();
    let err = within(Duration::from_millis(10), "the S3 HEAD", never)
        .await
        .unwrap_err();
    assert_eq!(err.cause(), "timeout");
    assert_eq!(err.to_string(), "the S3 HEAD did not finish in 0 s");
}

#[tokio::test]
async fn a_step_that_answers_in_time_keeps_its_result() {
    let ok = within(Duration::from_secs(5), "the S3 HEAD", async { Ok(7) }).await;
    assert_eq!(ok.unwrap(), 7);
    let failed = within(Duration::from_secs(5), "the S3 HEAD", async {
        Err::<(), _>(HandlerError::S3Download("refused".into()))
    })
    .await;
    assert_eq!(failed.unwrap_err().cause(), "s3");
}
