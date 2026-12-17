//! One reconcile: advance the ClickHouse cursor over the ledgers contiguously
//! available in the bucket, oldest-first (the module docs of [`super`] say
//! why). The Lambda's doorbell handler calls it; it holds no Lambda types.

use aws_sdk_s3::Client as S3Client;
use aws_sdk_s3::error::DisplayErrorContext;
use domain::ClassificationCache;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

use super::ingestion_lag::LagSink;
use super::persist_retry::persist_with_retry;
use super::{HandlerError, enrichment_publish, lake_pacing, process};

// ---------------------------------------------------------------------------
// Shared state passed to every invocation
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct HandlerState {
    pub s3_client: S3Client,
    /// Ledger bucket name (`BUCKET_NAME` env, set by `compute-stack.ts`).
    /// The doorbell handler derives object keys from ledger numbers and
    /// HEAD/GETs them against this bucket — it does not read the S3 event.
    pub bucket: String,
    /// Key prefix inside [`Self::bucket`], ending in `/`. Empty on mainnet,
    /// whose Galexie writes at the bucket root; the network's folder when the
    /// bucket is the public data lake (testnet).
    pub key_prefix: String,
    /// ClickHouse client (mTLS to Hetzner via Caddy). Construction lives
    /// in `main.rs` cold start; cloning is cheap (the underlying
    /// `hyper-util` pool is `Arc`-shared).
    pub ch_client: clickhouse::Client,
    /// Type-1 enrichment SQS publisher (task 0191; CH-repointed in 0231 step 6).
    /// **Live** — per batch it runs the ClickHouse anti-join against
    /// `*_enrichment` and publishes the misses (SEP-1 assets + NFT `token_uri`);
    /// see `enrichment_publish.rs`. (Operationally the consumer worker is gated
    /// off in prod until the 0301 rollout — the producer still publishes, so the
    /// worker must be enabled or the producer gated to avoid SQS age-out.)
    pub enrichment_publisher: enrichment_publish::Publisher,
    /// Task 0283 live G9 — per-warm-container NFT-routing verdict cache. Lazy,
    /// never caches `Other`; collapses the cross-ledger verdict lookup to one
    /// batched query per first sighting of a contract. Cloning shares the inner
    /// `Arc`, so all invocations on a warm container share the memo.
    pub classification_cache: ClassificationCache,
    /// Present only when reading the public data lake (task 0553): the lake
    /// sends no events, so the indexer queues its own next wake-up.
    pub pacer: Option<lake_pacing::Pacer>,
    /// Where each stored ledger's `IngestionLagSeconds` goes: an EMF line in
    /// the Lambda, per-minute statistics in `serve`.
    pub lag: LagSink,
    /// Set to `true` to end a reconcile after the file it is on (`serve`, on
    /// SIGTERM). A file's enrichment candidates are published after its
    /// ledgers are stored, so a process killed in between never queues them.
    /// The Lambda never sets it.
    pub stop: tokio::sync::watch::Receiver<bool>,
}

/// Wall-time budget per invocation. A reconcile stops its contiguous run once
/// this elapses, leaving headroom under the Lambda timeout (600 s) for the
/// in-flight ledger (worst observed ~1.6 s) plus the final ack. Remaining
/// ledgers are picked up by the next reconcile — the Lambda gets far more doorbells
/// (one per S3 file) than the handful of deadline-stops a backlog needs, so
/// the queue self-drains in order without re-enqueuing.
const RECONCILE_DEADLINE: Duration = Duration::from_secs(540);

/// The longest one step may take: the cursor query, the HEAD, or one file from
/// download to enrichment publish (worst observed ~1.6 s). None of the S3,
/// ClickHouse and SQS clients limits a request, so without this one that
/// never answers holds the reconcile until the Lambda timeout, or `serve`'s.
/// A step cut here is a kill mid-ledger: the `ledgers` row is written last,
/// so the retry repeats the ledger.
pub const FILE_TIMEOUT: Duration = Duration::from_secs(120);

async fn within<T>(
    limit: Duration,
    what: &'static str,
    step: impl Future<Output = Result<T, HandlerError>>,
) -> Result<T, HandlerError> {
    tokio::time::timeout(limit, step)
        .await
        .unwrap_or(Err(HandlerError::Timeout(what, limit.as_secs())))
}

/// What one reconcile did: how many ledgers it stored, and the newest stored
/// ledger after it (0 while the table is empty). Mainnet ignores it; reading
/// the data lake, the indexer paces itself by it (`lake_pacing`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reconciled {
    pub persisted: u64,
    pub newest: i64,
}

