---
id: '0692'
title: 'FEATURE: box role for the ingestion services — CloudWatch PutMetricData, SQS SendMessage, S3 read of the ledger bucket'
type: FEATURE
status: backlog
related_adr: ['0054', '0062']
related_tasks: ['0685', '0691', '0693', '0695']
tags: [priority-medium, effort-small, layer-infra, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 3.'
---

# FEATURE: box role for the ingestion services

## Summary

The explorer indexer on the box must read the ledger bucket (until Galexie
moves last, 0691), publish `IngestionLagSeconds` and fill the enrichment
queue, as the Lambda does. Give the box a role for that through IAM Roles
Anywhere, on the same CA as Galexie's.

## Current state

- Next: nothing blocks it.
- In force: the one ingestion alarm is the indexer's own metric, BREACHING on
  missing data (`infra/src/lib/stacks/ingestion-alarms.ts`, ADR 0054); it
  keeps working when the metric comes from the box.

## Context

Galexie already gets credentials on the box via Roles Anywhere and
`credential_process` (`galexie-box-stack.ts`, 0687). The open question "alarms:
CloudWatch via the box role or Prometheus" (plan § Open for the team) is
answered here; this task assumes CloudWatch, as recommended, unless the team
decides otherwise.

## Implementation Plan

1. CDK: a Roles Anywhere profile and role allowed `cloudwatch:PutMetricData`
   (namespace-scoped), `sqs:SendMessage` on the enrichment queue only, and
   `s3:GetObject` plus `s3:ListBucket` on `production-stellar-ledger-data`.
   Without `ListBucket` a HEAD on a missing key answers 403, not 404, and the
   indexer's `s3_object_exists` takes anything but 404 as an error
   (`crates/indexer/src/handler/mod.rs`), so every poll at the tip would fail.
2. The box's credentials unit gets the second profile.
3. Test from the box: one metric datum and one message, read back; a HEAD on
   the next, missing ledger key answers 404.

## Acceptance Criteria

- [ ] The role exists, scoped to the namespace, the one queue and the bucket
- [ ] A test datum and message from the box arrive; a missing key is a 404
- [ ] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
