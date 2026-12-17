//! The retry envelope around persisting one ledger: which ClickHouse errors
//! are transient, and the backoff between attempts.

use db_clickhouse::persist::persist_ledger_clickhouse;
use domain::ClassificationCache;
use std::time::Duration;
use tracing::{info, warn};

use super::{HandlerError, process};

// ---------------------------------------------------------------------------
// CH retry strategy
// ---------------------------------------------------------------------------

/// Mirrors the PG retry backoff shape — three retry attempts (four
/// wire calls total) with the same 50/200/800 ms cadence so operator
/// dashboards keep the same recovery envelope when something flaps on
/// the wire.
///
/// Applied per ledger inside the S3 batch — a transient hiccup on
/// ledger 3 retries just that ledger; ledgers 1–2 are already
/// committed. Hard error after retries → Lambda returns Err → S3
/// redelivery re-attempts the whole batch (`ReplacingMergeTree`
/// dedupes the 17 RMT tables on next merge).
const RETRY_BACKOFF_MS: [u64; 3] = [50, 200, 800];

/// Wrap one `persist_ledger_clickhouse` call in the retry envelope.
/// Transient HTTP errors (network drop, timeout, Caddy / CH 5xx,
/// CH server-side transient exception codes) retry with backoff;
/// non-transient errors fail loud. Thin wrapper over
/// [`retry_with_backoff`] so the retry policy itself stays testable
/// without a live `clickhouse::Client`.
pub(super) async fn persist_with_retry(
    client: &clickhouse::Client,
    parsed: &process::ParseOutput,
    metadata_writes: &[db_clickhouse::persist::contract_metadata::ExtractedContractMetadata],
    classification_cache: &ClassificationCache,
) -> Result<(), HandlerError> {
    let ledger_sequence = parsed.ledger.sequence;
    let tx_count = parsed.transactions.len();

    let attempts = retry_with_backoff(
        ledger_sequence,
        &RETRY_BACKOFF_MS,
        is_transient_ch_error,
        || async {
            persist_ledger_clickhouse(
                client,
                &parsed.ledger,
                &parsed.transactions,
                &parsed.operations,
                &parsed.events,
                &parsed.invocations,
                &parsed.programs,
                &parsed.contract_deployments,
                &parsed.account_states,
                &parsed.liquidity_pools,
                &parsed.pool_snapshots,
                &parsed.assets,
                &parsed.nfts,
                &parsed.nft_events,
                &parsed.lp_positions,
                metadata_writes,
                &parsed.executable_ref_targets,
                &parsed.contract_instances,
                &parsed.soroban_token_balances,
                &parsed.claimable_balances,
                &parsed.pool_family_writes,
                &parsed.sac_overrides,
                &parsed.asset_transfers,
                classification_cache,
            )
            .await
            .map_err(HandlerError::ClickHouse)
        },
    )
    .await?;

    // Single success log per ledger. The recovery vs steady-state
    // distinction lives here (not inside `retry_with_backoff`) so we
    // emit exactly one line and keep `tx_count` in it — emitting both
    // a generic "persisted" and a "persisted after retry" would
    // double-count any throughput metric keyed on the message.
    if attempts > 0 {
        info!(
            ledger_sequence,
            tx_count,
            attempts = attempts + 1,
            "ledger persisted after retry"
        );
    } else {
        info!(ledger_sequence, tx_count, "ledger persisted");
    }
    Ok(())
}

/// Generic retry envelope — drives `op` until it returns `Ok` or the
/// backoff schedule is exhausted. `is_transient` decides which errors
/// are eligible to retry; non-transient errors return immediately.
/// On success returns the number of retries performed (0 = succeeded
/// on the first attempt) so the caller can log a single recovery-aware
/// success line.
///
/// Pulled out of `persist_with_retry` so the loop control (attempt
/// counter, backoff sleep, transient classification) can be unit-
/// tested against a fake `op` that yields a scripted sequence of
/// `Result`s — the production caller uses the real
/// `persist_ledger_clickhouse` future.
///
/// **Note on `Send`**: no `Send` bound on `Fut` is intentional. The
/// Lambda binary drives this future from the single
/// `lambda_runtime::run` task; we never `tokio::spawn` it onto a
/// different worker. The `ParseOutput` reference captured by the
/// production closure is also `!Send` in some compositions, so
/// requiring `Send` here would force needless `Arc` wrappers
/// upstream. If a future caller needs to spawn, add the bound at
/// that callsite, not here.
async fn retry_with_backoff<F, Fut>(
    ledger_sequence: u32,
    backoff_ms: &[u64],
    is_transient: fn(&HandlerError) -> bool,
    mut op: F,
) -> Result<usize, HandlerError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), HandlerError>>,
{
    let mut attempt = 0usize;
    loop {
        match op().await {
            Ok(()) => return Ok(attempt),
            Err(err) => {
                if attempt < backoff_ms.len() && is_transient(&err) {
                    let delay = Duration::from_millis(backoff_ms[attempt]);
                    warn!(
                        ledger_sequence,
                        attempt,
                        backoff_ms = delay.as_millis() as u64,
                        error = %err,
                        "ledger persist hit transient CH error — retrying"
                    );
                    tokio::time::sleep(delay).await;
                    attempt += 1;
                    continue;
                }
                return Err(err);
            }
        }
    }
}

