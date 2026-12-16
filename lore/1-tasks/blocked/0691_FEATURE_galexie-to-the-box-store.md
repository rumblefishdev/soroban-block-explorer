---
id: '0691'
title: 'FEATURE: Galexie to the box store, after its readers (cutover step 3, no mirror)'
type: FEATURE
status: blocked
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
---

# FEATURE: Galexie to the box store, after its readers (cutover step 3)

## Summary

Galexie on ch-prod-01 switches from `production-stellar-ledger-data` to the
box store (versitygw, 0690) once no reader needs the bucket's events and every
reader of its files is on the box, re-pointed in the same window: cutover
step 3 of the plan. The readers move first, so no mirror box store → S3.

## Current state

- Blocked by: 0694 (explorer indexer on the box, reading S3) and
  stellar-prices-api off the bucket's S3 events (its 0367, or its processor
  moving to the box in this task's window, reading the box store).
- Done: versitygw fsyncs every PUT before answering (`VGW_FSYNC: 'true'`),
  deployed 2026-12-16 with `--tags versitygw` while nothing wrote to it: two
  `fsync` calls per PUT under strace, p50 of a 200 KB PUT 2.6 ms before and
  after.
- Parked: #799 (draft, branch `feat/0691_mirror-box-store-to-s3`): the mirror
  for the first order, and Galexie's switch (env, compose, role). Reuse the
  switch, drop the mirror.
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

1. Take #799's switch: `galexie_box_store` in `inventory.ini` (every
   checkout's copy: it is gitignored), `galexie.env` (destination,
   `GALEXIE_ENDPOINT_URL`, region `us-east-1`: versitygw accepts only its own
   `VGW_REGION`, unset here, v1.11.0 `cmd/versitygw/main.go`), Galexie on
   versitygw's network with its root keys, `site.yml` running role
   `versitygw` before `galexie`. #799 joins that network in S3 mode too, so a
   rollback fails if the network is gone (Oskar's review): put the box-store
   parts in an override file that only box mode passes. Not its mirror, its `depends_on` on the
   mirror's seed, its metric or its rule: `production-ingestion-stall` covers
   a stall (ADR 0062, amendment of 2026-12-11).
2. The switch, one window: stop Galexie; seed the box store with S3's newest
   ledger, the newest key of Galexie's own pattern
   (`[0-9A-F]{8}--N-N/[0-9A-F]{8}--N.xdr.zst`, so a stray key sorting before
   `F` is never taken for it), by a one-off copy as Galexie's role (`credential_process`), keeping
   its metadata and Content-Type; start Galexie on the box store; re-point the
   box readers to versitygw. If the core's last closed ledger is that newest
   file, Galexie resumes from its own state (39 s once, 2026-12-11);
   otherwise go-stellar-sdk v0.8.0 wipes its storage dir and catches up from
   a checkpoint (~10–20 min): it wipes when LCL > start − 1 (`run_from.go:79`).
   Seeding 14 days (~43 GB, ~4 USD) instead lets a restore from the newest
   backup read locally from day one.
3. Watch a few days: `IngestionLagSeconds`, gaps in `ledgers`.

**Rollback:** the explorer indexer back to S3; prices' processor, if it moved,
back to its AWS path, never on the box reading S3; Galexie back to S3 with
`--tags galexie` alone (with the switch, `site.yml` runs role `versitygw`
first, and it fails the host when versitygw is what broke). S3 lacks what
Galexie wrote since the switch: copy it from the box store first, or Galexie
exports it again.

Learned in #799, for the switch: compose on the Galexie project then needs
`sudo` (root-only `root.env`); a versitygw recreate refuses Galexie's uploads,
so it may restart and lose minutes; Galexie's SDK wrote `.config.json`,
listed and resumed against versitygw (2026-12-16), a ledger upload untried.
Oskar checked upstream: `endpoint_url = ""` leaves the SDK on AWS (it sets
`BaseEndpoint` only when non-empty), and a ledger put twice is a logged skip
(`PutFileIfNotExists`).

## Acceptance Criteria

- [x] versitygw fsyncs each PUT before answering (`VGW_FSYNC`, deployed)
- [ ] Galexie writes to the box store; the box readers read it
- [ ] A few days without a gap in `ledgers` and without a lag alarm
- [ ] Switch and rollback written in `infra-hetzner/README.md`
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`
      and `docs/architecture/infrastructure/infrastructure-overview.md`
      (so far: the box store's fsync and its place in the order);
      `docs/deployment.md` § Galexie: the box store, `sudo`, a link to the
      README's switch
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
