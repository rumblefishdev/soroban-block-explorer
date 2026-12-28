//! What the enrichment worker does with one queue message, whoever received
//! it: the Lambda (`main.rs`, an event source mapping) or `serve` (task 0695,
//! its own `ReceiveMessage` loop on the box).
//!
//! Per task 0191 (write path ported PG → CH, task 0231):
//! - Writes are INSERTs into the ClickHouse enrichment side tables
//!   (`asset_enrichment` / `nft_enrichment`, ADR 0050) with `version =
//!   now_ms` — `ReplacingMergeTree` keeps the latest write per key
//!   (latest-wins). The indexer-owned tables are never touched. Per-key
//!   fetch + sentinel rules live in `enrichment_shared::enrich_and_persist::*`.
//! - A message is acked (deleted) after success or a permanent error, and
//!   left for SQS to redeliver after a transient one, which reaches the DLQ
//!   after `maxReceiveCount` deliveries.
//!
//! Future kinds (e.g. `lp_tvl`) plug in by adding a variant to
//! `EnrichmentMessage` + a `match` arm + the fn in `enrichment-shared`.

use enrichment_shared::enrich_and_persist::nft_token_uri::enrich_nft_token_uri;
use enrichment_shared::enrich_and_persist::sep1_assets::enrich_asset_from_sep1;
use enrichment_shared::enrich_and_persist::{EnrichError, EnrichmentMessage};
use enrichment_shared::nft_token_uri::NftTokenUriFetcher;
use enrichment_shared::sep1::Sep1Fetcher;
use tracing::error;

pub mod serve;

/// Built once per process and reused for every message: the fetchers keep
/// their caches between messages.
pub struct WorkerState {
    pub client: clickhouse::Client,
    pub sep1: Sep1Fetcher,
    pub nft_token_uri: NftTokenUriFetcher,
}

pub async fn handle_body(body: Option<&str>, state: &WorkerState) -> Result<(), RecordError> {
    match parse_body(body)? {
        EnrichmentMessage::Sep1Assets(key) => {
            enrich_asset_from_sep1(&state.client, key, &state.sep1).await?;
            Ok(())
        }
        EnrichmentMessage::NftTokenUri(key) => {
            enrich_nft_token_uri(&state.client, key, &state.nft_token_uri).await?;
            Ok(())
        }
    }
}

/// Decode an `EnrichmentMessage` from an SQS message body.
///
/// Missing body, unknown `kind`, missing variant fields, and any
/// other deserialisation failure surface as `RecordError::Permanent`
/// — the producer is the only writer to this queue, so a malformed
/// body is a producer bug and retrying it won't help.
pub fn parse_body(body: Option<&str>) -> Result<EnrichmentMessage, RecordError> {
    let body = body.ok_or_else(|| RecordError::Permanent("SQS record had no body".to_owned()))?;
    serde_json::from_str(body)
        .map_err(|e| RecordError::Permanent(format!("malformed enrichment JSON: {e}")))
}

/// Whether the message is done with and may be deleted.
///
/// `Ok` and `Permanent` ack the message: `Permanent` errors won't recover on
/// retry, so ack-and-log avoids burning the SQS retry budget. `Transient`
/// errors leave it for SQS to redeliver per `maxReceiveCount`, which only
/// escalates to the DLQ on sustained outage.
pub fn acknowledge(message_id: &str, outcome: Result<(), RecordError>) -> bool {
    match outcome {
        Ok(()) => true,
        Err(RecordError::Permanent(e)) => {
            error!(
                message_id = %message_id,
                "permanent record error: {e}; acking without retry"
            );
            true
        }
        Err(RecordError::Transient(e)) => {
            error!(
                message_id = %message_id,
                "transient enrichment failure: {e}; left for redelivery"
            );
            false
        }
    }
}

/// Two-bucket error split mirrors the worker's retry semantics:
/// `Permanent` is acked (no retry), `Transient` triggers a SQS retry.
#[derive(Debug, thiserror::Error)]
pub enum RecordError {
    #[error("permanent: {0}")]
    Permanent(String),
    #[error("transient: {0}")]
    Transient(#[from] EnrichError),
}

#[cfg(test)]
#[path = "tests/lib_tests.rs"]
mod tests;