/// Persist the contiguous run of ledgers from `max(sequence) + 1` upward (an
/// empty database reading the lake: from the first closed ledger), in strict
/// ascending order, until either:
///   * the next ledger is **not yet on S3** (a gap) — return Ok and wait for a
///     later reconcile (this is the ordering barrier), or
///   * the **time budget** (`RECONCILE_DEADLINE`) is reached — return Ok;
///     the next reconcile resumes from the new (higher) `max`.
///
/// Returns Err only on a hard CH/S3 failure, which fails the doorbell so SQS
/// redelivers it. Already-persisted ledgers stay committed (the `ledgers` row
/// is written last per ledger), so a resume never reprocesses them.
pub async fn reconcile(state: &HandlerState) -> Result<Reconciled, HandlerError> {
    let start = Instant::now();

    let max_seq: i64 = within(FILE_TIMEOUT, "the cursor query", async {
        state
            .ch_client
            .query("SELECT max(sequence) FROM ledgers")
            .fetch_one()
            .await
            .map_err(|e| HandlerError::ClickHouse(db_clickhouse::SchemaError::Query(e)))
    })
    .await?;

    let Some(mut next) = first_ledger_to_read(max_seq, &state.bucket) else {
        warn!("ledgers table is empty (max=0) — no cursor to advance from; no-op");
        return Ok(Reconciled {
            persisted: 0,
            newest: 0,
        });
    };
    let mut persisted = 0u64;
    let mut newest = max_seq;

    loop {
        // Check the budget BEFORE starting a ledger so we never begin one we
        // can't finish before the function timeout.
        if start.elapsed() >= RECONCILE_DEADLINE {
            info!(
                next,
                persisted, "reconcile hit time budget — stopping; the next reconcile resumes"
            );
            return Ok(Reconciled { persisted, newest });
        }

        if *state.stop.borrow() {
            info!(next, persisted, "reconcile asked to stop — stopping");
            return Ok(Reconciled { persisted, newest });
        }

        let key = ledger_s3_key(&state.key_prefix, next);
        let exists = within(
            FILE_TIMEOUT,
            "the S3 HEAD",
            s3_object_exists(&state.s3_client, &state.bucket, &key),
        )
        .await?;
        if !exists {
            // `next` is not on S3 yet — stop. A later reconcile (when the file
            // lands) resumes here. This gate is what guarantees no gaps.
            if persisted == 0 && max_seq <= 0 {
                // A network's first ledger is never late: an empty lake
                // database that cannot find it reads the wrong folder.
                warn!(
                    next,
                    key = key.as_str(),
                    "empty database and its first ledger is not in the lake — wrong folder?"
                );
            } else if persisted == 0 {
                debug!(next, "no new contiguous ledger on S3 — nothing to do");
            } else {
                info!(next, persisted, "reached gap on S3 — contiguous run done");
            }
            return Ok(Reconciled { persisted, newest });
        }

        info!(ledger = next, key = key.as_str(), "processing ledger");
        within(
            FILE_TIMEOUT,
            "a ledger file",
            process_s3_object(state, &state.bucket, &key),
        )
        .await?;
        persisted += 1;
        newest = next;
        next += 1;
    }
}

/// The first ledger a reconcile reads: the one after the newest stored. With
/// an empty table, the public data lake starts at the network's first closed
/// ledger, so testnet rebuilds itself after a reset; our own bucket
/// (mainnet) holds ledgers only from where our Galexie started, so an empty
/// mainnet table waits for a seeding backfill (`None`). Only testnet reads the
/// lake; a mainnet indexer pointed at it would start ~64M ledgers back.
fn first_ledger_to_read(max_seq: i64, bucket: &str) -> Option<i64> {
    if max_seq > 0 {
        return Some(max_seq + 1);
    }
    if bucket == xdr_parser::public_archive::PUBLIC_BUCKET {
        return Some(xdr_parser::public_archive::FIRST_CLOSED_LEDGER as i64);
    }
    None
}

/// Derive the S3 object key for a ledger from Galexie's datastore naming
/// scheme (`ledgers_per_file = 1`, `files_per_partition = 64000`). Each name
/// component is prefixed with the one's-complement of its number in uppercase
/// hex, so S3's lexicographic listing is newest-first.
///
/// **Coupled to Galexie's scheme** (see `infra-hetzner` / the Galexie config
/// `[datastore_config.schema]`): if the partition size or prefix format
/// changes, update this in lockstep — a wrong key reads as a gap and stalls
/// the tail. Verified against a live key:
/// `L = 62528059` → `FC45E5FF--62528000-62591999/FC45E5C4--62528059.xdr.zst`.
fn ledger_s3_key(prefix: &str, ledger: i64) -> String {
    const FILES_PER_PARTITION: i64 = 64_000;
    let part_start = (ledger / FILES_PER_PARTITION) * FILES_PER_PARTITION;
    let part_end = part_start + FILES_PER_PARTITION - 1;
    let part_prefix = 0xFFFF_FFFFu32 - part_start as u32;
    let file_prefix = 0xFFFF_FFFFu32 - ledger as u32;
    format!(
        "{prefix}{part_prefix:08X}--{part_start}-{part_end}/{file_prefix:08X}--{ledger}.xdr.zst"
    )
}

