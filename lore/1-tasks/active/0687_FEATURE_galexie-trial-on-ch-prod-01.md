---
id: '0687'
title: 'FEATURE: run mainnet Galexie on ch-prod-01 for the 7-day trial (stage 1 of 0685)'
type: FEATURE
status: active
assignee: stkrolikiewicz
related_adr: ['0006', '0047', '0062']
related_tasks: ['0685', '0240', '0560', '0237']
tags:
  [
    'infra-hetzner',
    'galexie',
    'ingestion',
    'cost',
    'priority-high',
    'effort-medium',
  ]
links:
  - https://github.com/rumblefishdev/soroban-block-explorer/tree/develop/lore/1-tasks/backlog/0685_RESEARCH_mainnet-ingestion-off-aws
history:
  - date: '2026-12-09'
    status: active
    who: stkrolikiewicz
    note: >
      Created to build what 0685's 7-day trial needs, ahead of x402's mainnet
      (0171 still waits on 0038, 0121, 0100 and 0010). Starting it before the
      x402 milestones end changes 0685's "build after" decision: proposed to
      Karol for the 2026-12-10 daily. Nothing deployed.
  - date: '2026-12-10'
    status: active
    who: stkrolikiewicz
    note: >
      Decided at the 2026-12-10 daily without Karol, recorded in 0685.
      Steps 3–5 start; Karol reviews the order and the subnet on return.
  - date: '2026-12-10'
    status: active
    who: stkrolikiewicz
    note: >
      Deployed steps 2–5: the CDK stack, the box's cert (key made on the box,
      CSR signed), the credentials unit, compose + env, and ClickHouse's
      ceiling at 85 GiB without a restart. Galexie itself not started.
  - date: '2026-12-10'
    status: active
    who: stkrolikiewicz
    note: >
      Started 14:25 UTC on the scratch bucket, caught up in 27 min; restart with
      the volume 20 m 51 s. From 15:14 UTC writes the production bucket next to
      ECS (overlap) instead of the 7-day scratch trial. Karol reviews.
      15:52 UTC: ECS live service at desiredCount 0; the box writes every file.
---

# Run mainnet Galexie on ch-prod-01 for the 7-day trial

## Summary

0685 plans moving Galexie (~55% of the shared AWS bill) from ECS Fargate to
ch-prod-01, and asks for a 7-day trial first: one mainnet Galexie on the box,
writing next to the ECS one, with fail criteria. This task builds what the trial
needs and runs it. The cutover, and stage 2, are later tasks.

## Stan teraz

- Since 2026-12-10 15:52 UTC the box's Galexie alone writes the production
  bucket; ECS `production-galexie-live` at `desiredCount 0` (rollback: 1 in
  `galexieDesiredCount`, 25–62 min). Measured: 0685 `notes/R-box-galexie-start-restart.md`; first night: one 16-min stall, fixed (step 3).
- Decided without Karol: the order, the overlap, the restart criterion.

## Context

- **Not a prefix in the production bucket.** `production-stellar-ledger-data`'s
  `ObjectCreated` notification filters on the suffix `.xdr.zst` only
  (`infra/src/lib/stacks/compute-stack.ts`), so a trial file under any prefix
  rings the indexer's queue, and stellar-prices-api reads the object key from
  the message. The trial writes to a scratch bucket with no notification.
- **Galexie needs no ClickHouse.** The ECS task writes an mTLS bundle it never
  uses; the box version has none, and its network stays outside 172.30.0.0/16,
  which ClickHouse's service users trust without a password (task 0240).
- **Credentials must be explicit.** Without them Galexie's S3 client uploads
  anonymously instead of failing (0685, `R-galexie-storage-restart-resume.md`).
- Measured on ECS (0685, `R-capacity-ch-prod-01.md`): memory p50 9.2 GB, 60-day
  max 11.2 GB; CPU mean 0.23 vCPU, ~1.3 vCPU for hours after a restart; working
  disk 28–33 GB; writes +~7% of the host's.

