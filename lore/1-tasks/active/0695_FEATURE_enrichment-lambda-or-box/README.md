---
id: '0695'
title: 'FEATURE: enrichment in stage 2 — keep the worker Lambda or move it to the box'
type: FEATURE
status: active
related_adr: []
related_tasks: ['0685', '0692', '0693', '0694']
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
  - date: '2026-12-21'
    status: active
    who: stkrolikiewicz
    note: >
      Released as production-2026.12.21-1-Compute, -2-CloudWatch and
      -3-EnrichmentBox (3d4e0fef). Prepare 1-5 done on the box, the worker
      still off. The stall alarm forced to ALARM at 14:20 UTC reached Slack,
      and was OK again at 14:21.
  - date: '2026-12-21'
    status: active
    who: stkrolikiewicz
    note: >
      Cut over: the box worker started at 14:26:15 UTC, the Lambda's mapping
      Disabled at 14:27:09. By 14:29 the queue and the DLQ were empty and
      nft_enrichment had 5 rows written after the switch. Concurrency 0 is
      in this PR; it needs a Compute deploy. Certificate enrichment-box-production: serial
      34FE430EAF1F22F1130D566AD4439730, ends 2027-12-21 14:15:48 UTC, SHA-256
      53:2E:44:40:7F:DC:D5:75:28:78:FD:5C:CE:4B:BC:83:8A:37:6B:D3:49:16:E0:7E:99:21:B1:29:A8:D6:5E:7E.
  - date: '2026-12-22'
    status: active
    who: stkrolikiewicz
    note: >
      Released as production-2026.12.22-1-Compute (869b4a87): the cdk diff
      showed the mapping removed and ReservedConcurrentExecutions 1 → 0, and
      nothing else but build noise. After the deploy no mapping reads
      production-enrichment, the queue is empty, both alarms OK. The CN
      lambda-enrichment-production stays in the ClickHouse map until the
      Lambda goes, so a rollback still works.
---

# FEATURE: enrichment in stage 2 — keep the Lambda or move it

## Summary

The enrichment worker reads no raw files, only its SQS queue, which the
indexer fills. Decided 2026-12-18 (stkrolikiewicz, with the team): **it moves
to ch-prod-01** with the rest of stage 2. It gets a `serve` binary over the
same queue and its own Roles Anywhere role; the Lambda stays until the
cutover.

## Current state

- Done: `serve` in `crates/enrichment-worker`, the stack
  `Explorer-production-EnrichmentBox`, docs (PR 825); the image in the release
  workflow (PR 837), the first one on GHCR; the container in the Ansible role
  `ingestion`, off (PR 839); the alarm `enrichment-stall` (PR 840). Released
  2026-12-21 (`production-2026.12.21-{1-Compute,2-CloudWatch,3-EnrichmentBox}`),
  the box pins that release's image (PR 845). Prepare is done: the role and
  certificate are on the box, the container gets an AWS session and reaches
  ClickHouse, both alarms are `OK`, and a forced `ALARM` of the stall alarm
  reached Slack.
- Cut over 2026-12-21 14:27 UTC. `production-2026.12.22-1-Compute` deleted
  the Lambda's mapping and set its reserved concurrency to 0; the Lambda stays
  deployed, and a rollback is `1` and a Compute deploy. Next, after a few days
  without an alarm (§ Left 4): the Lambda, its error alarm, its mTLS secret and
  its CN `lambda-enrichment-production` in the ClickHouse map. The CN goes with
  the Lambda, not before: without it a rollback gets 403 from Caddy.
- In force: the box's `serve` consumes the queue; the Lambda has no mapping
  and no concurrency. `production-enrichment-dlq-depth` and `production-enrichment-stall`
  are the worker's pages; the DLQ's 2 NGACT messages (SEP-1 timeouts, not this
  work) were purged before the cutover.

## The decision and its numbers

`notes/R-cost-egress-and-alarms.md`, measured over 30 days:

- The mainnet worker costs **~$0.3 a month** (Lambda 0.03, SQS ~0.15, X-Ray
  ~0.10, logs 0.02); moving saves almost nothing. It moves for stage 2: one
  place for ingestion, ClickHouse on the box's network instead of the
  internet and an mTLS secret.
- Egress does not decide it: bodies are capped, at most ~10 GB a month, under
  $1 on AWS. What changes is the source: one fixed, shared box IP (per-IP
  limits such as Pinata's) and a private network next to it (checked, no
  guard needed: S- note § SSRF).
- Memory: Lambda peak 42 MiB → container limit 128 MiB.
- The DLQ alarm reads the DLQ, and the redrive is the queue's, so it works
  under `serve` as before. The worker's `Errors` alarm goes quiet; no metric
  filter reads its log group. Replacement: `enrichment-stall`, the queue's
  oldest-message age.

## Implementation Plan

1. Measure cost and what it reaches outside — done (R- note).
2. Decide and record — done (above).
3. `serve` over the same queue and the box role — done, PR from this branch.
4. Image, container in 0694's role, deploy, alarm, then turn off the Lambda's
   event source mapping (S- note § Left).

## Acceptance Criteria

- [x] The decision and its numbers are recorded
- [ ] If moved: the worker runs on the box, the Lambda is off, the DLQ alarm
      still works (the worker on the box since 2026-12-21; the Lambda without
      mapping and concurrency since `production-2026.12.22-1-Compute`; the DLQ
      alarm `OK`, not forced since the cutover)
- [x] **Docs updated** — `docs/architecture/indexing-pipeline/enrichment.md`
      (§2, §6), `docs/architecture/infrastructure/infrastructure-overview.md`
      (§5.1, §5.6, secrets), `docs/deployment.md` (stack table, IP change,
      the box's images),
      `docs/architecture/security/clickhouse-rbac.md` (CN list),
      `docs/runbooks/internal-ca-and-certificates.md`, `infra-hetzner/ca/README.md`
      and `infra/README.md` (the third box stack in a CA rotation);
      `infra-hetzner/README.md` (cutover and rollback); `docs/runbooks/health.md`
      and `docs/architecture/technical-design-general-overview.md` (the alarm)
- [x] **API types regenerated** — `Cargo.lock` changed (the crate's new
      dependencies); regenerated, no change in `libs/api-types`.
