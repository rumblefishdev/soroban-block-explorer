---
id: '0520'
title: 'FEATURE: metadata enrichment follows the stored verdict, records why a fetch failed, and retries what can recover'
type: FEATURE
status: active
related_adr: []
related_tasks: ['0455', '0311', '0392', '0220', '0231', '0542', '0654']
tags:
  [
    'enrichment',
    'nft',
    'sep1',
    'clickhouse',
    'effort-medium',
    'priority-medium',
  ]
links:
  - 'https://github.com/rumblefishdev/soroban-block-explorer/issues/684'
  - crates/indexer/src/handler/reconcile.rs
  - crates/indexer/src/handler/enrichment_publish.rs
  - crates/db-clickhouse/src/persist/stage.rs
  - crates/enrichment-shared/src/enrich_and_persist/nft_token_uri.rs
  - crates/enrichment-shared/src/enrich_and_persist/sep1_assets.rs
  - crates/xdr-parser/src/token_metadata.rs
  - crates/xdr-parser/src/ledger_entry_changes.rs
history:
  - date: 2026-08-27
    status: backlog
    who: karolkow
    note: >
      Spawned from 0455's carried-items list. The umbrella's defect 2 is
      "health measured by success"; this is that defect applied to an
      enrichment family - the worker reports success, a fifth of promoted NFTs
      carry nothing, and no signal separates the legitimate residual from a
      silent failure. Measured before filing rather than estimated.
  - date: 2026-09-16
    status: backlog
    who: karolkow
    note: >
      Research questions answered by measurement (production logs + a full
      re-fetch of every empty row); converted to an implementation task.
      Widened with the NFT-verdict inconsistency found in the indexer's
      enrichment producer. Decided: A1 + A2 + A3 below, in one task.
  - date: 2026-09-16
    status: backlog
    who: karolkow
    note: >
      A4 folded in: the token-metadata warning matches a key that oracle-style
      pools use for their own bookkeeping, so it fires on 33 non-token
      contracts and hides the case it exists for. Same subject (metadata we can
      or cannot read), so it rides here rather than in 0473.
  - date: 2026-10-21
    status: backlog
    who: karolkow
    note: >
      Issue #684 (no NFT images for a mainnet collection) is defect 3: the
      contract inlines its metadata as a `data:` URI. Linked here; the
      issue-specific findings are in the section below.
  - date: 2026-10-22
    status: backlog
    who: karolkow
    note: >
      The data: URI half of defect 3 moved to 0654 (issue #684). The gateway
      half, the status column and the retry schedule stay here.
  - date: 2026-11-05
    status: active
    who: karolkow
    note: >
      Activated for the gateway half of A2: ipfs.io stopped serving backends
      and every NFT fetched through it either fails into the enrichment DLQ or
      stores an image the gateway refuses. The status column, retry schedule
      and A1, A3, A4 stay open.
---

# FEATURE: metadata enrichment consistency and retry

## Summary

Four defects in the metadata path, one task:

1. **The producer ignores the NFT verdict.** Token contracts' `mint` events are
   queued for NFT metadata. 53 239 empty rows, none of them an NFT.
2. **A failed fetch is recorded as "nothing to fetch", forever.** An all-empty
   row means both, and is never retried. 20.9% of displayed NFTs and most asset
   rows are empty with no way to tell why.
3. **Two NFT URI shapes cannot be fetched at all:** metadata inlined as a
   `data:` URI, and IPFS URIs through gateways that now refuse the worker.
4. **The "token metadata we cannot read" warning fires 4 504 times a week**, every
   one of them a contract that is not a token.

## Measured

Production measurements (2026-09-15/16): `notes/R-measured-2026-09.md`. Issue #684, a collection whose metadata and
image are both inline `data:` URIs: `notes/R-issue-684-inline-data-uri.md`.
A `token_uri` that names Pinata's gateway over `https://` never reaches the
gateway pool and times out into the DLQ (2026-12-01, from task 0671):
`notes/R-https-gateway-uri-2026-12-01.md`.
One dead file refills testnet's DLQ: `notes/R-testnet-dlq-dead-ipfs-file-2026-12-28.md`.

## Implementation

**A1 — enrich what staging stored.** The producer takes its NFT candidates from
staging's routed output (rows written to `nfts` with a mint), not from the
parser. Pending NFTs are enqueued when `nft_reclassify` promotes them. One
routing decision, every consumer reads it (the 0542 principle applied to NFTs).

**A2 — explicit fetch outcome + narrow retry.**

- Replace the all-empty sentinel with a status: `ok` / `no_metadata` (the
  contract answers, nothing to fetch by design) / `failed` + reason, attempts,
  last attempt. New columns ship with DEFAULT (ingest froze twice in 0548 on a
  column without one).
- Retry `failed` with backoff 1 h / 1 d / 7 d, then stop — only for HTTP, DNS,
  TLS, timeout and "asset not listed in the toml yet". Never for contract
  reverts or malformed URIs. Issuers without a home domain are re-checked when
  the domain changes, not re-fetched.
- (`data:` URIs: task 0654.) Replace the IPFS gateway; add
  "preflight queue full" to the transient list; raise the SEP-1 timeout.
- API maps the status: "no metadata" and "could not fetch" render differently
  (never an empty value that looks real).

**A3 — history.** First the 53 239 Fungible-contract rows are deleted
(operator runs the DELETE). Then every remaining empty row is fetched once more
through A2 and stores its real outcome — `ok`, `no_metadata` or `failed` +
reason — so A2's retry gate (never contract reverts or malformed URIs) applies
to history too; no manual `--retry-sentinels`. Marking history `failed` without
a reason would retry rows A2 excludes.

**A4 — stop warning about a key that is not token metadata.** Accept the NFT-enum
key as metadata only when its map carries `name` or `symbol`; leave
`Symbol("METADATA")` untouched, and skip decoding the pre-image. Measurement and
detail: `notes/R-measured-2026-09.md`.

## Acceptance Criteria

- [ ] No NFT enrichment request for a contract staging routes to Drop; the
      Fungible-contract empty rows stop growing (re-measure after a week)
- [ ] Every enrichment row carries a status; no all-empty sentinel is written
- [ ] Retry schedule exercised by a test; contract reverts are never retried
- [ ] `data:` JSON URIs decode; the IPFS gateway answers from the Lambda
- [ ] Rows already stored on the retired gateway are rewritten, testnet first
- [ ] An inline `data:image/…` image renders on the NFT list and detail page
      (the issue #684 contract is the test case)
- [ ] After backfill: re-run the re-fetch measurement — recovered counts
      reported against the table above
- [ ] The metadata warning fires only for contracts that really carry token
      metadata — re-measure the log line count after a week
- [ ] **Docs updated** — `docs/architecture/**` (enrichment pipeline, schema),
      `docs/backfills.md` (A3 steps)
- [ ] **API types regenerated** — if the status reaches the API surface
