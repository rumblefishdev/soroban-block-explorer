---
id: '0006'
title: 'No S3 lifecycle rules on ledger data bucket'
status: accepted
deciders: [fmazur]
related_tasks: ['0032', '0685', '0689', '0691', '0696']
related_adrs: []
tags: [infrastructure, storage, s3]
links: []
history:
  - date: 2026-03-31
    status: accepted
    who: fmazur
    note: 'Decision made during task 0032 implementation'
  - date: 2026-12-18
    status: accepted
    who: stkrolikiewicz
    note: >
      Amended: files expire after 30 days (decided 2026-12-15 in 0685, built
      in 0689). See § Amendment 2026-12-18.
---

# ADR 0006: No S3 lifecycle rules on ledger data bucket

## Context

The `stellar-ledger-data` S3 bucket stores LedgerCloseMeta XDR files from Galexie (live ingestion) and backfill. After Lambda Processor parses these files, the extracted data lives in RDS PostgreSQL.

The original task spec proposed automatic deletion after 7 days (staging) / 30 days (production) to reduce storage costs.

## Decision

No lifecycle rules on the ledger data bucket. Files are retained indefinitely on both staging and production. _Amended
2026-12-18: files expire after 30 days, see below._

## Rationale

- The project is in early development — we don't yet know what replay or debugging scenarios will arise
- S3 storage costs for XDR files are low relative to other infrastructure costs (RDS, NAT Gateway)
- Premature deletion removes the ability to reprocess ledgers if the Lambda Processor logic changes
- Lifecycle rules can be added later with a single config change when storage costs become a concern

## Consequences

- S3 storage costs will grow over time proportionally to ingested ledger count
- Full reprocessing from raw XDR files remains possible at any point
- Monitor S3 costs in CloudWatch; revisit this decision if costs exceed ~$20/mo

## Amendment 2026-12-18 — files expire after 30 days

The bucket gets one lifecycle rule: every object expires after 30 days.
Decided 2026-12-15 in
[0685](../1-tasks/backlog/0685_RESEARCH_mainnet-ingestion-off-aws/README.md)
(decision 2), built in 0689.

**Why the reasons above no longer hold**

- Reprocessing does not need our files. `backfill-runner` reads only the
  public lake, and the lake gives the same rows: equal over 80,000 ledgers
  (0685, `notes/R-raw-files-readers-retention.md`).
- The cost threshold of this ADR (~$20 a month) is being reached: S3 cost
  $16.3 in October 2026 and $18.3 in November.
- No reader needs old files. The explorer's indexer and stellar-prices-api's
  processor read forward from their cursors, and the processor takes a file
  missing here from the lake (its 0366, in production since 2026-12-17).

**Why 30 days**

ClickHouse backups are weekly and four are kept, so the oldest is at most 28
days old when the next one replaces it. 30 days of files still cover the
ledgers since that backup, with ~2 days to spare. A later restore, or one from
an older archive after a missed backup, reads the lake (`docs/backups.md`,
"After a restore").

**Consequences**

- An expired file cannot be restored: versioning is off. The rule's first run
  deletes every file already older than 30 days.
- A ledger older than 30 days can be reprocessed only from the lake, which SDF
  runs. If the lake went away, the last resort is Galexie exporting it again
  from the history archives.
- `.config.json`, Galexie's manifest, expires too. Galexie reads it only at
  start, and writes it again from its own config when it is missing.
- 30 days after Galexie leaves the bucket (0691) it is empty, and 0696 can
  delete it. A Galexie started on an empty bucket begins at its `START`, not
  at the tip: a rollback to S3 after that copies the newest file back first.
