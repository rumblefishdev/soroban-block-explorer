---
id: '0702'
title: 'FEATURE: an alarm when the weekly ClickHouse backup fails or does not run'
type: FEATURE
status: backlog
related_adr: []
related_tasks: ['0236', '0686', '0699']
tags: [priority-medium, effort-small, layer-infra, backup, observability]
links: []
history:
  - date: '2026-12-28'
    status: backlog
    who: karolkow
    note: 'Raised from a review of the alarms of 2026-12-24 to 2026-12-28.'
---

# FEATURE: an alarm when the weekly ClickHouse backup fails or does not run

## Summary

The weekly backup of `default` and `prices` writes its result only to
`/var/log/ch-backup.log` on ch-prod-01. When it fails or stops running, nobody
is told. We would learn of it on the day we need the backup.

## Current state

- Next: pick how the result leaves the server, then the alarm.
- In force: nothing is known to be broken. The run of 2026-12-27 reached the
  end of the upload for both databases (derived from the `UNFREEZE` queries in
  `system.query_log`, which the script sends only after a successful
  `borg create`).

## Context

Cron runs `/usr/local/bin/ch-backup` once a week and appends its output to the
log (`infra-hetzner/ansible/roles/backup/tasks/main.yml`). The script exits
with an error when a step fails (`ch-backup.sh.j2`, `fatal`), but nothing reads
that exit code.

## Implementation Plan

1. Record the time of the last complete backup of each database, only after its
   archive is stored. Task 0699 needs the same way out of the server for the
   certificates' end dates: choose one for both.
2. Alarm when that time is older than one week plus a margin. The age catches a
   failed run and a run that never started.
3. Say in the alarm's description where the log is and how to run the backup by
   hand.

## Acceptance Criteria

- [ ] The age of the last complete backup is a metric, for `default` and for
      `prices`
- [ ] An alarm fires when either is too old, tested with a lowered threshold
- [ ] A failed run does not move the time forward
- [ ] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (monitoring) and the backup's runbook
