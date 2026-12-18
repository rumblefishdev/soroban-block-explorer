//! Type-1 enrichment worker Lambda.
//!
//! SQS event source mapping → batches of `SqsEvent` records → each record
//! handled by [`enrichment_worker::handle_body`], shared with `serve`.
//!
//! - Batch failure model: each record is processed independently. A
//!   per-record failure is reported via `BatchItemFailures` so SQS
//!   redelivers only the failed messages, not the whole batch (the
//!   `ReportBatchItemFailures` response feature on the event source
//!   mapping).
//! - Cold start: build the mTLS ClickHouse client (same bundle path as the
//!   indexer Lambda) + a single `Sep1Fetcher` / `NftTokenUriFetcher`; reuse
//!   all three across handler invocations.

use std::sync::Arc;

use aws_lambda_events::event::sqs::{BatchItemFailure, SqsBatchResponse, SqsEvent, SqsMessage};
use enrichment_shared::nft_token_uri::NftTokenUriFetcher;
use enrichment_shared::sep1::Sep1Fetcher;
use enrichment_worker::{RecordError, WorkerState, acknowledge, handle_body};
use lambda_runtime::{Error, LambdaEvent, service_fn};
use tracing::{error, info, instrument};

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .json()
        .init();

    info!("enrichment-worker cold start — building mTLS ClickHouse client");

    // Same mTLS bundle path as the indexer Lambda (MTLS_SECRET_NAME +
    // CH_DOMAIN → Secrets extension → rustls client). Writes land in the
    // enrichment side tables (ADR 0050); the indexer-owned tables are
    // never touched by this worker.
    let client = db_clickhouse::mtls::client_from_lambda_env(&db_clickhouse::database_from_env())
        .await
        .map_err(|e| format!("failed to build mTLS ClickHouse client: {e}"))?;
    let sep1 = Sep1Fetcher::new()?;
    let nft_token_uri = NftTokenUriFetcher::new()?;
    let state = Arc::new(WorkerState {
        client,
        sep1,
        nft_token_uri,
    });

    info!("enrichment-worker ready — starting Lambda runtime");

    lambda_runtime::run(service_fn(move |event: LambdaEvent<SqsEvent>| {
        let state = Arc::clone(&state);
        async move { handle_event(event, state).await }
    }))
    .await
}

#[instrument(skip(event, state), fields(records = event.payload.records.len()))]
async fn handle_event(
    event: LambdaEvent<SqsEvent>,
    state: Arc<WorkerState>,
) -> Result<SqsBatchResponse, Error> {
    let mut failures = Vec::new();

    for record in event.payload.records {
        let message_id = require_message_id(&record)?;
        let outcome = handle_body(record.body.as_deref(), &state).await;
        if let Some(failure) = classify_outcome(&message_id, outcome) {
            failures.push(failure);
        }
    }

    Ok(SqsBatchResponse {
        batch_item_failures: failures,
    })
}

/// Pull a record's `message_id` or fail the whole invocation.
///
/// SQS partial-batch reporting requires `item_identifier` to match
/// the record's messageId exactly — a wrong / synthetic value is
/// treated as "successfully processed" by the broker and the record
/// is silently deleted. A missing `message_id` is a Lambda event-shape
/// contract violation (AWS always sets it); failing the whole
/// invocation forces SQS to redrive the entire batch instead of
/// risking lost enrichment attempts.
fn require_message_id(record: &SqsMessage) -> Result<String, Error> {
    match record.message_id.clone() {
        Some(id) => Ok(id),
        None => {
            error!("SQS record missing message_id; failing invocation to force batch redrive");
            Err("SQS record missing message_id".into())
        }
    }
}

/// Map a per-record outcome onto the SQS partial-batch contract: a record
/// [`acknowledge`] would not delete becomes a `BatchItemFailure`.
fn classify_outcome(
    message_id: &str,
    outcome: Result<(), RecordError>,
) -> Option<BatchItemFailure> {
    (!acknowledge(message_id, outcome)).then(|| BatchItemFailure {
        item_identifier: message_id.to_owned(),
    })
}

#[cfg(test)]
#[path = "tests/main_tests.rs"]
mod tests;
