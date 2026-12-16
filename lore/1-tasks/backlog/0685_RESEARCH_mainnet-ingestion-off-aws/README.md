---
id: '0685'
title: 'RESEARCH: move mainnet ingestion from AWS to ch-prod-01 (Galexie, raw ledger files, indexers)'
type: RESEARCH
status: backlog
related_adr: ['0006', '0047', '0052', '0062']
related_tasks: ['0237', '0553', '0560', '0650', '0653', '0667', '0673', '0674']
tags:
  [
    priority-high,
    effort-large,
    layer-infrastructure,
    galexie,
    ingestion,
    hetzner,
    cost,
  ]
links: []
history:
  - date: '2026-12-04'
    status: backlog
    who: karolkow
    note: >
      Created as a handoff. Holds the research and the decisions taken so far
      while planning the move; building waits until the x402 facilitator
      milestones on the shared host are done.
  - date: '2026-12-10'
    status: backlog
    who: stkrolikiewicz
    note: >
      Decided at the 2026-12-10 daily: Galexie moves before
      x402's mainnet facilitator, stage 1 first. Decision 1 (stage 1 part) and 3
      taken; the trial is task 0687, from 2026-12-11.
---

# RESEARCH: move mainnet ingestion from AWS to ch-prod-01

## Summary

Galexie (stellar-core + export) runs on ECS Fargate and is about **55% of the
shared AWS account's net bill** (November 2026) on its own. ch-prod-01, the
Hetzner box that already runs ClickHouse, has the room to carry it. This task
plans the move of mainnet ingestion off AWS: Galexie first, then possibly the
raw ledger files, the indexers and the enrichment worker. Planning only; it ends
with the open decisions below taken and a build plan split into PRs.

## Current state

- Done: inventory of what the move touches in three projects; capacity, cost,
  disk IO and file-reader research (`notes/`).
