---
id: '0694'
title: 'FEATURE: Ansible role ingestion — indexer and processor containers on the box; explorer indexer cutover (step 2)'
type: FEATURE
status: backlog
related_adr: ['0054', '0062']
related_tasks: ['0685', '0693', '0692', '0696']
tags: [priority-high, effort-medium, infra-hetzner, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 6.'
---

# FEATURE: Ansible role `ingestion`; explorer indexer cutover

## Summary

Run the explorer indexer (0693) and stellar-prices-api's processor (its
stage 2 task) as containers on ch-prod-01, then move the explorer indexer off
its Lambda: cutover step 2 of the plan.

## Current state

- Next: needs 0693 and 0692; the processor part waits for stellar-prices-api
  (0367, then its processor as a service).
- In force: never the Lambda and the service at once.

## Implementation Plan

1. Role `infra-hetzner/ansible/roles/ingestion`: containers by digest,
   memory limits inside the box's budget (0687), restart policy, credentials
   from 0692.
2. Cutover: disable the Lambda's event source mapping, then start the
   service; it continues from `max(sequence)`.
3. Watch a few days: `IngestionLagSeconds`, gaps in `ledgers`.

**Rollback:** stop the service, re-enable the mapping; the Lambda resumes from
the same cursor, reading the mirror (0691).

The processor's cutover (plan step 3) follows the same pattern in
stellar-prices-api, with its own cursor and alarms.

## Acceptance Criteria

- [ ] The role runs the indexer; the processor added when its image exists
- [ ] Explorer indexer on the box for a few days, no gap, no lag alarm
- [ ] Rollback written in `infra-hetzner/README.md`
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`,
      `docs/architecture/infrastructure/infrastructure-overview.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