/// HEAD the object: `true` if it exists, `false` on `NotFound`. Any other
/// error (network, permissions, throttling) propagates so the doorbell is
/// retried — mistaking a transient failure for a gap would stall the tail.
async fn s3_object_exists(
    client: &S3Client,
    bucket: &str,
    key: &str,
) -> Result<bool, HandlerError> {
    match client.head_object().bucket(bucket).key(key).send().await {
        Ok(_) => Ok(true),
        Err(err) => {
            if err.as_service_error().is_some_and(|e| e.is_not_found()) {
                Ok(false)
            } else {
                Err(HandlerError::S3Download(format!(
                    "head_object failed for {key}: {}",
                    DisplayErrorContext(&err)
                )))
            }
        }
    }
}

/// Download, decompress, parse, and persist one S3 object containing a
/// batch of ledgers. Each ledger goes through its own
/// [`db_clickhouse::persist::persist_ledger_clickhouse`] call (open writer →
/// write → commit), retried on transient HTTP errors with `[50, 200, 800] ms`
/// backoff.
/// A hard failure on ledger N returns Err — already-committed ledgers
/// 1..N-1 stay in CH; S3 redelivery re-attempts the whole batch and
/// `ReplacingMergeTree` dedupes the 17 RMT tables.
async fn process_s3_object(
    state: &HandlerState,
    bucket: &str,
    key: &str,
) -> Result<(), HandlerError> {
    // Step 1: Download from S3
    let compressed = download_s3_object(&state.s3_client, bucket, key).await?;

    // Step 2: Decompress
    let xdr_bytes = xdr_parser::decompress_zstd(&compressed)?;

    // Step 3: Deserialize batch
    let batch = xdr_parser::deserialize_batch(&xdr_bytes)?;

    // Step 4: Per-ledger parse + persist with retry envelope. Aggregate
    // the enrichment-relevant slices so we pay the SQS lookup +
    // SendMessageBatch round-trips once per S3 record rather than once
    // per ledger (matches the pre-cutover handler shape; today both
    // publishes are stubbed, see `enrichment_publish.rs`).
    let mut batch_extracted_assets: Vec<xdr_parser::types::ExtractedAsset> = Vec::new();
    let mut batch_minted_nfts: Vec<xdr_parser::types::ExtractedNft> = Vec::new();

    for ledger_meta in batch.ledger_close_metas.iter() {
        let parsed = process::parse_ledger(ledger_meta);
        let ledger_closed_at = parsed.ledger.closed_at;
        let metadata_writes =
            crate::contract_metadata::contract_metadata_writes(&state.ch_client, &parsed)
                .await
                .map_err(|e| HandlerError::ClickHouse(e.into()))?;

        persist_with_retry(
            &state.ch_client,
            &parsed,
            &metadata_writes,
            &state.classification_cache,
        )
        .await?;
        state.lag.record(ledger_closed_at);

        // Mint = the token_uri-set event → the enrichment candidate. Non-mint
        // re-appearances (transfers) are already enriched or backfill's job.
        batch_minted_nfts.extend(
            parsed
                .nfts
                .into_iter()
                .filter(|n| n.minted_at_ledger.is_some()),
        );
        batch_extracted_assets.extend(parsed.assets);
    }

    // Enrichment publish — per-batch CH anti-join filter then SQS fan-out (task
    // 0231). See `enrichment_publish.rs`. Failures here never abort the batch:
    // the CH writes are already durable and the publish is fail-open.
    state
        .enrichment_publisher
        .publish_for_extracted_assets(&batch_extracted_assets)
        .await;
    state
        .enrichment_publisher
        .publish_for_minted_nfts(&batch_minted_nfts)
        .await;

    Ok(())
}

/// Download an object from S3.
async fn download_s3_object(
    client: &S3Client,
    bucket: &str,
    key: &str,
) -> Result<Vec<u8>, HandlerError> {
    let resp = client
        .get_object()
        .bucket(bucket)
        .key(key)
        .send()
        .await
        .map_err(|e| {
            HandlerError::S3Download(format!(
                "get_object failed for {key}: {}",
                DisplayErrorContext(&e)
            ))
        })?;

    let bytes = resp
        .body
        .collect()
        .await
        .map_err(|e| {
            HandlerError::S3Download(format!(
                "reading the body of {key} failed: {}",
                DisplayErrorContext(&e)
            ))
        })?
        .into_bytes()
        .to_vec();

    Ok(bytes)
}

#[cfg(test)]
mod tests;
