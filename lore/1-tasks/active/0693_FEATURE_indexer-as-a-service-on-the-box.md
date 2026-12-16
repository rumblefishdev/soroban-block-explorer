---
id: '0693'
title: 'FEATURE: explorer indexer as a long-running service (reconcile moved, serve binary, x86_64 image)'
type: FEATURE
status: active
related_adr: ['0054']
related_tasks: ['0685', '0691', '0692', '0694']
tags: [priority-high, effort-large, layer-backend, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 4.'
  - date: '2026-12-16'
    status: active
    who: stkrolikiewicz
    note: 'Started with PR a), after the stage 2 order became readers first (#802).'
---

# FEATURE: explorer indexer as a service

## Summary

The indexer Lambda becomes a service on the box. It reads the ledger bucket
in S3 first, and the box store once Galexie moves there, last (0691). The
logic stays; what changes is the loop around it, the endpoints and the image.

## Current state

- Next: PR a) in review: `reconcile` in `handler/reconcile.rs` (now `pub`),
  its retry envelope in `handler/persist_retry.rs`, the lag metric in
  `handler/ingestion_lag.rs`; `handler/mod.rs` keeps the Lambda's doorbell.
  Then PR b) needs 0692's role for S3 and metrics.
- In force: one runner at a time — two would race the cursor (why the Lambda
  has reserved concurrency 1).

## Context

The indexer is cursor-driven: each run reads `max(sequence)` from ClickHouse
and persists the contiguous files from `max + 1` until a gap or its time
budget (`crates/indexer/src/handler/reconcile.rs`); the doorbell's body is
ignored.
The box is x86_64, the Lambdas arm64.

## Implementation Plan

Three PRs, split by risk:

1. **a) move:** `reconcile` out of the Lambda handler into the library, no
   behaviour change.
2. **b) logic:** a `serve` binary: a loop around `reconcile` polling the
   next key (the ingest queue goes silent once Galexie leaves S3, 0691), S3
   through 0692's role with an endpoint override (path-style) for the box
   store later, a
   ClickHouse client without the Lambda's mTLS bundle, `IngestionLagSeconds`
   published through 0692's role, enrichment messages to SQS.
3. **c) image:** x86_64 container image; registry (GHCR or ECR) and which CI
   builds it are decided with the team first (plan § Open for the team).

## Acceptance Criteria

- [x] PR a) is a pure move; tests unchanged (42 before and after)
- [ ] `serve` against S3 and production ClickHouse indexes the same rows as
      the Lambda over the same range (read-only check first)
- [ ] An x86_64 image is built by CI and pinned by digest
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`
- [ ] **API types regenerated** — N/A unless `Cargo.lock` changes; then run
      `pnpm nx run @rumblefish/api-types:generate`
