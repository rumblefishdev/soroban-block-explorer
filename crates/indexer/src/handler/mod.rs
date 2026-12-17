//! Lambda handler for the Ledger Processor — SQS "doorbell" sequencer.
//!
//! The SQS message is a trigger ("a file landed on S3, go work"); on mainnet
//! its body is ignored, and reading the public data lake it names the ledger
//! the indexer expects (`lake_pacing`). On each invocation the handler
//! reconciles the durable cursor — `max(sequence)` in ClickHouse — with what
//! is contiguously available on S3, and persists forward **oldest-first**
//! starting at `max + 1` (an empty database reading the lake: at the first
//! closed ledger), stopping at the first gap (next ledger not yet on S3) or
//! when a per-invocation time budget is reached. Each ledger is persisted via
//! [`db_clickhouse::persist::persist_ledger_clickhouse`] (open
//! `PartitionWriter` → write_ledger → commit), with the `ledgers` row written
//! last so a crash/timeout resumes cleanly from the new `max`.
//!
//! This gives **guaranteed ascending order without FIFO**: order comes from
//! the cursor + S3 contents (the source of truth), not from SQS delivery
//! order. It requires `reservedConcurrentExecutions = 1` — two concurrent
//! invocations would race the same cursor — which is load-bearing for
//! correctness, not a preference (see `compute-stack.ts`).
//!
//! Task 0244: the legacy 15-step PG flow (`handler::persist`) was removed.
//! The indexer drives ClickHouse only and contains no PG / sqlx code.

pub mod enrichment_publish;
pub mod ingestion_lag;
pub mod lake_pacing;
mod persist_retry;
pub mod process;
pub mod reconcile;

use lambda_runtime::{Error, LambdaEvent};
use reconcile::{HandlerState, reconcile};
use serde::{Deserialize, Serialize};
use tracing::error;

// ---------------------------------------------------------------------------
// SQS event types (S3 → SQS → Lambda, task 0241)
// ---------------------------------------------------------------------------
//
// The indexer is driven by an SQS event-source-mapping, not a direct S3
// trigger. Each message is a content-free **doorbell** — its `body` is
// ignored; it only wakes the reconcile (see module docs). We report
// per-message failures via the `ReportBatchItemFailures` response so SQS
// redelivers a failed doorbell (up to `maxReceiveCount`, then the DLQ);
// successful ones are acknowledged and deleted. `message_id` is kept only to
// name the batch-item-failure.

#[derive(Debug, Deserialize)]
pub struct SqsEvent {
    #[serde(rename = "Records")]
    pub records: Vec<SqsMessage>,
}

#[derive(Debug, Deserialize)]
pub struct SqsMessage {
    // `messageId` names a batch-item-failure on a failed reconcile. The body
    // is ignored on mainnet (see module docs); reading the public data lake,
    // the indexer paces itself through it (`lake_pacing`, task 0553).
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(default)]
    pub body: Option<String>,
}

/// Partial-batch-failure response read by the SQS event-source-mapping.
/// An empty `batch_item_failures` acknowledges (deletes) every message.
#[derive(Debug, Serialize)]
pub struct SqsBatchResponse {
    #[serde(rename = "batchItemFailures")]
    pub batch_item_failures: Vec<BatchItemFailure>,
}

#[derive(Debug, Serialize)]
pub struct BatchItemFailure {
    #[serde(rename = "itemIdentifier")]
    pub item_identifier: String,
}

// ---------------------------------------------------------------------------
// Handler error
// ---------------------------------------------------------------------------

