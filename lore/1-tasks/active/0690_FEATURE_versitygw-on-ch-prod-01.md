---
id: '0690'
title: 'FEATURE: versitygw on ch-prod-01 as the S3-compatible store for raw ledger files (stage 2)'
type: FEATURE
status: active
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
---

# FEATURE: versitygw on ch-prod-01

## Summary

Stage 2 moves the raw ledger files from S3 to the box. Galexie needs an
S3-compatible store that supports `If-None-Match: *` on PUT; versitygw passed
that test (0685 `notes/R-disk-retention-local-store.md`). This task runs it on
ch-prod-01 and proves it survives restarts; nothing writes to it yet.

## Current state

- Done: versitygw v1.11.0 chosen and tested locally (2026-12-04).
- Next: Ansible role (in progress).
- In force: 14 days of files on the box (0685 decision 2); the newest file is
  never deleted (Galexie resumes from it).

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

- [ ] versitygw runs on ch-prod-01 from the role, on its own network and volume
- [ ] The four tests pass; results recorded in `notes/`
- [ ] Cleanup keeps 14 days and never deletes the newest file
- [ ] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (the store on the box); `infra-hetzner/README.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
