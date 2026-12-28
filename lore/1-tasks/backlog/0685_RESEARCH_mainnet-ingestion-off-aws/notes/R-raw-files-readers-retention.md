---
title: 'Raw ledger files: who reads them, is the lake an equal copy, how long to keep them'
type: research
status: mature
spawns: []
tags: [galexie, s3, retention]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: karolkow
    note: 'Collected 2026-12-03 (read-only)'
---

# Raw ledger files: readers, lake equality, retention

Read at explorer `origin/develop` 11ae2e090, stellar-prices-api `master`
d817982, galexie-v30.0.1.

## The bucket today

- `production-stellar-ledger-data`: no lifecycle rule, versioning off. On purpose:
  ADR 0006 (2026-03-31) keeps files "indefinitely" and says to revisit it once
  storage cost becomes a concern.
- Oldest file: ledger 62,528,000. 615 GB on 2026-12-02; one object per ledger
  (at most ~17.3 k a day), ~3.1 GB a day.
- ADR 0006's own revisit trigger (total S3 cost above a threshold) is being
  crossed about now; storage grows linearly.

## Readers

| Reader                                                    | Reads                                                                                         | Missing object                         |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------- |
| Explorer indexer Lambda                                   | own bucket, forward from `max(sequence)+1` of `ledgers` (`crates/indexer/src/handler/mod.rs`) | "not on S3 yet": acks and waits        |
| prices ledger processor Lambda                            | own bucket, forward from `prices.ingest_cursor`, re-reads ~1 minute                           | treated as a gap: stops cleanly, waits |
| Galexie (`append`)                                        | lists the newest key only                                                                     | n/a                                    |
| `backfill-runner` (run, gap fill, post-restore re-ingest) | public lake only (`crates/xdr-parser/src/public_archive.rs`)                                  | stops on a missing file                |
| Explorer API, transaction details                         | public lake only                                                                              | per-ledger error                       |
| prices `sdex-backfill`                                    | public lake                                                                                   | sync error                             |

No reader of old own files was found. A reader more than N days behind would wait
silently on a deleted file; only the stall alarm would show it. The longest
stalls seen: 16 h of export, ~9.5 h of stopped ingestion (2026-08-14).

## Restore

ClickHouse backups are weekly, 4 kept (`infra-hetzner/ansible/group_vars/all.yml`),
so a restore can be ~4 weeks old. The documented re-ingest uses `backfill-runner`
from the lake (`docs/backups.md`, "After a restore"). The live indexer would also
refill from its cursor while the files exist, so retention ≥30 days keeps that
working too, with a margin of only ~2 days over a 4-week-old backup.

## Is the lake an equal copy?

- Same key format: 1 ledger per file, 64,000 per partition.
- Bytes differ. 40 ledgers spread evenly over 62,528,000–65,800,000 were compared
  after decoding: 38 are equal except the order of ledger-entry changes and the
  diagnostic `core_metrics invoke_time_nsecs` value; 2 (protocol 30) could not be
  decoded by the local CLI. Only changes of different entries swap places; each
  entry's own changes keep their order (checked on ledger 62,535,000).
- **Explorer rows are equal (2026-12-15).** The explorer's own `parse_ledger`
  and row staging (`prepare_with_sac_overrides`, inputs as `backfill-runner`
  passes them) ran on both files of 80,000 ledgers: stellar-prices-api 0365's
  8 windows of 10,000 between 62,530,000 and 65,989,999, protocol 30 included.
  Every table's rows are equal, compared as sets; no ledger failed to decode.
  - The parse output does differ, in fields no row carries: `transactions`
    (in the ledger inspected, only `result_meta_xdr`, which is not written to
    ClickHouse; the API reads it from the lake) and `account_states` (the order
    of an account's balances, written one row per balance).
  - No table stores the order of ledger-entry changes: `change_index` is
    computed and never written; extractors pair changes by entry key.
  - Not covered: inputs read from ClickHouse (SAC map, prior contract
    verdicts and rows, contract metadata) were empty on both sides, and the
    ledgers outside the 8 windows.

## What changes with a lifecycle

- ADR 0006, `docs/architecture/technical-design-general-overview.md` (the file
  "retained indefinitely" as the backstop), stellar-prices-api ADR 0007 (relies
  on indefinite retention, owned by the prices team), and the SCF milestone 1
  evidence wording about durable files.
- A time-based S3 lifecycle needs no cursor reading. A delete-after-both-read
  cleaner would need ClickHouse access to two cursors for a small gain.
