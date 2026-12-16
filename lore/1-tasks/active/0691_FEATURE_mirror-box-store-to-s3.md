---
id: '0691'
title: 'FEATURE: mirror the box store to S3, then switch Galexie to the box store (cutover step 1)'
type: FEATURE
status: active
assignee: stkrolikiewicz
related_adr: ['0006', '0062']
related_tasks: ['0685', '0690', '0696']
tags: [priority-high, effort-small, infra-hetzner, galexie, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 2.'
  - date: '2026-12-16'
    status: active
    who: stkrolikiewicz
    note: 'Started after 0690 (versitygw live on the box, #797 merged).'
---

# FEATURE: mirror the box store to S3; Galexie to the box store

## Summary

While the readers are still Lambdas, every file Galexie writes on the box must
also reach `production-stellar-ledger-data`. A mirror (`aws s3 sync` loop)
keeps the Lambdas fed and S3 complete for a rollback. With it running, Galexie
switches from S3 to the box store: cutover step 1 of the plan.

## Current state

- Done: 0690, versitygw on the box (#797). Mirror, Galexie switch, alert
  rule and runbook written; mirror tested on the box against versitygw
  (`tests/galexie-mirror.test.sh`) and its curl signing against real S3;
  Galexie's own SDK against versitygw up to its first ledger. Three reviews.
- Next: the cutover (`infra-hetzner/README.md`, "Box store cutover"); after
  merge, pin the rule in soroban-infrastructure (until then no alert).
- In force: Galexie's role already may Put, Get and List on the bucket
  (`infra/src/lib/stacks/galexie-box-stack.ts`).

## Context

Galexie resumes at the newest file + 1, so the box store is seeded with the
newest files from S3 first. The readers are woken by the bucket's S3 events,
which the mirror's PUTs raise as before.

## Implementation Plan

1. Mirror: a container or unit running `aws s3 sync` in a loop on Galexie's
   credentials (`credential_process`); a lag metric (newest key on the box vs
   in S3).
2. Cutover: seed the store with the newest files; stop Galexie; set
   `endpoint_url` and the destination; start the mirror, then Galexie.
3. Watch a few days: mirror lag, `IngestionLagSeconds`.

**Rollback:** Galexie back to S3; it resumes after the newest file the mirror
put there.

## Implementation Notes

- `infra-hetzner/ansible/roles/galexie/files/galexie-mirror`: bash over
  curl, the `mirror` service of `docker-compose.galexie.yml` (profile
  `box-store`, image `amazon/aws-cli:2.44.1` pinned by digest).
- Role `galexie`: `galexie_box_store` (default false) switches
  `galexie.env` (destination, `GALEXIE_ENDPOINT_URL`, `GALEXIE_REGION`) and
  the compose profile; with it off, the mirror is stopped. `site.yml` runs
  `versitygw` before `galexie` (its network, its keys).
- `infra-hetzner/monitoring/rules/explorer-production.yml`:
  `explorer-mirror-behind`, `promtool check rules` passes.
- Box tests (2026-12-16): the mirror test passed in 15 s (seed, order
  across a partition boundary, 412 skip, metadata, metric from the seed on
  and 0644, removed on stop, restart from S3's newest). Against `production-stellar-ledger-data`, as
  Galexie's role: list 200, GET with metadata 200, PUT of a probe key
  outside the notification's `.xdr.zst` filter 200 then 412, metadata and
  Content-Type kept; probe removed. A throwaway Galexie (the live image)
  against a versitygw test bucket wrote `.config.json` (PutFileIfNotExists),
  listed the store and resumed after the seeded ledger; a ledger upload
  itself needs Captive Core's catch-up, so the cutover is its first.

## Design Decisions

### From Plan

1. **Galexie's credentials for S3**, through its `credential_process`.
2. **Seed before Galexie starts**: the mirror copies S3's newest ledger into
   the box store; Galexie's `depends_on` waits for that healthcheck.

### Emerged

3. **Newest-first loop, not `aws s3 sync`** (agreed 2026-12-16): the live
   partition held ~42k keys, so each sync would list it whole (~43 LISTs, ~$45
   a month at a 10 s loop, 10–20 s lag). Keys follow from the ledger number:
   the mirror computes the next one and lists S3 once, at its start.
4. **curl, not the aws CLI, per ledger**: ~0.6 s of CLI start per call
   against milliseconds; metadata passes as `x-amz-meta-*` headers verbatim.
   The CLI runs each `credential_process` anew, so the script keeps the
   session until its early Expiration, as the SDK does.
5. **Galexie signs `us-east-1` on the box store**: versitygw refused
   `eu-central-1` on ListBuckets (AuthorizationHeaderMalformed) and accepted
   it elsewhere; one region for every call.
6. **versitygw's root keys for Galexie**: box-local, no IAM in versitygw yet.
7. **Lag signal = close time of S3's newest ledger**, in stellar-x402's
   node-exporter textfile directory: one metric covers a stalled Galexie and
   a stalled mirror. The series carry x402's `project`; the rule sets its own.
   Moved out of that directory on a stop, so x402-textfile-stale stays quiet
   after a rollback.
8. **Rule in this repo, pinned by soroban-infrastructure**, as stellar-x402's
   are (its monitoring README, "x402's rules").
9. **Crash-only mirror**: any unexpected HTTP status exits; Docker restarts it
   from S3's newest ledger, and the conditional PUT makes the overlap free.
10. **The switch in `inventory.ini`, not `-e`** (review): the inventory pins
    `galexie_box_running`, so a later `--tags galexie` run without the `-e`
    would have rolled Galexie back to S3 unnoticed.

## Issues Encountered

- Review (8 findings, 7 fixed): the metric was 0600 under `umask 077`, which
  stellar-x402's node-exporter (`nobody`) cannot read; no metric until the
  first copy after a start; the `-e` switch above. Kept: versitygw's root keys
  in Galexie's env in S3 mode too (decision 6).
- Reviews 2 and 3 (10 findings, all fixed): no timeout on curl or
  `credential_process` (a hung request kept a "healthy" mirror stuck); a new
  script not restarted on deploy; compose on the Galexie project now needs
  `sudo` (root-only `root.env`); the bucket name restated across two roles,
  now `versitygw_bucket`; docs on the alert's firing at cutover and before
  its pin, and on versitygw restarts now interrupting Galexie.

## Acceptance Criteria

- [ ] Mirror runs on the box with a lag signal
- [ ] Galexie writes to the box store; S3 receives every file through the mirror
- [ ] A few days without a gap in `ledgers` and without a lag alarm
- [x] Rollback written in `infra-hetzner/README.md`
- [x] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`
      and `docs/architecture/infrastructure/infrastructure-overview.md`
- [x] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
