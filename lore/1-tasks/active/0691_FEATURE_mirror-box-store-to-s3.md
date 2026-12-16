---
id: '0691'
title: 'FEATURE: mirror the box store to S3, then switch Galexie to the box store (cutover step 1)'
type: FEATURE
status: active
assignee: stkrolikiewicz
related_adr: ['0006', '0062']
related_tasks: ['0685', '0690', '0696']
tags: [priority-high, effort-small, infra-hetzner, galexie, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 2.'
  - date: '2026-12-16'
    status: active
    who: stkrolikiewicz
    note: 'Started after 0690 (versitygw live on the box, #797 merged).'
---

# FEATURE: mirror the box store to S3; Galexie to the box store

## Summary

While the readers are still Lambdas, every file Galexie writes on the box must
also reach `production-stellar-ledger-data`. A mirror (`aws s3 sync` loop)
keeps the Lambdas fed and S3 complete for a rollback. With it running, Galexie
switches from S3 to the box store: cutover step 1 of the plan.

## Current state

- Done: 0690, versitygw on the box (#797).
- Next: the mirror's design.
- In force: Galexie's role already may Put, Get and List on the bucket
  (`infra/src/lib/stacks/galexie-box-stack.ts`).

## Context

Galexie resumes at the newest file + 1, so the box store is seeded with the
newest files from S3 first. The readers are woken by the bucket's S3 events,
which the mirror's PUTs raise as before.

## Implementation Plan

1. Mirror: a container or unit running `aws s3 sync` in a loop on Galexie's
   credentials (`credential_process`); a lag metric (newest key on the box vs
   in S3).
2. Cutover: seed the store with the newest files; stop Galexie; set
   `endpoint_url` and the destination; start the mirror, then Galexie.
3. Watch a few days: mirror lag, `IngestionLagSeconds`.

**Rollback:** Galexie back to S3; it resumes after the newest file the mirror
put there.

## Acceptance Criteria

- [ ] Mirror runs on the box with a lag signal
- [ ] Galexie writes to the box store; S3 receives every file through the mirror
- [ ] A few days without a gap in `ledgers` and without a lag alarm
- [ ] Rollback written in `infra-hetzner/README.md`
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`
      and `docs/architecture/infrastructure/infrastructure-overview.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
