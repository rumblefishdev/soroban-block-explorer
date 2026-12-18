---
id: '0694'
title: 'FEATURE: Ansible role ingestion — indexer and processor containers on the box; explorer indexer cutover (step 1)'
type: FEATURE
status: active
related_adr: ['0054', '0062']
related_tasks: ['0685', '0691', '0692', '0693', '0696']
tags: [priority-high, effort-medium, infra-hetzner, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 6.'
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: 'Started: the role and the written cutover first, nothing that changes production.'
---

# FEATURE: Ansible role `ingestion`; explorer indexer cutover

## Summary

Run the explorer indexer (0693) and stellar-prices-api's processor (its
stage 2 task) as containers on ch-prod-01, then move the explorer indexer off
its Lambda, reading S3 while Galexie still writes there: cutover step 1 of
the plan (readers first, 2026-12-16).

## Current state

- Next: ready to start for the indexer: 0692's role is on the box and 0693's
  first image is on GHCR. The processor part waits for stellar-prices-api
  (0367, then its processor as a service).
- In force: never the Lambda and the service at once. The processor never
  runs on the box while Galexie writes S3: it re-reads each file 6–7×, ~50–58
  USD a month of egress; it starts with Galexie's switch (0691).

## Implementation Plan

1. Role `infra-hetzner/ansible/roles/ingestion`: containers by digest,
   memory limits inside the box's budget (0687), restart policy, credentials
   from 0692. The indexer's package on GHCR is public: no token, no login.
   The first digest, and what the container needs, are in 0693's
   `notes/S-image-as-built.md`; for the cutover pin the image of a release
   tag, so the box runs the Lambda's commit.
2. Cutover: disable the Lambda's event source mapping, then start the
   service; it continues from `max(sequence)`.
3. Watch a few days: `IngestionLagSeconds`, gaps in `ledgers`.

**Rollback:** stop the service, re-enable the mapping; the Lambda resumes from
the same cursor, reading what Galexie still writes to S3.

The processor, if it moves (plan step 2's alternative), starts in Galexie's
switch window (0691), reading the box store, with its own cursor and alarms.

## Acceptance Criteria

- [ ] The role runs the indexer; the processor added in Galexie's switch
      window (0691), once its image exists
- [ ] Explorer indexer on the box for a few days, no gap, no lag alarm
- [ ] Rollback written in `infra-hetzner/README.md`
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`,
      `docs/architecture/infrastructure/infrastructure-overview.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
