---
id: '0695'
title: 'FEATURE: enrichment in stage 2 — keep the worker Lambda or move it to the box'
type: FEATURE
status: active
related_adr: []
related_tasks: ['0685', '0692', '0693']
tags: [priority-medium, effort-small, ingestion, enrichment]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 7.'
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: 'Activated. Team decided 2026-12-18: the worker moves to the box.'
---

# FEATURE: enrichment in stage 2 — keep the Lambda or move it

## Summary

The enrichment worker reads no raw files, only its SQS queue, which the
indexer fills. With the indexer on the box publishing to SQS (0692), the
worker can stay a Lambda. Decide whether moving it saves enough to be worth
it, and do it if so (plan step 4).

## Current state

- Next: decide with the team (plan § Open for the team); needs 0693.
- In force: nothing changes for enrichment until decided here.

## Implementation Plan

1. Measure the worker's monthly cost and what it reaches outside (IPFS
   gateways, SEP-1 hosts) — egress from the box vs the Lambda.
2. Decide and record here.
3. If it moves: a `serve` loop over the same queue (or a box queue), image,
   container in 0694's role, then turn off the Lambda's event source mapping.

## Acceptance Criteria

- [ ] The decision and its numbers are recorded
- [ ] If moved: the worker runs on the box, the Lambda is off, the DLQ alarm
      still works
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/enrichment.md`,
      or `N/A — stays a Lambda`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
