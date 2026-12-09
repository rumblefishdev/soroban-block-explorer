---
id: '0686'
title: 'OPS: back up the prices database together with ours'
type: OPS
status: active
assignee: stkrolikiewicz
related_adr: []
related_tasks: ['0236']
tags: ['infra-hetzner', 'backup', 'cross-team', 'priority-high', 'effort-small']
links:
  - https://github.com/rumblefishdev/stellar-prices-api/blob/develop/lore/1-tasks/active/0359_CHORE_prices-database-has-no-backup.md
history:
  - date: '2026-12-08'
    status: active
    who: stkrolikiewicz
    note: 'Created for step 3 of prices task 0359, which holds the measurements and the scope decision.'
---

# Back up the prices database together with ours

## Summary

The weekly job on ch-prod-01 saves only `default`. Make it save `prices` too
(about 115 GB; the Storage Box has 3.1 TB free), without putting our own backup at
risk. Why and how much: prices task 0359.

## Stan teraz

- Done: the script and the docs, tested locally on ClickHouse 26.3.10 with the
  production `prices` schema (backup, restore, failure cases).
- Next: review, deploy (`--tags backup`), check Sunday's run.

## Design Decisions

### From Plan

1. **All of `prices` except the leftover copies** (names matching `bak|0139`,
   152.7 GB), so a new table is saved by default.
2. **Separate `prices-<stamp>` archives.** Prune keeps one archive a week per
   prefix; a shared `ch-` would delete ours.

### Emerged

3. **`prices` runs last, in the same script.** Nothing after it can fail, so no
   isolation code is needed. The price: a failure in `default` skips `prices`.
4. **`_views.sql` for both databases.** Our own archives lacked the three
   refreshable views, so a restore would have lost them.
5. **`.tmp.*` tables are skipped in both.** A refreshable view creates one for
   the seconds of each refresh; listed and then gone, it would fail the run.
6. **Fixed the restore procedure**: `borg extract --target` does not exist, the
   parts are not readable by `deploy`, a table over 50 GB was not dropped. It now
   drops only what the archive holds, or restoring `prices` in place would delete
   the copies we skip.
7. **A server without `prices` is a warning, not a failure**, so that the playbook's
   first-run backup passes on a new box.

## Acceptance Criteria

- [ ] A scheduled run leaves one new `ch-*` and one new `prices-*` archive
- [ ] The run's total time is recorded here
- [x] **Docs updated**: `docs/backups.md`, `infra-hetzner/README.md`,
      `docs/architecture/technical-design-general-overview.md`
- [x] **API types regenerated**: N/A, no API change
