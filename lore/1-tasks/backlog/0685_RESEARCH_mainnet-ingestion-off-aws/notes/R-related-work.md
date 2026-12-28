---
title: 'Related work in three projects, alternatives not chosen, constraints'
type: research
status: mature
spawns: []
tags: [galexie, inventory]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: karolkow
    note: 'Related work and constraints not covered by the other notes'
---

# Related work, alternatives not chosen, constraints

## This repo: tasks that touch the move

- Galexie on ECS (decide which still matter after the move): 0650, 0653, 0560,
  0667, 0673, 0674 (see README).
- Ingestion chain: 0454 (one unpersistable ledger halts ingestion silently), 0649
  (protocol 30 XDR), 0625 (backfill the open partition), 0614 (one ingest entry
  for live and backfill), 0488 (backfill must not starve production; it filled the
  same disk ClickHouse uses), 0432 (build vs adopt ingest).
- Deploy and certificates: 0103 (production deploy workflow), 0253 (mTLS
  rotation, which includes a Galexie certificate).
- The box: 0447, 0579, 0602, 0513, 0583 (refresh views take half the CPU), 0235
  and 0668 (Hetzner firewall automation), 0237 (reboot-required alert, gated on a
  planned-reboot procedure; no slot agreed between the box's three users).
- 0659 (domain move) mentions Galexie.
- Decided earlier: 0001 (Galexie sizing), 0034 (ECS), 0108 (health check), 0227
  and 0236 (Ansible, Storage Box), 0239 (mTLS cutover), 0278 (bucket encryption),
  0286 and 0342 (Galexie disk), 0306 (SNS fan-out for prices), 0367, 0548, 0605
  (protocol 27–29), 0610 and 0646 (protocol watches), 0665.
- ADRs: 0006 (no lifecycle), 0047 point 3 (Galexie stays on ECS), 0052 (testnet
  reads the lake), 0062 (host alarms through x402's probe), 0010, 0029, 0054.

## Dead config that leaves with ECS

Galexie still gets an mTLS bundle and a ClickHouse user, though it writes only to
S3 and never queries ClickHouse (`infra/src/lib/stacks/ingestion-stack.ts`
"mTLS client cert bundle for Galexie"; `crates/db-clickhouse/users.d/services.xml`
user `galexie`, task 0591). The move can drop both.

## stellar-prices-api

- Reads the same bucket: SNS → SQS → Lambda, bucket name and ARN from SSM
  `/platform/{env}/*`, same AWS account.
- Its key layout is fixed in code (1 ledger per file, 64,000 per partition); a
  missing key reads as a gap. Any new store must keep the layout.
- Its ADR 0007 relies on indefinite retention (see the retention note). Its open
  tasks on the shared ClickHouse load, alarms and metrics live in its own repo.

## stellar-x402

- Does not read the files. Its facilitator runs on the same box (its ADR 0011),
  memory limit 2.6 GiB, 3.6 GiB with mainnet. It already uses IAM Roles Anywhere
  there.
- The build waits for its milestones.

## soroban-infrastructure

The monitoring VM (Prometheus, Alertmanager) has no Galexie checks yet; a
candidate home for them once ECS metrics are gone.

## Alternatives not chosen

- Galexie on a separate Hetzner server: more work for no gain over ch-prod-01.
- Public lake only, no own Galexie: rejected for mainnet ingestion (no lake
  fallback). Lake measured over 5.5 days (n = 85,307): median +1 s, p99 +2 s
  behind our files, stalls of 129 s and 275 s; our bucket had no gap over 8 s.
- Fargate Spot: a fallback only if the box cannot host Galexie.
- AWS Savings Plan: only makes sense if Galexie stays on AWS.

## Constraints and measurements

- Indexing latency today, ledger close to row in ClickHouse: p50 2.9 s, p99 4.2 s.
  Stage 2 has little latency to win.
- Captive core only connects outward: the box's firewall stays 22/80/443.
- The lake's last week is reported to be rewritten on Sundays (not verified):
  compare files by ledger header hash, never by bytes.
- The testnet reset once planned for 2026-12-16 was called off (stellar-docs#3197).
- Container Insights is off since 2026-12-03 (0673): no more Galexie disk or CPU
  series from ECS; the last ones are summarised in the capacity note.

## Not measured

Testnet core RAM and CPU (its files are ~8.5× smaller); fsync latency; the cost
of the ~24 GiB of page cache Galexie would take from ClickHouse; whether
ClickHouse and Galexie CPU peaks coincide.
