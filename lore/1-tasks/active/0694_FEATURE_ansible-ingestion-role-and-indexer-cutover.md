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

- **The box is production's indexer since 2026-12-18 13:28:24 UTC**, on the
  image of `production-2026.12.18-1-Compute` (`edb30398`). The Lambda's
  mapping is disabled by hand; rollback: `infra-hetzner/README.md`, "Indexer
  on the box".
- `indexerBox.live: true` is deployed: Compute's template holds the mapping
  disabled (read 2026-12-22).
- **The processor is installed, off** (`prices_box_running`). Prepare was done
  on 2026-12-22 with the image of stellar-prices-api's `prod-2026-12-22-2`: it
  reaches ClickHouse and versitygw from the box, the store's keys and the
  metrics key work. It starts with Galexie's switch (0691).
- **To do before that:** the pin is now `prod-2026-12-22-3`, the first image that
  sends `IngestionLagSeconds`. Bring it to the box: `--tags ingestion`, then
  Prepare's step 3 (pull, networks).
- In force: never a Lambda and its service at once. The processor never reads
  S3 from the box: it re-reads each file 6–7×, ~50–58 USD a month of egress.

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

- [ ] The role runs the indexer (since 2026-12-18) and the processor (in the
      role since 2026-12-22, off; started in Galexie's switch window, 0691)
- [ ] Explorer indexer on the box for a few days, no gap, no lag alarm
- [x] Rollback written in `infra-hetzner/README.md`
- [x] **Docs updated** — `indexing-pipeline-overview.md`,
      `infrastructure-overview.md`, `security/clickhouse-rbac.md`;
      also `docs/deployment.md`, `docs/backfills.md`, `docs/runbooks/health.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.

## Design Decisions

### Emerged

1. **On ClickHouse's network, with a placeholder password.**
   `ingestion_writer` has no password and is admitted from `172.30.0.0/16`,
   `app_default`. The same network admits `dev_shared`, an admin. Accepted for
   the indexer (no port, reads only our bucket); a network of its own needs an
   ACL change and a ClickHouse recreate. 0695's worker fetches URLs that
   issuers choose, so it decides for itself: its fetchers take https only,
   while ClickHouse on this network speaks plain HTTP.
2. **Two switches, off by default.** `indexer_box_running` (inventory) starts
   the container, and the playbook first asks AWS that the Lambda's mapping is
   off. `indexerBox.live` (`production.json`) makes Compute deploy the mapping
   disabled. Off, the template is as before: an explicit `Enabled: true` would
   be a change, and deploying it would turn on a mapping paused by hand.
3. **`rm -sf` on rollback, not `stop`.** Left stopped, the container keeps the
   id of a network that the next reboot remakes, and does not start again
   (reproduced locally). Left running, it survives the stack's down and up.
4. **The checks run before any role** (`tasks/preflight.yml`, from the review
   of #832). Failing in the role, the last one, dropped the ClickHouse and
   Caddy restarts that earlier roles had queued. A container running while the
   inventory says `false` also stops the run: otherwise a new digest would be
   installed and never reach it.
5. **The processor is a Compose project of its own**, not a service of
   `ingestion`. Its keys are env files that only root reads, and compose reads
   them on every command: in `ingestion` a missing one would stop the indexer's
   `up` and its rollback.
6. **It reads the store with versitygw's root keys**, as 0690 meant for every
   reader. They can also write and delete. A read-only account needs
   versitygw's IAM turned on.

## Findings

- **The cutover (2026-12-18, UTC).** Mapping off asked 13:26:06, `Disabled`
  by 13:26:21, the Lambda's last `REPORT` 13:26:47 (ledger 66061811), `serve`
  started 13:28:24 at 66061812. Highest lag 94 s, 2 s a minute later, no gap,
  no alarm. One more invocation ran after `Disabled` and after a `REPORT`:
  only the second look, 30 s later, showed it, so keep both looks.
- **"The next Compute deploy re-enables the ESM" was not what happens.** In 90
  days of CloudTrail CloudFormation made no `UpdateEventSourceMapping` over 40
  production Compute deploys; the last change is the hand one of 2026-12-07. No
  deploy met a disabled mapping, so the docs now say "may", and only for a
  deploy that changes the mapping.
- **Stall alarm.** No data pages about 9 minutes after the last point
  (2026-12-07, 12-11); a 12-minute gap kept the lag over 60 s for about 4
  minutes. A switch under 8 minutes should not page. Metrics sent every 15 s
  cannot page falsely: the alarm needs three bad minutes and each has data.
- **"Planned reboot" would have started a second indexer**: its resume loop
  enables the Lambda's mapping. Corrected in the README.
- The protocol watch compares the Lambda's `STELLAR_XDR_MAJOR`, not the box's
  image: after the cutover it can pass while the box is behind. Its runbook
  now has the box's step; the watch itself is in 0696's plan.
- **The processor's container, tested locally (2026-12-22)** with the released
  image, a ClickHouse 26.3 with our `services.xml` and versitygw v1.11.0: from
  a cursor set by hand it wrote candles as `prices_writer`, with the files from
  the public lake (the store was empty). A wrong store key gives
  `SignatureDoesNotMatch` and retries. SIGTERM ended it in 1 s.
- **It reads from versitygw (2026-12-22, local):** the image of
  `prod-2026-12-22-3`, 240 real ledger files in the store and no way out to the
  lake. All 3,833 SDEX candles of 18 whole minutes equal production's. Not
  covered: AMM pools (their registry was empty), and the store on the box.
- **Before 0691's window, in stellar-prices-api:** the alarm on
  `IngestionLagSeconds`, which its processor sends since `prod-2026-12-22-3`.
  Without it only `rollup-freshness-1m` would notice a stall on the box.
- **The public lake stops at times**, and it is the processor's fallback and its
  Lambda's rollback: no new file since 12:22 UTC on 2026-12-22, still none at
  13:07; over 84 minutes on 2026-12-18 (stellar-prices-api 0367). Check that it
  is live before the switch.