- In force: the decisions in the table below.
- Stage 1 done (task 0687, closed 2026-12-15): since 2026-12-10 15:52 UTC the box's Galexie
  alone writes `production-stellar-ledger-data`, ECS at 0. Stage 2 and retention decided 2026-12-15. Build plan: `notes/G-stage-2-build-plan.md`; its tasks filed 2026-12-16 as 0689–0696 (stellar-prices-api's part is its own). Order changed 2026-12-16: readers first, Galexie to the box store last, no mirror.

## Goal and scope

**Destination:** a decided plan for mainnet ingestion leaving AWS: Galexie, the
raw ledger files, and whether the file readers (explorer indexer,
stellar-prices-api ledger processor) and the enrichment worker move too. The
enrichment worker joined the cost comparison on 2026-12-04; whether it moves is
part of decision 1. Testnet is analysed after mainnet.

Out of scope: API Lambdas, API Gateway, CloudFront (they stay in AWS); a standby
for the single ClickHouse host (separate; it weighs more once Galexie shares it).

## Decisions so far

| Decision                                                                                             | Why                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Galexie runs on ch-prod-01, not on ECS and not on a separate server.                                 | Largest cost item; the box has the room (`notes/R-capacity-ch-prod-01.md`).                                                                                                                                                                                                                                                                                                   |
| No data-lake fallback for mainnet ingestion.                                                         | Galexie caught up by itself after both long stalls; `ledgers` 50,457,424–65,802,787 has 0 gaps.                                                                                                                                                                                                                                                                               |
| Mainnet first; testnet decided after the mainnet plan.                                               | Cost sits on mainnet; testnet reads the public lake and works.                                                                                                                                                                                                                                                                                                                |
| Build now, before x402's mainnet facilitator (daily 2026-12-10).                                     | 0171 still waits on 0038, 0121, 0100, 0010; a trial without mainnet's unit on the box measures Galexie alone. Replaces "build after the x402 facilitator milestones".                                                                                                                                                                                                         |
| Stage 1 first: Galexie only, files stay in S3, indexers stay Lambdas.                                | Readers stay in AWS; Galexie's compute is ~90% of what the move saves. Stage 2 decided after the trial.                                                                                                                                                                                                                                                                       |
| Stage 2 goes ahead: files, indexers and enrichment on the box (2026-12-15, stkrolikiewicz).          | The plan was two stages; stage 1 held (task 0687).                                                                                                                                                                                                                                                                                                                            |
| Raw files: 30 days in S3 until stage 2, then 14 days on the box (2026-12-15, stkrolikiewicz).        | 30 days covers the oldest weekly backup; 14 days a restore from the newest, read locally; older restores read the lake. 14 days is ~43 GB, ~11 months to the 80% alert.                                                                                                                                                                                                       |
| Rejected: indexers on the box with files left in S3 for good.                                        | Egress for every file read (prices re-reads ~6–7×) costs more than the move saves (`notes/R-cost-shares.md`).                                                                                                                                                                                                                                                                 |
| Stage 2 order: readers first, Galexie to the box store last, no mirror (2026-12-16, stkrolikiewicz). | Galexie first needed a mirror under both live readers for weeks to months and saved nothing until a reader moved (review of #799). The explorer reading S3 costs at most ~8 USD a month of egress, against 2.5 USD for its Lambda and SQS plus its share of the indexers' Lambda egress, both gone on the box (`notes/R-cost-shares.md`); prices never reads S3 from the box. |

## Open decisions, in order (recommendations are the researcher's)

1. **Move everything, in two stages?** _Decided: stage 1 done (0687); stage 2
   goes ahead (table above)._ Stage 2: files, explorer indexer, prices ledger
   processor and enrichment on the box, with an S3-compatible store (versitygw
   passed the conditional-PUT test). Estimated in November
   (`notes/R-cost-shares.md`): Galexie alone ~152 USD a month (~55%),
   everything ~193 (~70%). Galexie's switch (0691, cutover step 3) needs stellar-prices-api's 0367 first; the explorer indexer moves before it.
2. **Clean up indexed raw files: keep 30 days?** _Decided (table above): 30 days
   in S3, applied once stellar-prices-api's 0366 is deployed; 14 days on the box._ Today nothing is deleted
   (ADR 0006; its own cost trigger is being crossed about now): 615 GB,
   +~92 GB a month. Options: 30-day lifecycle (its first run also removes the
   files already there); delete right after both readers passed (a cleaner
   reading two cursors from ClickHouse, small extra gain); keep forever (files
   stay in S3: on the box they would fill the free disk in 1–2 months). No
   reader of old files was found; explorer rows from the lake equal ours over
   80,000 ledgers. 30 days covers the oldest ClickHouse backup (weekly, 4 kept) by ~2 days.
   Recommended: 30 days, applicable now, before any move. **stellar-prices-api
   (its 0359): 35 days until its 0366 ships, then none** (it then reads gaps from the lake). **On the box
   (stage 2): a few days, a buffer for a stalled reader**; older restores and a lost box read the lake, so Galexie restarts at the tip (`notes/R-stage-2-retention-restore.md`).
3. **When does the 7-day trial run?** _Replaced 2026-12-10 (0687): overlap with
   ECS on the production bucket; restart ~21 min, a clean recreate 39 s (`notes/R-box-galexie-start-restart.md`)._ One mainnet
   Galexie on the box, memory cap ≤16 GiB, low CPU weight, persistent volume.
   Fail if uploads lag the Fargate task, ClickHouse inserts or the facilitator
   slow down, or a restart takes ≥10 min.
4. **Testnet:** lake, own Galexie, or one only to rehearse upgrades; after mainnet.

Needed before the trial (network outside 172.30.0.0/16, memory limits, S3
access without a static key): built in task 0687.

Then:

- **Alarms:** settled in 0687. The stall alarm sees the box's Galexie stop; the
  protocol watch reads the ECS task definition, which a test keeps on the box's
  digest. ADR 0062 amended 2026-12-11.
- **Cutover:** both exporters on one bucket (`append` uses conditional PUT, so
  duplicates are refused), then ECS `desiredCount 0` as the rollback.
- **stellar-prices-api** (stage 2): it takes the bucket from SSM `/platform/{env}/*`, is woken by
  its S3 events (SNS → SQS) and fails on a missing bucket; its 0367 changes both before Galexie leaves the bucket (0691).
- ADR 0047 point 3 amended 2026-12-11; ADR 0006 is amended by the lifecycle's build task.

## Related tasks

- ECS-era Galexie work, sorted 2026-12-11: 0650 done; 0653, 0667 superseded by
  0687; 0560 open, box restarts in notes/; 0673, 0674 deployed, unaffected.
- 0237: reboot-required alert, gated on a planned-reboot procedure.
- 0553: testnet environment (reads the lake).

## Acceptance Criteria

- [ ] Every open decision above is taken and recorded here.
- [ ] stellar-prices-api agreed to the retention and, for stage 2, its changes.
- [ ] The 7-day trial ran; result in `notes/`.
- [x] A build plan exists: tasks, PR split, cutover and rollback steps
      (`notes/G-stage-2-build-plan.md`).
- [ ] **Docs updated** — N/A for this planning task; the build tasks update
      `docs/architecture/**`, ADR 0006, ADR 0047 and ADR 0062.
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.

## Notes

- `notes/R-capacity-ch-prod-01.md` — RAM, CPU, disk space and IO, measured.
- `notes/R-cost-shares.md` — each part as a share of the AWS bill.
- `notes/R-galexie-storage-restart-resume.md` — backends, restart, resume, protocol votes; `notes/R-box-galexie-start-restart.md` — start, restart and overlap on the box, measured.
- `notes/R-raw-files-readers-retention.md` — readers, lake equality, retention.
- `notes/R-premise-attack-and-from-scratch.md` — independent review, from-scratch design.
- `notes/G-diagrams.md` — today, stage 1, stage 2; `notes/G-stage-2-build-plan.md` — tasks, PRs, cutover, rollback.
- `notes/R-related-work.md` — related tasks in three projects, alternatives not chosen, constraints.
- `notes/R-disk-retention-local-store.md` — disk growth and 80% horizon, no add-ons (auction), 14 vs 30 days, local S3 store tested (versitygw).
