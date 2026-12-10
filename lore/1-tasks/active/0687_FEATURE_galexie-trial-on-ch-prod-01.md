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
---

# Run mainnet Galexie on ch-prod-01 for the 7-day trial

## Summary

0685 plans moving Galexie (~55% of the shared AWS bill) from ECS Fargate to
ch-prod-01, and asks for a 7-day trial first: one mainnet Galexie on the box,
writing next to the ECS one, with fail criteria. This task builds what the trial
needs and runs it. The cutover, and stage 2, are later tasks.

## Stan teraz

- Done: the Compose project (step 1) and the CDK stack
  `Explorer-production-GalexieBox` (step 2); neither deployed.
- Decided at the 2026-12-10 daily without Karol; his review pending. Next: steps 3–5, trial start
  2026-12-11, so its 7 days end before the holidays.
- Nothing deployed or changed in production.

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

### Step 1: The Compose project (done, not deployed)

`docker-compose.galexie.yml`: its own project and network (172.31.201.0/28,
next to x402's 172.31.200.0/24), the image ECS runs pinned by digest from Docker
Hub, `restart: unless-stopped`, 120 s stop grace, volumes for `/data` and `/tmp`,
16 GiB memory cap, CPU weight 256, json-file log rotation, the same `config.toml`
as ECS without the mTLS bundle.

### Step 2: The scratch bucket and S3 access (CDK, `infra/`)

Done, not deployed: `infra/src/lib/stacks/galexie-box-stack.ts`, created when
`galexieBox` is set (production only), test `galexie-box.test.ts`.

- Bucket `production-galexie-box-ledgers`: no notification, files expire after
  14 days, deleted with the stack.
- Trust anchor on `infra-hetzner/ca/ca.crt`, the CA stellar-x402 anchors its
  CloudWatch agent on too. It signs every service's client certificate, so the
  role trusts only CN `galexie-box-production`, through this anchor.
- The role may `PutObject`, `GetObject` and `ListBucket` on that bucket only,
  and only from the box's IP (SSM `/soroban/production/ch-ip`). 12 h sessions.
- To deploy: `cdk deploy Explorer-production-GalexieBox`; its outputs are the
  helper's arguments in step 3.

### Step 3: Credentials on the host (Ansible)

A systemd unit and timer that run `aws_signing_helper update` into a file only
the container reads, as x402 does for its CloudWatch agent
(`deploy/systemd/x402-cloudwatch-credentials.service`; the helper is already on
the box).

### Step 4: Deploy wiring (Ansible, `roles/app`)

Sync `docker-compose.galexie.yml`, render its `.env`, `docker compose up` under
its own tag, so neither stack's deploy recreates the other.

### Step 5: Lower ClickHouse's memory ceiling (no restart)

`mem_limit: 108g` + Galexie 16 + x402 3.6 today, plus ~2.5–3 GiB more with x402's
mainnet (ADR 0016), exceeds 125.7 GiB with no swap. But ClickHouse's own ceiling,
`max_server_memory_usage` (100 GiB in `config.d/memory.xml`), binds first, and
it is used far below that (measured 2026-12-09: resident 2.0 GiB now, p99 5.6,
max 9.4 over 29 days; one query at most 2.6 GiB in 7 days). For the trial, lower
that ceiling to ~85 GiB with a config reload, no container recreate. `mem_limit`
follows in the cutover's restart window.

Verified 2026-12-09:

- Production reports `max_server_memory_usage` as `changeable_without_restart =
Yes` (`system.server_settings`, 26.3.10). The ratio next to it is `No`, and
  stays 1.
- `memory.xml` is bind-mounted as a single file, and the deploy's rsync writes it
  `--inplace`: host and container show the same inode, so an edit reaches the
  container.
- Locally on 26.3.12, same file and mount: 6 GiB → 4 GiB edited in place was
  picked up by `ConfigReloader` within ~2 s, and a query needing ~5 GiB then
  failed with `MEMORY_LIMIT_EXCEEDED`, maximum 4.00 GiB.

So: change the value in `crates/db-clickhouse/config.d/memory.xml`, deploy the
config sync (`roles/app`), check `system.server_settings`. The `config.d` sync
task's comment ("a restart is enough") holds for most settings, not this one.

### Step 6: The trial

Start, then 7 days. Fail if uploads lag the ECS task, ClickHouse inserts or the
x402 facilitator slow down, or a restart takes 10 minutes or more (0685). Result
in 0685 `notes/`.

## Acceptance Criteria

- [ ] Karol agreed to the order (decided at the 2026-12-10 daily without him)
- [ ] The trial wrote to a scratch bucket only; the production bucket untouched
- [ ] Galexie on the box has no route to ClickHouse's trusted range
- [ ] ClickHouse's memory limit lowered so all limits fit with x402's mainnet
- [ ] The 7-day trial ran; result and the restart time in 0685 `notes/`
- [ ] Scratch bucket, role and box service removed or kept on purpose, stated here
- [ ] **Docs updated** — `docs/architecture/**` and ADR 0047/0062 change with the
      cutover task, not with the trial; N/A here
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`
