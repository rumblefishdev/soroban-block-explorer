use super::*;

/// The full error Display must survive into the rendered string —
/// the sanitizer that used to strip it made the 2026-07-29 outage
/// undiagnosable. Guards against a well-meaning re-introduction.
#[test]
fn handler_error_display_keeps_ch_detail() {
    let body = "Code: 252. DB::Exception: Too many parts (5000)";
    let err = HandlerError::ClickHouse(db_clickhouse::SchemaError::Query(
        clickhouse::error::Error::BadResponse(body.to_string()),
    ));
    let rendered = err.to_string();
    assert!(rendered.contains("Code: 252"));
    assert!(rendered.contains("Too many parts"));
}