## Implementation Plan

### Step 1: The Compose project (running)

`docker-compose.galexie.yml`: own project and network 172.31.201.0/28, ECS's
image by digest, `unless-stopped`, 120 s stop grace, 16 GiB cap, CPU weight 256.

### Step 2: The scratch bucket and S3 access (CDK, `infra/`)

Deployed 2026-12-10: `galexie-box-stack.ts` (production only), its test.

- Scratch bucket `production-galexie-box-ledgers`: no notification, 14-day expiry.
- Trust anchor on `infra-hetzner/ca/ca.crt`, the CA stellar-x402 anchors its
  CloudWatch agent on too. It signs every service's client certificate, so the
  role trusts only CN `galexie-box-production`, through this anchor.
- The role may Put/Get/List that bucket and, for the overlap, the production
  one; only from the box's IP (SSM `/soroban/production/ch-ip`). 12 h sessions.
- Outputs (ARNs) are in the gitignored `inventory.ini` as `galexie_box_*`.

### Step 3: Credentials on the host (Ansible)

Role `galexie` (`--tags galexie`), deployed 2026-12-10. The key is made on
the box and never leaves it; the role fetches its CSR to `infra-hetzner/ca/out/`
and waits for the signed cert (CA runbook in 0666, "Sign a CSR"; serial
`2E94…C89A`, until 2027-12-10). Galexie's `aws-config` runs the helper as
`credential_process`, `Expiration` reported 5 min early; the first deploy's file from a
host unit was read once and expired (0685 `notes/R-box-galexie-credentials-expiry.md`).
Probe from the box: list 200, delete 403, production bucket 403.

### Step 4: Deploy wiring (Ansible, `roles/app`)

In the same role: `docker-compose.galexie.yml` (root-owned) and `galexie.env` in
`/srv/app`; `docker compose up` only with `galexie_box_running=true`.

### Step 5: Lower ClickHouse's memory ceiling (no restart)

`mem_limit: 108g` + Galexie 16 + x402 3.6 today, plus ~2.5–3 GiB more with x402's
mainnet (ADR 0016), exceeds 125.7 GiB with no swap. But ClickHouse's own ceiling,
`max_server_memory_usage` (100 GiB in `config.d/memory.xml`), binds first, and
it is used far below that (measured 2026-12-09: resident 2.0 GiB now, p99 5.6,
max 9.4 over 29 days; one query at most 2.6 GiB in 7 days). For the trial, lower
that ceiling to ~85 GiB with a config reload, no container recreate. `mem_limit`
follows in the cutover's restart window.

Deployed 2026-12-10 with `--tags ch_config`: `system.server_settings` shows
85 GiB, ClickHouse uptime unbroken. Checked first (2026-12-09): the setting is
`changeable_without_restart`, `memory.xml` keeps its inode under the `--inplace`
sync, and a local 6 → 4 GiB edit was enforced within ~2 s.

### Step 6: The trial

Replaced by an overlap: the box writes `production-stellar-ledger-data` with ECS
(`galexie_box_bucket` in the role; IAM `writesLedgerBucket`). Fail if the box's
uploads lag, ClickHouse inserts or the facilitator slow down. A restart takes
~21 min (criterion "<10 min" not met; proposed: shorter than ECS, no gap).

## Acceptance Criteria

- [ ] Karol agreed to the order (decided at the 2026-12-10 daily without him)
- [x] Overlap on the production bucket; `.config.json` equal, no overwrite (412)
- [x] Galexie on the box has no route to ClickHouse (8123/9000/9363 time out)
- [x] ClickHouse's memory limit lowered so all limits fit with x402's mainnet
- [ ] The box alone held a night and a weekend; restart time in 0685 `notes/`
- [ ] Scratch bucket, role and box service removed or kept on purpose, stated here
- [ ] **Docs updated** — `docs/architecture/**` and ADR 0047/0062 change with the
      cutover task, not with the trial; N/A here
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`
