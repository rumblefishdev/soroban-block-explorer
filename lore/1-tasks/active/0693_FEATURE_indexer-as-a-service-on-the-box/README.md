---
id: '0693'
title: 'FEATURE: explorer indexer as a long-running service (reconcile moved, serve binary, x86_64 image)'
type: FEATURE
status: active
related_adr: ['0054']
related_tasks: ['0685', '0691', '0692', '0694']
tags: [priority-high, effort-large, layer-backend, ingestion]
links:
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/803
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/814
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/821
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/824
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 4.'
  - date: '2026-12-16'
    status: active
    who: stkrolikiewicz
    note: 'Started with PR a), after the stage 2 order became readers first (#802).'
  - date: '2026-12-17'
    status: active
    who: stkrolikiewicz
    note: >
      PR a) (#803) and PR b) (#814, landed on develop by #821) merged. `serve`
      stored the same rows as production over four ranges, into a local
      ClickHouse. Left: PR c), the image.
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: >
      PR c) opened: the Dockerfile and the `indexer-image` job in
      deploy-production.yml (GHCR, tags that deploy Compute, digest in the
      summary). Left: the first run by dispatch, then 0694.
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: >
      PR c) (#824) merged and the first image pushed by a dispatch on
      `develop`. The package is public and stays so (user's decision), so
      the box needs no GHCR login. Left: what only 0694's run can show.
---

# FEATURE: explorer indexer as a service

## Summary

The indexer Lambda becomes a service on the box. It reads the ledger bucket
in S3 first, and the box store once Galexie moves there, last (0691). The
logic stays; what changes is the loop around it, the endpoints and the image.

## Current state

- Done: PR a), b) and c) are on `develop`. `serve` is built, not deployed.
- Done: the first x86_64 image is on GHCR, in a public package; its digest is
  in `notes/S-image-as-built.md`. `deploy-production.yml` builds the next
  ones on the tags that deploy Compute.
- Next: 0694 runs it on the box, pinned by digest, pulled without a login.
  Left for that first run, with 0692's role: a
  real `PutMetricData`, and how `*-ingestion-stall` reads a series that
  arrives in 15 s parts.
- In force: one runner at a time — two would race the cursor (why the Lambda
  has reserved concurrency 1). `serve` does not check it: the cutover (0694)
  stops the Lambda first.
- In force: PR b) changed the Lambda too. In `reconcile()` the cursor query,
  the HEAD and each file may take 120 s (`FILE_TIMEOUT`); it reaches
  production with the next release.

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
3. **c) image:** x86_64 container image on GHCR, built by the release
   workflow (planned private; public since the first push, see the note).

## Acceptance Criteria

- [x] PR a) is a pure move; tests unchanged (42 before and after)
- [ ] `serve` against S3 and production ClickHouse indexes the same rows as
      the Lambda over the same range (read-only check first). The read-only
      check is done, see Implementation Notes; against production ClickHouse
      it runs at the cutover (0694).
- [ ] An x86_64 image is built by CI and pinned by digest. CI built the
      first one on 2026-12-18; the pin is 0694's.
- [x] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`
      (§5.2.1; step 6 in PR c), `docs/architecture/infrastructure/infrastructure-overview.md`
      (§5.1 in PR c), `lore/3-wiki/project/architecture-snapshot-rust-backend.md`,
      `docs/deployment.md` (PR c: releases, the image)
- [x] **API types regenerated** — `Cargo.lock` changed (`aws-sdk-cloudwatch`);
      the regeneration gave no diff. PR c): N/A — no change under
      `crates/api/**`, `Cargo.{toml,lock}` or `libs/api-types/**`.

## Implementation Notes

What PR a) and PR b) built, the read-only check and its limits, the decisions
and what the reviews of #814 left (settled in PR c): `notes/S-serve-as-built.md`.
The image, its CI job and their decisions: `notes/S-image-as-built.md`.
