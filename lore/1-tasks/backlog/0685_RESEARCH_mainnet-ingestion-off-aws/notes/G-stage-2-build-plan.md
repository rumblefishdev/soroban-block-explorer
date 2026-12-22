---
title: 'Stage 2 build plan: tasks, PR split, cutover, rollback'
type: generation
status: developing
spawns: ['0689', '0690', '0691', '0692', '0693', '0694', '0695', '0696']
tags: [galexie, ingestion, stage-2, plan]
links: []
history:
  - date: '2026-12-15'
    status: developing
    who: stkrolikiewicz
    note: 'Written after decisions 1 and 2; facts checked in the code the same day.'
  - date: '2026-12-16'
    status: developing
    who: stkrolikiewicz
    note: "Order changed to readers first, Galexie last, no mirror (Karol's review of #799)."
---

# Stage 2 build plan

Mainnet only; testnet stays a Lambda reading the lake (decision 4, as recommended).
Sizes: S ≤ 1 day, M 2–3 days, L ~a week.

## What the code already allows (checked 2026-12-15)

- **The explorer indexer is cursor-driven.** Each run reads
  `max(sequence)` from ClickHouse and persists the contiguous files from
  `max + 1` until a gap or its time budget (`crates/indexer/src/handler/mod.rs`);
  the doorbell's body is ignored. On the box it only needs a loop around the same
  `reconcile`, an S3 endpoint override and a ClickHouse client without the
  Lambda's mTLS bundle. One runner at a time: two would race the cursor (why
  the Lambda has reserved concurrency 1).
- **Galexie writes to any S3-compatible endpoint**: `endpoint_url`, path-style
  forced, `If-None-Match: *` in `append` mode (`R-galexie-storage-restart-resume.md`).
  It resumes at the newest file + 1, so a new store must be seeded with the
  newest files first.
- **The indexer reads real S3 with the Lambda's own code** (HEAD, then GET),
  so on the box it can read the bucket before the box store. A missing key
  must answer 404, not 403: its role needs `s3:ListBucket` besides
  `s3:GetObject`.
- **Nothing else reads our bucket.** The API reads the public lake
  (`crates/api/src/runtime_enrichment/stellar_archive`); the enrichment worker
  reads no files, only its SQS queue, which the indexer fills.
- **The one ingestion alarm is a metric the indexer publishes**:
  `IngestionLagSeconds`, BREACHING on missing data (`ingestion-alarms.ts`,
  ADR 0054). Published from the box, it keeps working unchanged.
- **AWS credentials on the box exist**: Roles Anywhere on our CA, as Galexie's
  (`galexie-box-stack.ts`, `credential_process`).

## Tasks and PRs

| #   | Task                                                                                                                                                                                                                            | Repo   | Size | Needs               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---- | ------------------- |
| 0   | 30-day lifecycle on `production-stellar-ledger-data`; ADR 0006 amended (decision 2)                                                                                                                                             | sbe    | S    | #458                |
| 1   | versitygw on the box: Ansible role, own network, data volume, keys; tests of restart, `kill -9` mid-write, a day at Galexie's rate; 14-day cleanup that never deletes the newest file                                           | sbe    | M    | —                   |
| 2   | Galexie to the box store, after its readers, with no mirror (a mirror box store → S3 for the first order is parked in #799)                                                                                                     | sbe    | S    | 1, 6, 5             |
| 3   | Box role for the services: CloudWatch `PutMetricData`, SQS `SendMessage` to the enrichment queue, S3 `GetObject` and `ListBucket` on the ledger bucket (CDK, Roles Anywhere)                                                    | sbe    | S    | —                   |
| 4   | Indexer as a service: PR a) move `reconcile` out of the Lambda handler, no behaviour change; PR b) a `serve` binary (loop, endpoint override, direct ClickHouse, lag metric); PR c) x86_64 image (box is x86_64, Lambdas arm64) | sbe    | L    | —                   |
| 5   | stellar-prices-api: its 0367 (trigger without bucket events, missing bucket = miss), then its processor as a service on the same pattern, never reading S3 from the box                                                         | prices | M–L  | Oskar               |
| 6   | Ansible role `ingestion`: indexer and processor containers by digest, memory limits in the box's budget, restart policy                                                                                                         | sbe    | M    | 3, 4 (processor: 5) |
| 7   | Enrichment: keep the Lambda (the box indexer publishes to SQS via 3) or move it; decided in its task                                                                                                                            | sbe    | S–M  | 4                   |
| 8   | Retire AWS ingestion: production indexer Lambda, ingest SNS/SQS; bucket deleted after its lifecycle empties it; docs and ADRs 0006, 0047, 0062                                                                                  | sbe    | M    | all                 |

Each PR follows the repo's split by risk (move, then logic); 4a is a pure move.

Filed 2026-12-16 in sbe's backlog: 0 → 0689, 1 → 0690, 2 → 0691 (cutover
step 3), 3 → 0692, 4 → 0693, 6 → 0694 (with cutover step 1), 7 → 0695,
8 → 0696. Task 5 is stellar-prices-api's: its 0367, then its processor as a
service (cutover step 2 or 3).

## Cutover, readers first

Changed 2026-12-16 (Karol's review of #799). Galexie first needed a mirror
box store → S3 under both live readers until each moved, weeks to months
with prices' timing open, and saved nothing meanwhile. Galexie keeps writing
S3 until no reader needs the bucket's events.

Each step runs for a few days before the next; each has its rollback.

1. **Explorer indexer to the box, reading S3** (after 3, 4, 6): disable the
   Lambda's event source mapping, then start the service; it continues from
   `max(sequence)`. Never both at once. ~92 GB a month of egress, at most
   ~8 USD; it drops the Lambda and SQS (2.5 USD) and its share of the
   indexers' ~8 USD Lambda egress to ClickHouse (estimate,
   `R-cost-shares.md`). _Rollback:_ stop the service,
   re-enable the mapping; the Lambda resumes from the same cursor, reading
   what Galexie still writes to S3.
2. **prices off the bucket's events** (5): its 0367 trigger, staying in AWS;
   or its processor moves to the box in step 3's window, reading the box
   store. Never on the box reading S3: it re-reads each file 6–7×, ~50–58 USD
   a month. Staying in AWS, after step 3 it reads every new file from the
   public lake (its 0366 fallback); the lake's delay is measured once
   (`R-stage-2-retention-restore.md`).
3. **Galexie to the box store** (task 2; after steps 1 and 2): stop Galexie;
   seed the store with S3's newest file; start Galexie on the box store;
   re-point the box readers. Writer and readers move together, each a config
   flip. _Rollback:_ the explorer indexer back to S3; prices' processor, if it
   moved, back to its AWS path, never on the box reading S3; Galexie back to
   S3 (`--tags galexie` alone) after the files since the switch are copied
   there, or Galexie exports them again.
4. **Enrichment** (7), if it moves.
5. **Retire** (8): as soon as nothing needs them (no week of waiting, decided
   2026-12-21), remove the Lambdas, SNS and SQS in CDK; the 30-day lifecycle
   empties the bucket, then it is deleted.
   From here a rollback means copying the box store back to a bucket.

## Open for the team

- stellar-prices-api's part (5) and its timing: Oskar (0685's criterion).
- Enrichment: keep the Lambda or move (7).
- Images: GHCR or ECR, and which repo's CI builds x86_64.
- Alarms: CloudWatch via the box role (no change to ADR 0054) or Prometheus.
