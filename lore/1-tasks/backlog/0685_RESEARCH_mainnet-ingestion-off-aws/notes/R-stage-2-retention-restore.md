---
title: 'Stage 2: file retention on the box, and where a restore reads from'
type: research
status: mature
spawns: []
tags: [galexie, hetzner, retention, restore, lake]
links: []
history:
  - date: '2026-12-15'
    status: mature
    who: stkrolikiewicz
    note: 'After stellar-prices-api 0365 (lake rows equal) and 0366 (lake fallback)'
---

# Stage 2: retention on the box, and where a restore reads from

**Answer:** on the box, keep files only as a buffer for a stalled reader: a
few days. _Decided 2026-12-15: 14 days, so a restore from the newest backup
reads locally (README, decision 2)._ A restore older than that, and the loss of the box, read the public
lake. The explorer reads it through `backfill-runner`, stellar-prices-api
through its ledger processor's fallback (its 0366). So after losing the box,
Galexie can restart at the tip.

## Stage 2 in short

Galexie on ch-prod-01 writes to an S3-compatible store on the box
(`R-disk-retention-local-store.md`). The explorer indexer and the prices
ledger processor run on the box and read that store. The box's disk cannot
grow (Server Auction).

## What each failure needs

| Failure                                    | Files needed                                                     | Without a lake path                                                                                                     | With it                                                  |
| ------------------------------------------ | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| A database restored, box alive             | from the restored cursor: ≤ 7 days (newest backup), ~35 (oldest) | the store keeps that many days                                                                                          | the store keeps a buffer; older files come from the lake |
| Box lost (databases, files, Galexie state) | everything from the cursors in the Storage Box backup            | Galexie first exports the missing days (`START` = min cursor + 1); readers reach the tip only after that (not measured) | Galexie starts at the tip; the gap comes from the lake   |

## Cost of keeping files on the box

~3.1 GB a day, so 35 days ≈ 110 GB. With 30 days of files, the 80% disk alert
comes in 9.5–11 months instead of 12–15 (`R-disk-retention-local-store.md`).

## Buffer length

Readers on the box read a new file within seconds, so the buffer only has to
cover a stalled reader. The longest stalls seen were 16 h of stopped export
and ~9.5 h of stopped ingestion (2026-08-14, `R-raw-files-readers-retention.md`).
A few days covers both with margin.

## The lake path per reader

- **Explorer:** `backfill-runner` (public lake only), run by hand on the box,
  then the steps of `docs/backfills.md` § After any backfill.
  - Its rows from the lake equal ours over 80,000 ledgers; no table stores
    the order of ledger-entry changes, the one way the files differ besides a
    diagnostic timing (`R-raw-files-readers-retention.md`).
- **stellar-prices-api:** automatic, in the processor.
  - Its 0366 `FallbackFetcher` reads its primary source first (in stage 2,
    the store on the box) and the lake second.
  - Its 0365 compared rows over 80,000 ledgers: equal.
  - It still needs the bucket itself: its runs are woken by the bucket's S3
    events, and a missing bucket fails a run before the lake is asked. Its 0367
    changes both; the bucket goes only after it ships.

## Not known

The lake belongs to SDF (AWS Open Data). How long it keeps files, and how late
it writes them, are not measured; one sample showed 2 s after ours. If the
lake went away, the last resort is Galexie exporting from history archives.