#[derive(Debug, thiserror::Error)]
pub enum HandlerError {
    #[error("S3 download failed: {0}")]
    S3Download(String),
    #[error("parse error: {0}")]
    Parse(#[from] xdr_parser::ParseError),
    #[error("ClickHouse write failed: {0}")]
    ClickHouse(#[from] db_clickhouse::SchemaError),
    /// One step of a reconcile did not finish in its time limit
    /// (`reconcile::FILE_TIMEOUT`): a request that never answers.
    #[error("{0} did not finish in {1} s")]
    Timeout(&'static str, u64),
}

impl HandlerError {
    /// Which of the reconcile failure modes this is, for the `cause`
    /// field next to `alarm = "indexer_failure"`.
    pub fn cause(&self) -> &'static str {
        match self {
            HandlerError::S3Download(_) => "s3",
            HandlerError::Parse(_) => "parse",
            HandlerError::ClickHouse(_) => "clickhouse",
            HandlerError::Timeout(..) => "timeout",
        }
    }
}

// ---------------------------------------------------------------------------
// Lambda entry point — SQS "doorbell" sequencer (task 0241)
// ---------------------------------------------------------------------------

/// Top-level Lambda handler. The SQS message is a content-free **doorbell**
/// ("something landed on S3, go work") — the body is ignored. Each invocation
/// runs [`reconcile()`], which advances the CH cursor over the contiguous run
/// available on S3, oldest-first.
///
/// A reconcile that hits a gap or the time budget returns Ok (the doorbell is
/// acknowledged). A hard CH/S3 failure returns the message as a
/// batch-item-failure so SQS redelivers the doorbell and the next reconcile
/// resumes from the (possibly advanced) `max`.
pub async fn handler(
    event: LambdaEvent<SqsEvent>,
    state: &HandlerState,
) -> Result<SqsBatchResponse, Error> {
    let (payload, _ctx) = event.into_parts();
    let mut batch_item_failures = Vec::new();

    for msg in &payload.records {
        // On mainnet the body is irrelevant — every doorbell triggers the same
        // reconcile. batchSize is 1, so this loops once; if it ever isn't, a
        // second reconcile in the same batch is a cheap no-op (cursor already
        // moved).
        let result = match &state.pacer {
            Some(pacer) => lake_pacing::paced(state, pacer, msg.body.as_deref()).await,
            None => reconcile(state).await,
        };
        if let Err(e) = result {
            // Full error Display on purpose (policy reversed 2026-08-10,
            // lore-0455): the old sanitizer reduced the 0454 outage to the
            // undiagnosable label "ClickHouse error". Everything ClickHouse
            // could echo back is public on-chain data, so detail in logs
            // costs nothing and buys the post-incident "why". An S3 error adds
            // request ids and can name this function's AWS role: fine in the
            // account's own logs.
            // `alarm` is a machine contract, not log copy: the
            // `indexer-failures` CloudWatch metric filter keys on
            // `$.fields.alarm = "indexer_failure"`. Reword the human
            // message freely; rename this field only together with
            // `infra/src/lib/stacks/cloudwatch-stack.ts` (the
            // declared-vs-emitted infra test enforces the pair).
            // `cause` exists because all three reconcile failure modes emit
            // this one alarm field: it says which one paged (lore-0455 review).
            error!(
                alarm = "indexer_failure",
                cause = e.cause(),
                message_id = %msg.message_id,
                error = %e,
                "reconcile failed — will redeliver doorbell"
            );
            batch_item_failures.push(BatchItemFailure {
                item_identifier: msg.message_id.clone(),
            });
        }
    }

    Ok(SqsBatchResponse {
        batch_item_failures,
    })
}

// A `safe_error_message` sanitizer used to live here, reducing every error
// to a fixed label ("ClickHouse error") so no server-echoed row values could
// reach the logs. Removed 2026-08-10 (lore-0455): the database holds only
// public on-chain data, and the sanitizer's catch-all made the 2026-07-29
// outage undiagnosable — 19 minutes of failing writes logged as two words.
// Errors now log their full `Display`. Boundary of this decision: logs stay
// inside the account (CloudWatch, IAM-gated; nothing beyond alarm state
// reaches Slack). If logs ever ship to a third-party sink, re-open the
// redaction question before flipping that switch.

#[cfg(test)]
#[path = "tests/handler_tests.rs"]
mod tests;
