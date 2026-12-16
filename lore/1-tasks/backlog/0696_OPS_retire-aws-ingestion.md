---
id: '0696'
title: 'OPS: retire AWS ingestion — indexer Lambda, ingest SNS/SQS, ledger bucket (stage 2 end)'
type: OPS
status: backlog
related_adr: ['0006', '0047', '0062']
related_tasks: ['0685', '0689', '0691', '0694', '0695']
tags: [priority-medium, effort-medium, layer-infra, ingestion, cost]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 8.'
---

# OPS: retire AWS ingestion

## Summary

After a week without a rollback, remove what stage 2 left unused in AWS: the
production indexer Lambda, the ingest SNS/SQS, and the ledger bucket once its
lifecycle (0689) empties it (plan step 5).

## Current state

- Next: needs every other stage 2 task, and stellar-prices-api off the
  bucket (its 0367; its processor service only if it moves to the box).
- In force: from here a rollback means copying the box store back to a
  bucket.

## Implementation Plan

1. CDK: remove the indexer Lambda, the ingest SNS topic and SQS queue, and
   the bucket's event notifications.
2. When the bucket is empty, delete it; `galexie-box-stack.ts` and 0692's
   role lose their S3 rights.
3. Docs and ADRs 0006, 0047, 0062 brought to the box-only state.

## Acceptance Criteria

- [ ] A week on the box without a rollback before the first removal
- [ ] Lambda, SNS and SQS gone; `cdk diff` clean
- [ ] Bucket deleted after it emptied
- [ ] ADRs 0006, 0047, 0062 amended
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`,
      `docs/architecture/infrastructure/infrastructure-overview.md`,
      `docs/architecture/technical-design-general-overview.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
