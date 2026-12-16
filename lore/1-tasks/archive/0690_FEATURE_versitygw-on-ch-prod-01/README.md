---
id: '0690'
title: 'FEATURE: versitygw on ch-prod-01 as the S3-compatible store for raw ledger files (stage 2)'
type: FEATURE
status: completed
assignee: stkrolikiewicz
related_adr: ['0006', '0062']
related_tasks: ['0685', '0687', '0691']
tags: [priority-high, effort-medium, infra-hetzner, galexie, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 1.'
  - date: '2026-12-16'
    status: active
    who: stkrolikiewicz
    note: 'Started: versitygw v1.11.0 (the version tested 2026-12-04), Ansible role first.'
  - date: '2026-12-16'
    status: completed
    who: stkrolikiewicz
    note: >
      Role versitygw live on ch-prod-01 since 11:11 UTC, bucket
      stellar-ledger-data empty until 0691. Tests pass (notes/R-box-tests.md):
      restart, recreate, kill -9, If-None-Match 412, 17,280 files in 31 s and
      the cleanup on them. The cleanup keeps the highest ledger by key.
---

# FEATURE: versitygw on ch-prod-01

## Summary

Stage 2 moves the raw ledger files from S3 to the box. Galexie needs an
S3-compatible store that supports `If-None-Match: *` on PUT; versitygw passed
that test (0685 `notes/R-disk-retention-local-store.md`). This task runs it on
ch-prod-01 and proves it survives restarts; nothing writes to it yet.

## Outcome

- versitygw v1.11.0 runs on ch-prod-01 from the role `versitygw`
  (`site.yml --tags versitygw`), deployed 2026-12-16 11:11 UTC: network
  `versitygw` 172.31.201.16/28, port 7070 on `127.0.0.1`, files under
  `/var/lib/versitygw`, root keys in `/etc/versitygw/root.env`. Bucket
  `stellar-ledger-data`, empty until 0691 points Galexie at it.
- Measured in `notes/R-box-tests.md`.
- In force: 14 days of files on the box (0685 decision 2); the highest ledger
  is never deleted (Galexie resumes from it).

## Context

Galexie resumes at the newest file + 1 and exits on the first upload error
(`notes/R-galexie-storage-restart-resume.md`), so the store must never show a
half-written file and must keep the newest one. versitygw's `posix` backend
writes through a temp file, so a file appears whole. ~3.1 GB a day; 14 days
≈ 43 GB, the 80% disk alert in ~11 months.

## Implementation Plan

1. Ansible role under `infra-hetzner/ansible/roles/` (pattern: `galexie`):
   image by digest, own Docker network outside 172.30.0.0/16, data volume,
   access keys from the box's secrets, memory limit inside the box's budget
   (0687: ClickHouse at 92 GiB).
2. Tests on the box, results in a note here:
   - restart of the container and of Docker;
   - `kill -9` during a PUT: no torn object visible afterwards;
   - PUT with `If-None-Match: *` after a restart: 412 on an existing key;
   - one day at Galexie's rate (~12 files a minute).
3. Cleanup: files older than 14 days removed, never the newest; a timer or
   a cron in the role.

## Acceptance Criteria

- [x] versitygw runs on ch-prod-01 from the role, on its own network and volume
- [x] The four tests pass; results recorded in `notes/R-box-tests.md`. Two
      changed: the Docker daemon restart is not run (`live-restore` keeps
      containers running; the note says why), and a day at Galexie's rate
      became a day of files in one burst.
- [x] Cleanup keeps 14 days and never deletes the highest ledger
- [x] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (the store on the box); `infra-hetzner/README.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.

## Design Decisions

### From Plan

1. **Own Compose project and network**, as Galexie's: the role never touches
   ClickHouse; 172.31.201.16/28 is outside ClickHouse's trusted range.
2. **Cleanup by cron** (`/etc/cron.d/versitygw-cleanup`, 05:10 UTC), a `find`
   on the host: the posix backend's objects are plain files.

### Emerged

3. **The highest ledger is chosen by key, not by mtime.** Galexie resumes from
   the highest key; a file written late (a restore) would have the newest
   mtime. The keys sort highest-first, so it is the first path in `sort`.
4. **No Docker daemon restart test**: `live-restore` keeps containers running
   across it, so it would not restart versitygw; `kill -9` covers a crash.
5. **A day of files in one burst** instead of a day at Galexie's rate, a
   shorter test (decided 2026-12-16); it also exercised the cleanup on 17,280
   real files.
6. **Bucket made through the API** with curl's `--aws-sigv4`, keys on stdin:
   no aws CLI on the box, and versitygw records the bucket's owner.

## Issues Encountered

- **The first `--check` failed** at the compose step: `synchronize` copies
  nothing in check mode. The compose task now runs in check mode only when
  the file is already on the box.
- **Memory at the 1 GiB limit** during the burst: page cache of the written
  files, charged to the container and reclaimed (oom 0); its own memory ~23 MiB.
