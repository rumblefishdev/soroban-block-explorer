---
id: '0689'
title: 'OPS: 30-day lifecycle on production-stellar-ledger-data; ADR 0006 amended'
type: OPS
status: backlog
related_adr: ['0006']
related_tasks: ['0685', '0696']
tags: [priority-high, effort-small, layer-infra, ingestion, cost]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 0.'
---

# OPS: 30-day lifecycle on production-stellar-ledger-data

## Summary

Apply 0685's decision 2 in S3: raw ledger files expire after 30 days. Today
nothing is deleted (ADR 0006): ~615 GB and +~92 GB a month.

## Current state

- Done: decision 2 taken 2026-12-15 (0685, `9b8dea50`).
- Next: waits for stellar-prices-api's 0366 on production (release #458,
  run 49543522176 waiting for the `production` approval).
- In force: 30 days in S3 until stage 2; 14 days on the box after it (0690).

## Context

30 days covers the oldest of four weekly ClickHouse backups by ~2 days.
stellar-prices-api needs 35 days only until its 0366 ships; after that it
reads gaps from the public lake. No other reader of old files was found
(0685 `notes/R-raw-files-readers-retention.md`).

## Implementation Plan

1. Check 0366 is live: the processor's lake fallback is on production.
2. `infra/src/lib/stacks/ledger-bucket-stack.ts`: an `expiration` of 30 days
   on the bucket; its first run also removes the files already older.
3. Amend ADR 0006 (no lifecycle → 30 days, with the reason and the restore
   arithmetic); link 0685.
4. `cdk diff` shows only the lifecycle rule; deploy by hand (`docs/deployment.md`).

## Acceptance Criteria

- [ ] stellar-prices-api 0366 is on production before the rule is deployed
- [ ] The bucket expires files after 30 days; the oldest object is ≤ 31 days
      old two days after the deploy
- [ ] ADR 0006 amended
- [ ] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (retention of raw files)
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
