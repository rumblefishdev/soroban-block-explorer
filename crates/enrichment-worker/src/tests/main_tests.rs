//! Unit tests of the Lambda glue:
//!   - `classify_outcome` ack-vs-retry → `BatchItemFailure`
//!   - `require_message_id` rejection of malformed records
//!
//! The per-message logic is tested with the library (`lib_tests.rs`).
use super::*;
use enrichment_shared::enrich_and_persist::EnrichError;

fn record(message_id: Option<&str>, body: Option<&str>) -> SqsMessage {
    SqsMessage {
        message_id: message_id.map(str::to_owned),
        receipt_handle: None,
        body: body.map(str::to_owned),
        md5_of_body: None,
        md5_of_message_attributes: None,
        attributes: Default::default(),
        message_attributes: Default::default(),
        event_source_arn: None,
        event_source: None,
        aws_region: None,
    }
}

// -- classify_outcome --------------------------------------------

#[test]
fn classify_outcome_acks_ok() {
    assert!(classify_outcome("m-1", Ok(())).is_none());
}

#[test]
fn classify_outcome_acks_permanent_error() {
    let outcome = Err(RecordError::Permanent("bad json".to_owned()));
    assert!(classify_outcome("m-1", outcome).is_none());
}

#[test]
fn classify_outcome_emits_partial_failure_on_transient_error() {
    let outcome = Err(RecordError::Transient(EnrichError::Transient(
        "5xx from issuer".to_owned(),
    )));
    let failure = classify_outcome("m-42", outcome).expect("partial failure");
    assert_eq!(failure.item_identifier, "m-42");
}

#[test]
fn classify_outcome_emits_partial_failure_on_database_error() {
    // `Custom` is the cheapest ClickHouse error variant to construct;
    // the bucket assertion is what we care about, not the exact error.
    let outcome = Err(RecordError::Transient(EnrichError::Database(
        clickhouse::error::Error::Custom("pool timed out".to_owned()),
    )));
    let failure = classify_outcome("m-99", outcome).expect("partial failure");
    assert_eq!(failure.item_identifier, "m-99");
}

// -- require_message_id ------------------------------------------

#[test]
fn require_message_id_returns_id_when_present() {
    let r = record(Some("abc-123"), Some(""));
    assert_eq!(require_message_id(&r).expect("ok"), "abc-123");
}

#[test]
fn require_message_id_errors_when_missing() {
    let r = record(None, Some(""));
    assert!(require_message_id(&r).is_err());
}
