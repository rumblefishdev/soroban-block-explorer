# Stellar Block Explorer — Type-1 Enrichment

> Companion to [`indexing-pipeline-overview.md`](./indexing-pipeline-overview.md).
> Describes the SQS-driven type-1 enrichment worker introduced in task
> 0191 and extended in task 0195. Field-allocation policy is governed
> by [ADR 0043](../../../lore/2-adrs/0043_field-allocation-rule.md).
>
> **Scope:** only the write-side type-1 path (worker Lambda persists
> off-chain data into typed columns). The complementary type-2 path
> (per-request fetch in the API handler, no persistence) is documented
> in [`backend/backend-overview.md`](../backend/backend-overview.md)
> under `runtime_enrichment::*`. The two paths share the same fetcher
> code (`enrichment_shared::{sep1, nft_token_uri}`) but route the data
> to different consumers — see ADR 0043 for which fields land where.

---

## Table of Contents

1. [Why type-1 enrichment exists](#1-why-type-1-enrichment-exists)
2. [Pipeline shape](#2-pipeline-shape)
3. [Enrichment kinds](#3-enrichment-kinds)
   - [3.1 `sep1_assets` — SEP-1 issuer TOML](#31-sep1_assets--sep-1-issuer-toml)
   - [3.2 `nft_token_uri` — per-token contract view + IPFS](#32-nft_token_uri--per-token-contract-view--ipfs)
   - [3.3 Backfill drain — `crates/backfill-enrichment-runner` (task 0196)](#33-backfill-drain--cratesbackfill-enrichment-runner-task-0196)
4. [Defensive guards](#4-defensive-guards)
5. [Failure model](#5-failure-model)
6. [Operational knobs](#6-operational-knobs)

---

## 1. Why type-1 enrichment exists

The indexer (Lambda 1) parses XDR ledger files and writes typed columns
that are derivable purely from the processed ledger. Some columns the
API needs are **off-chain** — derivable only by an extra round-trip
beyond the indexer's standard stream:

- **SEP-1 TOML** — `asset_enrichment.icon_url`, `asset_enrichment.name`
  (classic credit / SAC) are published by issuers at
  `https://{home_domain}/.well-known/stellar.toml`.
- **NFT metadata via `token_uri()`** — `nfts.{name, media_url}` are
  produced by the contract's `token_uri(token_id)` view function
  returning a URL to a JSON document hosted on IPFS or HTTPS.
- **NFT collection name — ledger-primary, `name()` fallback** (task 0340
  parser-first redirect). The indexer writes the collection name into
  `soroban_contract_metadata` by running the contract's own SEP-50 `name()`
  locally whenever its instance changes (task 0620; until then it read the
  OpenZeppelin `NFTStorageKey::Metadata` struct — Fix A / #330), and it is
  served on `nfts.collection_name` via
  `COALESCE(soroban_contract_metadata.name, nft_enrichment.collection_name)`
  (Fix B / #331). It is **not** in the `token_uri()` JSON (no real-world
  Stellar NFT emits a `"collection"` field — 0/68 on prod). The contract-level
  SEP-50 `name()` RPC `simulateTransaction` is a FALLBACK only, for hand-rolled
  contracts the ledger can't reach (empty instance storage, `name()` baked in
  WASM); cached per-CONTRACT (one RPC per collection, never per token), written
  into the enrichment column the COALESCE reads under the ledger name.

ADR 0043 keeps these off the indexer write path: an extra round-trip
per row would slow ingest below the ~5 s ledger cadence. Instead the
indexer publishes one SQS message per row-needing-enrichment after its
persistence transaction commits; a dedicated worker Lambda consumes
the queue, fetches the data, and writes the typed columns.

## 2. Pipeline shape

```
        ┌──────────────────────────┐
        │ Indexer (Lambda 1)       │
        │ commits ledger writes    │
        │ then publishes SQS msgs  │
        └────────────┬─────────────┘
                     │
                     ▼
        ┌──────────────────────────┐
        │ Enrichment queue (SQS)   │
        │ + DLQ + DepthAlarm       │
        └────────────┬─────────────┘
                     │
                     ▼
        ┌──────────────────────────┐
        │ Enrichment worker        │
        │ (Lambda 2, reserved      │
        │  concurrency = 5)        │
        │  • match msg.kind        │
        │  • fetch off-chain data  │
        │  • UPDATE typed columns  │
        └──────────────────────────┘
```

The worker dispatches each `SqsMessage` to a per-kind handler in
`enrichment_shared::enrich_and_persist`. Kinds plug in by adding a new
`EnrichmentMessage` enum variant + match arm in
`crates/enrichment-worker/src/lib.rs` — **no CDK change** (the same
queue / DLQ / alarm / concurrency cap absorbs every kind).

**Two ways to run the worker (task 0695).** `lib.rs` holds what happens to
one message: `handle_body`, then `acknowledge` decides whether it is deleted.
Two binaries feed it:

- `enrichment-worker`, the Lambda (`main.rs`): an event source mapping hands
  it batches of up to 10, and a message not acknowledged goes back as a
  `BatchItemFailure`. Production's worker until 2026-12-21: it stays deployed
  with no concurrency and no event source mapping
  (`enrichmentWorkerLambdaConcurrency: 0`), so a rollback is `1` and a Compute
  deploy.
- `serve` (`src/bin/serve.rs`, `serve.rs`), on `ch-prod-01`, production's
  worker since 2026-12-21 (task 0695): long-polls
  `ReceiveMessage` (20 s, one message at a time), gives each message at most
  30 s (the Lambda's function timeout; a timeout is transient) and deletes it
  only when acknowledged. A message not deleted comes back after the queue's
  visibility timeout (180 s) and reaches the DLQ after 3 deliveries, as with
  the Lambda: both settings are on the queue. After a failure of what every
  message needs (a failed receive or delete, a ClickHouse error, a message
  out of time) it waits 5 s, then 10, 20, 40 and 60 s while they go on. A
  failed fetch does not hold up the queue: mostly it is one host's trouble. An
  RPC pool that answers 429 or 5xx, or not at all, is not told apart from
  that: its NFT messages end in the DLQ after 3 deliveries, as with the
  Lambda. A panic is a transient failure of its message, as in the Lambda
  runtime.
  ClickHouse over plain HTTP on the box's network
  (`CLICKHOUSE_URL`/`USER`/`PASSWORD`/`DATABASE`, all required), AWS
  through the Roles Anywhere role `production-enrichment-box` (receive and
  delete only). SIGTERM ends it after the current message. Its image
  (`crates/Dockerfile`, as the indexer's) goes to GHCR from the release
  workflow. Its container is the service `enrichment` of
  `docker-compose.ingestion.yml`, installed by the Ansible role `ingestion`
  and started only with `enrichment_box_running=true`. It may run beside the
  Lambda, since both take from one queue, which is how the cutover
  (`infra-hetzner/README.md`, "Enrichment worker on the box") went.

## 3. Enrichment kinds

### 3.1 `sep1_assets` — SEP-1 issuer TOML

> **Naming:** Rust identifier `Sep1Assets`
> (`EnrichmentMessage::Sep1Assets`, `Kind::Sep1Assets`, CLI subcommand
> `sep1-assets`); SQS wire `kind` = `"sep1_assets"` via serde
> `rename_all = "snake_case"`. **Renamed in 0196 from the historical
> `"icon"`** — the kind has written both `assets.icon_url` AND
> `assets.name` since 0195 §2a, so the `icon` name was misleading.
> **Breaking wire change**: pre-0196 SQS messages or DLQ entries with
> `"kind":"icon"` will not deserialise against the current worker;
> drain the DLQ before deploying 0196.

|                     |                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Task**            | 0191 (worker scaffold) + 0195 §2a (extended to also write `name`)                                                                                                                                |
| **Producer hook**   | Query-and-batch: after commit, re-SELECT asset rows that match the parser's `ExtractedAsset` slice AND still have no `asset_enrichment` row (classic credit / SAC only)                          |
| **Worker source**   | `https://{accounts.home_domain}/.well-known/stellar.toml` (per-issuer TOML)                                                                                                                      |
| **Columns written** | `asset_enrichment.icon_url`, `asset_enrichment.name` (ClassicCredit + SAC only) — the side table since task 0231 / ADR 0050; the `assets` columns it originally wrote were dropped (0304 / 0310) |
| **Failure mode**    | **Fail-soft** — permanent fails write the `''` sentinel so the producer dedup query short-circuits next ledger touch. Transient → SQS retry → DLQ                                                |
| **UPDATE SQL**      | `COALESCE(NULLIF($n, ''), col, $n)` per column — priority `real > sentinel > NULL`                                                                                                               |

### 3.2 `nft_token_uri` — per-token contract view + IPFS

|                         |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Task**                | 0195 §2d                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Producer hook**       | Per indexer batch: the NFTs the parser saw minted in that batch (an in-batch fact — `nfts` stores no mint ledger since task 0497), filtered by an anti-join on `nft_enrichment`: a token is published only while it has no `nft_enrichment` row, so it is emitted once under normal operation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Worker source**       | `name` / `media_url`: Soroban RPC `simulateTransaction` of `InvokeContract(token_uri(token_id))` → URI string → HTTP fetch (resolving `ipfs://` via IPFS gateway; an `https://<host>/ipfs/<cid>…` gateway URL is read as `ipfs://<cid>…`, so it walks the same pool instead of going to the named host first) → JSON metadata. `collection_name`: **the indexer is primary, not RPC**. It runs the contract's own SEP-50 `name()` locally whenever the instance changes and writes `soroban_contract_metadata.name` (task 0620; before that it read the OpenZeppelin metadata struct, Fix A / #330), and the read path serves `COALESCE(soroban_contract_metadata.name, nft_enrichment.collection_name)` (Fix B / #331), so nothing is fetched on the primary path. The `name()` RPC `simulateTransaction` is a **fallback only**, for contracts the indexer does not answer (a program declaring `name()` without `symbol()`, or a `name()` that reads persistent data); cached per-CONTRACT (one RPC per collection, never per token). Measured 2026-10-08: the indexer's `name()` equals the stored value for 77 of 78 NFT collections. |
| **Token id assumption** | `ScVal::U32` — OpenZeppelin / ERC-721 sequential-mint-counter convention. Token ids that don't parse as `u32` surface as `MalformedInput { field: "token_id (not u32)", … }` which `is_transient` classifies as **permanent** → sentinel write + warn log + SQS ack (the SQS retry budget is reserved for transient 5xx / network blips). Operators grep the warn log to identify contracts using non-OZ token-id schemes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Content-Type branch** | `application/json` → parsed JSON used directly. `image/*` → fetcher synthesises `{ "image": "<url>" }` so the worker writes only `media_url` (direct-image convention, e.g. JamesBachini Soroban example). A `data:` `token_uri` is read in place, never fetched (task 0654): `data:application/json` (plain or `;base64`) is the metadata JSON, `data:image/*` the direct-image convention. Anything else → `UnsupportedContentType` (permanent)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Columns written**     | `nfts.name`, `nfts.media_url`, `nfts.collection_name`. The dropped `nfts.metadata` JSONB column is served at request time by the API via `runtime_enrichment::nft_token_uri` (per ADR 0043 detail-only carve-out)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Failure mode**        | Fetcher returns `Result<Option<Value>, Arc<NftTokenUriError>>`. Worker classifies via `is_transient` (Http 5xx / connect / timeout, SorobanRpc → transient; everything else → permanent). Transient → `EnrichError::Transient` → SQS retry → DLQ. Permanent → `''` sentinel write + warn log so the row is recorded as "tried, nothing available" and the predicate `name IS NULL` short-circuits next ledger touch. Api detail handler folds errors fail-soft to `null` via `.ok().flatten()` (plus a 3 s wall-clock timeout so a slow IPFS gateway can't approach the API Gateway ceiling).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **UPDATE SQL**          | `COALESCE(NULLIF($n, ''), col, $n)` per column — same shape as the `sep1_assets` kind, protects real values from being clobbered by sentinel writes on a flap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## 3.3 Backfill drain — `crates/backfill-enrichment-runner` (task 0196)

The worker is **forward-only** — it processes rows the indexer emits onto
SQS after the queue's deployment. Rows that pre-date the queue are
covered by a one-shot drain CLI in `crates/backfill-enrichment-runner`:
single `enrich` binary with `sep1-assets` / `nft-metadata` /
`nft-collection-name` / `status` subcommands. The drain calls the
**same** `enrichment_shared::enrich_and_persist::*` functions the worker
calls, so a row enriched via backfill is bit-identical to one enriched
via SQS.

The `nft-collection-name` subcommand (task 0340) is the one exception to
the per-row shape: it walks DISTINCT **contracts** whose `nft_enrichment`
rows still lack a `collection_name` AND that have no ledger-sourced name in
`soroban_contract_metadata` (the parser-first redirect made `name()` a
FALLBACK — ledger-covered contracts are excluded from the cohort, never
re-fetched). For each it fetches `name()` once per contract,
then re-INSERTs that contract's rows with the name stamped on and their
existing `name` / `media_url` PRESERVED (the side table is a
`ReplacingMergeTree` with whole-row replace — a column-only update is
impossible). It exists because rows enriched before 0340 carry real
`name` / `media_url` but an empty `collection_name`, and so match
neither the default "no row yet" drain nor `--retry-sentinels` (which
requires an empty `name` and `media_url`; for NFTs since task 0654 it ignores
`collection_name` and walks only keys in `nfts`).

|                 |                                                                                                                                                                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Trigger**     | Operator-on-demand only (never a cron). One-shot after deploying a new kind, plus `--force-retry` re-walks after upstream fixes (issuer fixes TOML).                                                                                                                                   |
| **Drain shape** | Keyset-paginated SELECT of candidate keys (`WHERE <kind predicate> AND key > last key ORDER BY key LIMIT N`) → `tokio::spawn` fan-out bounded by `Semaphore` (default 10) → `enrich_*`                                                                                                 |
| **No SQS**      | Direct DB → `enrich_*` → DB. A 50K-row publish would hit SQS rate limits and waste visibility-timeout overhead when we already hold a DB connection.                                                                                                                                   |
| **Predicates**  | `sep1-assets`: producer-aligned (no `asset_enrichment` row, or the `''`-sentinel rows under `--mode sentinels`). `nft-metadata`: stricter than producer (all three NULL — only pre-queue rows). `--force-retry` drops the predicate.                                                   |
| **Connection**  | Plain HTTP to a local ClickHouse, or mTLS to the production one (`--clickhouse-url https://… --ch-cert/--ch-key/--ch-ca`) — the same flags and the same `db_clickhouse::mtls::client_from_cli_flags` as `backfill-runner`. `CLICKHOUSE_DATABASE` picks mainnet `default` or `testnet`. |
| **Concurrency** | `--concurrency` (default 10) bounds the in-flight keys; each holds one external fetch and one INSERT. (The Postgres-era connection pool is gone; the ClickHouse client needs no sizing.)                                                                                               |
| **Exit code**   | `0` on a clean run (every row reached a terminal outcome — real value or `''` sentinel), `1` on transient or DB failure. Operator-chainable (`enrich sep1-assets && enrich nft-metadata`).                                                                                             |
| **Crate split** | Separate from `crates/backfill-runner` (which re-ingests Stellar ledgers from XDR archives). Different data sources, different concerns; task 0191 design decision #8 forbids modifying the ledger-backfill code path.                                                                 |

See [`crates/backfill-enrichment-runner/README.md`](../../../crates/backfill-enrichment-runner/README.md)
for the runbook and pre-flight checklist.

## 4. Defensive guards

Both kinds share a defensive layer at the HTTP boundary
(`crates/enrichment-shared/src/{sep1,nft_token_uri}/client.rs`):

| Guard                                                 | What it does                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Policy::limited(0)`                                  | reqwest refuses any 3xx redirect — a malicious issuer / contract cannot bounce us to a loopback / link-local / RFC-1918 host after the up-front host check passed                                                                                                                  |
| URI validation                                        | Rejects non-`https://` schemes (and `ipfs://` for `nft_token_uri`; a `data:` `token_uri` is read in place, never fetched), IP literals, `userinfo` (`user:pass@`), bare hostnames without a dot                                                                                    |
| Body cap                                              | `MAX_BODY_BYTES` (100 KB for SEP-1, 256 KB for `nft_token_uri`) — streamed chunk-by-chunk, bails before fully buffering                                                                                                                                                            |
| `is_safe_https_url` / `is_inline_image` (worker side) | Re-checks the `image` field inside JSON metadata before writing it to `nft_enrichment.media_url`: `https://`, or an inline `data:image/{png,jpeg,gif,webp,svg+xml}` (shown only in `<img>`, where an SVG runs no script); `javascript:`, `data:text/html` and the rest are dropped |

## 5. Failure model

Two-bucket error split mirrored across both kinds via
`enrich_and_persist::EnrichError`:

- **Transient** — network blip, 5xx, RPC outage, IPFS gateway slow.
  Returns `EnrichError::Transient` → SQS reports a per-record
  `BatchItemFailure` → message redelivers per `redrivePolicy.maxReceiveCount`
  → lands in the DLQ if the upstream issue persists. The DLQ
  DepthAlarm pages the operator.
- **Permanent** — 4xx, malformed JSON, unsupported content type,
  unsafe scheme, malformed `token_uri()` return shape, malformed
  contract StrKey, non-u32 `token_id`. The message is acked (no retry)
  and the worker writes the `''` sentinel so the row records "tried,
  nothing available" and the producer dedup predicate short-circuits.

The api crate's `runtime_enrichment::nft_token_uri` is the detail-side
twin of the worker: same fetcher (same cache TTL, same guards), but
the call site `.await`s the `Option<Value>` directly — fetcher errors
collapse to `null` `metadata` on the wire so the API never 5xx's
because of an enrichment failure.

## 6. Operational knobs

| Knob                        | Value                                                                                                                             | Where                                                                                                                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker reserved concurrency | 1 (Lambda); `serve` works one message at a time                                                                                   | `enrichmentWorkerLambdaConcurrency` in `infra/envs/<env>.json`                                                                                                                                                                                      |
| SQS visibility timeout      | 180 s (6 × the Lambda's 30 s timeout)                                                                                             | `compute-stack.ts`                                                                                                                                                                                                                                  |
| Max receives → DLQ          | 3                                                                                                                                 | Same                                                                                                                                                                                                                                                |
| DepthAlarm threshold        | inherited from 0191                                                                                                               | Same                                                                                                                                                                                                                                                |
| Cache TTL (both kinds)      | 24 h; `stellar.toml` in `serve`: 60 s (an asset missing from an old copy would get an empty row for good)                         | `Sep1Fetcher` / `NftTokenUriFetcher`; `SEP1_CACHE_TTL` in `serve.rs`                                                                                                                                                                                |
| Cache capacity (both kinds) | 1024 entries                                                                                                                      | Same                                                                                                                                                                                                                                                |
| RPC pool                    | per network: mainnet 4 keyless endpoints (SDF, gateway.fm, Ankr, OnFinality), testnet 3 keyless endpoints (SDF, gateway.fm, Ankr) | `sorobanRpcUrls` in `infra/envs/<env>.json` → `SOROBAN_RPC_URLS` on the worker and the API; the backfill CLI takes the same env. Required, no default in code (an RPC answers for one network only, lore-0553) — round-robin + failover (task 0311) |
| IPFS gateways               | `ipfs.filebase.io` + `gateway.pinata.cloud`                                                                                       | `DEFAULT_IPFS_GATEWAYS` in code — tried in order; the first also forms stored `ipfs://` and `https://<host>/ipfs/…` image URLs (task 0520; `ipfs.io` retired, `cloudflare-ipfs.com` sunset). `IPFS_GATEWAY_BASES` env overrides the fetch pool only |