/// Classify a `HandlerError` as transient (eligible for the retry
/// envelope) vs hard (fail-loud). Mirrors the PG `retry_delay` shape
/// (40001 / 40P01 → transient) for the CH world.
///
/// * **Transport** — `Error::Network(_)` (hyper / IO failure on the
///   wire), `Error::TimedOut` (request-level timeout) → always retry.
/// * **`BadResponse`** — see [`is_retryable_bad_response`]: a denylist
///   of definitively permanent failures (HTTP 4xx, CH semantic
///   exception codes); everything else is retried.
/// * Other variants (serialization, config) → fail loud.
fn is_transient_ch_error(err: &HandlerError) -> bool {
    let HandlerError::ClickHouse(db_clickhouse::SchemaError::Query(ch_err)) = err else {
        return false;
    };
    match ch_err {
        clickhouse::error::Error::Network(_) | clickhouse::error::Error::TimedOut => true,
        clickhouse::error::Error::BadResponse(msg) => is_retryable_bad_response(msg),
        _ => false,
    }
}

/// Decide whether a `BadResponse` message is worth retrying.
///
/// **Denylist, not allowlist.** The `clickhouse` 0.15 crate does NOT
/// surface the HTTP status code separately: `BadResponse` carries the
/// server / proxy response **body verbatim** when it is non-empty, and
/// only falls back to `"NNN <Canonical-Reason>"` for empty bodies (see
/// `clickhouse-0.15.0/src/response.rs::collect_bad_response` +
/// `reason`). So a prefix match like `starts_with("502 ")` only catches
/// the *empty-body* case — a Caddy / CH 5xx that carries any body (or a
/// CH server error rendered as `"Code: NNN. DB::Exception…"`) would slip
/// through an allowlist and skip the retry envelope, tripping the DLQ on
/// routine infra turbulence.
///
/// For the live-tail indexer the INSERT payload is deterministic and
/// well-formed, so a `BadResponse` is almost always infra turbulence
/// (Caddy reload → 5xx, CH overload / restart, proxy hiccup). We
/// therefore **retry by default** and only fail loud on errors a retry
/// genuinely cannot fix: HTTP 4xx client errors and CH semantic
/// exception codes (schema / type / parse / auth). Worst case for a
/// permanent-but-unrecognised error is three wasted retries (~1 s) then
/// the same DLQ terminal state — availability over a marginal latency
/// cost.
fn is_retryable_bad_response(msg: &str) -> bool {
    !is_permanent_bad_response(msg)
}

/// HTTP 4xx prefixes the `clickhouse` crate renders for empty-body
/// client errors (`reason()` → `"NNN <Canonical-Reason>"`). Retrying a
/// 4xx never helps — bad request shape, auth, or routing.
const HTTP_4XX_PREFIXES: &[&str] = &[
    "400 ", "401 ", "403 ", "404 ", "405 ", "409 ", "413 ", "414 ", "415 ", "422 ", "431 ",
];

/// CH server-side exception codes that are deterministic for a given
/// INSERT — schema / query / auth problems a retry cannot fix. NOT
/// exhaustive: it's the set a well-formed indexer INSERT could
/// realistically hit (a mis-migrated schema, a cert mapped to the wrong
/// CH user, a parser/serialization bug). Unlisted codes fall through to
/// "retry" — acceptable, since a genuinely permanent unlisted code just
/// burns the retry budget before the DLQ.
const CH_PERMANENT_CODES: &[u32] = &[
    16,  // NO_SUCH_COLUMN_IN_TABLE
    27,  // CANNOT_PARSE_INPUT_ASSERTION_FAILED
    36,  // BAD_ARGUMENTS — malformed argument the same INSERT always reproduces
    47,  // UNKNOWN_IDENTIFIER
    53,  // TYPE_MISMATCH
    60,  // UNKNOWN_TABLE
    62,  // SYNTAX_ERROR
    73,  // UNKNOWN_FORMAT
    117, // INCORRECT_DATA — row fails CH-side validation (bad Decimal, enum, NULL into non-Null col); retry never fixes a deterministic row shape
    192, // UNKNOWN_USER
    193, // WRONG_PASSWORD
    194, // REQUIRED_PASSWORD
    497, // ACCESS_DENIED
    516, // AUTHENTICATION_FAILED
         // NOT listed: 49 LOGICAL_ERROR — ClickHouse raises it as a
         // catch-all for internal invariant violations, some of which are
         // transient (mid-mutation races, dictionary warmup after a
         // restart). Classifying it permanent would DLQ a ledger that a
         // retry could have landed; per the availability-over-latency
         // policy a code with any realistic transient case stays in the
         // default-retry path (worst case: a few wasted retries before the
         // DLQ on a genuinely permanent occurrence).
];

/// True when the message is a definitively permanent failure (HTTP 4xx
/// or a known CH semantic exception code).
fn is_permanent_bad_response(msg: &str) -> bool {
    if HTTP_4XX_PREFIXES.iter().any(|p| msg.starts_with(p)) {
        return true;
    }
    CH_PERMANENT_CODES
        .iter()
        .any(|code| ch_code_matches(msg, *code))
}

/// Match a CH exception body's leading `"Code: NNN"` token with a
/// trailing non-digit boundary, so `Code: 6` does not match `Code: 60`
/// and `Code: 159` does not match `Code: 1590`. CH bodies render as
/// `"Code: NNN. DB::Exception: …"`; the test fixtures also exercise the
/// `"Code: NNN, …"` comma form.
fn ch_code_matches(msg: &str, code: u32) -> bool {
    let needle = format!("Code: {code}");
    match msg.strip_prefix(needle.as_str()) {
        Some(rest) => !rest.starts_with(|c: char| c.is_ascii_digit()),
        None => false,
    }
}

#[cfg(test)]
mod tests;
