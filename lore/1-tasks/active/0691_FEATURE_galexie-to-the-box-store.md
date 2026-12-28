---
id: '0691'
title: 'FEATURE: Galexie to the box store, after its readers (cutover step 3, no mirror)'
type: FEATURE
status: active
assignee: stkrolikiewicz
related_adr: ['0006', '0062']
related_tasks: ['0685', '0689', '0690', '0692', '0693', '0694', '0696']
tags: [priority-high, effort-small, infra-hetzner, galexie, ingestion]
links: ['https://github.com/rumblefishdev/soroban-block-explorer/pull/799']
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 2.'
  - date: '2026-12-16'
    status: active
    who: stkrolikiewicz
    note: 'Started after 0690 (versitygw live on the box, #797 merged).'
  - date: '2026-12-16'
    status: blocked
    who: stkrolikiewicz
    by: ['0694']
    note: >
      Stage 2 order changed to readers first (Karol's review of #799): Galexie
      switches to the box store after its readers, with no mirror. Waits for
      the explorer indexer on the box (0694) and for stellar-prices-api off the
      bucket's S3 events (its 0367, or its processor on the box). The mirror
      built for the first order is parked in #799 (draft). versitygw's fsync
      deployed meanwhile.
  - date: '2026-12-22'
    status: active
    who: stkrolikiewicz
    note: >
      Unblocked: the indexer runs on the box since 2026-12-18 and prices'
      processor is installed there, off (0694). The switch is written and
      tested locally; the window itself comes after the holidays.
  - date: '2026-12-23'
    status: active
    who: stkrolikiewicz
    note: >
      The window was moved up to today and done: Galexie, the indexer and
      prices' processor use the box store. No gap. Next: a few days of watching.
---

# FEATURE: Galexie to the box store, after its readers (cutover step 3)

## Summary

Galexie on ch-prod-01 switches from `production-stellar-ledger-data` to the
box store (versitygw, 0690) once no reader needs the bucket's events and every
reader of its files is on the box, re-pointed in the same window: cutover
step 3 of the plan. The readers move first, so no mirror box store → S3.

## Current state

- **Live since 2026-12-23, 10:16 UTC.** Galexie writes to the box store, the
  indexer and prices' processor read it, and S3 gets nothing. Runbook and
  rollback: `infra-hetzner/README.md`, "Galexie to the box store".
- **Every operator** needs a checkout with that section, and
  `galexie_box_store=true` and `prices_box_running=true` in their inventory:
  an older checkout has no check and would move Galexie back to S3.
- **Open:** a few days of watching.
- In force: no mirror; prices never reads S3 from the box (0685 decisions,
  2026-12-16).

## Context

The first plan moved Galexie first and fed the Lambdas through a mirror (#799;
three reviews, then Karol's). That saved nothing until a reader moved, and it
put versitygw and a bash mirror under both live readers, one of them
stellar-prices-api's, for weeks to months. The explorer reading S3 from the
box costs at most ~92 GB × 0.09 ≈ 8 USD a month of egress, against 2.5 USD
for its Lambda and SQS plus its share of the indexers' ~8 USD Lambda egress
to ClickHouse (estimate), both gone on the box; prices re-reads each file
6–7×, so it never reads S3 from the box (0685, `notes/R-cost-shares.md`).

## Implementation Plan

1. [x] The switch, from #799 without its mirror.
2. [x] Prepare on the box, but for the other operators' checkouts.
3. [x] The window: Galexie, the indexer and prices' processor together.
4. [ ] Watch a few days: `IngestionLagSeconds`, gaps in `ledgers`.

**Rollback** is the same switch the other way, with `--tags galexie,ingestion`
and never `versitygw`, which fails the run when versitygw is what broke. Prices'
processor stays on: stellar-prices-api#483 deletes the Lambda it went back to.

## Design Decisions

### From Plan

1. **Override files, passed only in box mode.** S3 mode needs neither
   versitygw's network nor its keys (Oskar's review of #799), and its effective
   config is the one that runs: installing this leaves Galexie alone.
2. **`galexie_box_store` moves Galexie and the indexer together**, as neither
   works without the other.

### Emerged

3. **versitygw gets AWS's region** (`VGW_REGION: eu-central-1`). It refuses a
   request signed for another, and the indexer signs for `AWS_REGION`: with the
   default, `us-east-1`, the released image failed on every file. A setting of
   ours, so no release. Prices' `LEDGER_S3_REGION` follows, and creating a
   bucket now needs the region in its body.
4. **The endpoint comes from the SDK's `AWS_ENDPOINT_URL_S3`**, not from
   Galexie's `endpoint_url`, so the base file's config does not change.
5. **A run moves Galexie only when told to.** The inventory is per laptop, so
   `tasks/preflight.yml` compares it with the container, running or stopped; a
   move needs it stopped and `-e galexie_move=true`. It also refuses to start on
   a box store without the indexer's newest ledger: Galexie would replay from
   `galexie_start_ledger`.
6. **The seed copies 200 ledgers, not one**, for a reader a little behind, and
   works both ways. The way back reads the disk, so versitygw may be down. It
   leaves out Galexie's metadata, which no reader uses: curl 8.5 in Galexie's
   image signs those headers in an order versitygw refuses (403).

## Findings

- **Tested locally (2026-12-22)** with the images the box pins, versitygw set
  up as ours and real ledger files: the indexer read 71 of 71 (66128000 to
  66128070, 11 of them brought by the seed), and prices' processor read them
  too. Galexie, on testnet, resumed after the store's newest ledger and put its
  own files there, the first real uploads to versitygw (#799 had none), without
  asking `credential_process`.
- **The seed on 240 real files, each with the nine metadata names of a live
  one:** 200 copied, every byte the same. The first version failed there with
  403; its test had one name per file, and now has the pair that broke it.
- **The seed from the live bucket, with Galexie's own role (2026-12-22):** 200
  copied in 23 s, and a second run brought the 7 written meanwhile. All 207 have
  the MD5 that S3 gives, with no gap (66132816 to 66133022). Galexie, the
  indexer and the enrichment worker ran on without a restart.
- **The window (2026-12-23, UTC).** Galexie stopped at 10:07:50 on 66145810 and
  started at 10:15:58, after the seed. First upload 10:17:54, then 4 minutes of
  waiting for a checkpoint; the explorer was at the tip at 10:23:13, 15 minutes
  after the stop. Prices was there at 10:17, through the lake. No gap in the
  first 1,075 ledgers. Each stall alarm paged once and cleared by 10:26.
- **Not tested on production:** the way back to S3.

## Acceptance Criteria

- [x] versitygw fsyncs each PUT before answering (`VGW_FSYNC`, deployed)
- [x] Galexie writes to the box store; the box readers read it
- [ ] A few days without a gap in `ledgers` and without a lag alarm
- [x] Switch and rollback written in `infra-hetzner/README.md`
- [x] **Docs updated** — `indexing-pipeline-overview.md`,
      `infrastructure-overview.md`, `docs/deployment.md` § Galexie; they
      say "live" since the window
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
