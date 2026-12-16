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
- **Nothing else reads our bucket.** The API reads the public lake
  (`crates/api/src/runtime_enrichment/stellar_archive`); the enrichment worker
  reads no files, only its SQS queue, which the indexer fills.
- **The one ingestion alarm is a metric the indexer publishes**:
  `IngestionLagSeconds`, BREACHING on missing data (`ingestion-alarms.ts`,
  ADR 0054). Published from the box, it keeps working unchanged.
- **AWS credentials on the box exist**: Roles Anywhere on our CA, as Galexie's
  (`galexie-box-stack.ts`, `credential_process`).

## Tasks and PRs

| #   | Task                                                                                                                                                                                                                            | Repo   | Size | Needs |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---- | ----- |
| 0   | 30-day lifecycle on `production-stellar-ledger-data`; ADR 0006 amended (decision 2)                                                                                                                                             | sbe    | S    | #458  |
| 1   | versitygw on the box: Ansible role, own network, data volume, keys; tests of restart, `kill -9` mid-write, a day at Galexie's rate; 14-day cleanup that never deletes the newest file                                           | sbe    | M    | —     |
| 2   | Mirror box store → S3 (`aws s3 sync` loop on Galexie's role, which already may Put, Get and List): keeps the Lambdas fed and S3 complete for rollback                                                                           | sbe    | S    | 1     |
| 3   | Box role for the services: CloudWatch `PutMetricData`, SQS `SendMessage` to the enrichment queue (CDK, Roles Anywhere)                                                                                                          | sbe    | S    | —     |
| 4   | Indexer as a service: PR a) move `reconcile` out of the Lambda handler, no behaviour change; PR b) a `serve` binary (loop, endpoint override, direct ClickHouse, lag metric); PR c) x86_64 image (box is x86_64, Lambdas arm64) | sbe    | L    | —     |
| 5   | stellar-prices-api: its 0367 (trigger without bucket events, missing bucket = miss), then its processor as a service on the same pattern                                                                                        | prices | M–L  | Oskar |
| 6   | Ansible role `ingestion`: indexer and processor containers by digest, memory limits in the box's budget, restart policy                                                                                                         | sbe    | M    | 4, 5  |
| 7   | Enrichment: keep the Lambda (the box indexer publishes to SQS via 3) or move it; decided in its task                                                                                                                            | sbe    | S–M  | 4     |
| 8   | Retire AWS ingestion: production indexer Lambda, ingest SNS/SQS, mirror; bucket deleted after its lifecycle empties it; docs and ADRs 0006, 0047, 0062                                                                          | sbe    | M    | all   |

Each PR follows the repo's split by risk (move, then logic); 4a is a pure move.

Filed 2026-12-16 in sbe's backlog: 0 → 0689, 1 → 0690, 2 → 0691 (with cutover
step 1), 3 → 0692, 4 → 0693, 6 → 0694 (with cutover step 2), 7 → 0695,
8 → 0696. Task 5 is stellar-prices-api's: its 0367, then its processor as a
service (cutover step 3).

## Cutover, one step at a time

Each step runs for a few days before the next; each has its rollback.

1. **Galexie to the box store** (after 1, 2): seed the store with the newest
   files from S3; stop Galexie; set `endpoint_url` and the destination; start
   the mirror, then Galexie. The Lambdas keep working from the mirror's PUTs.
   Watch: mirror lag, `IngestionLagSeconds`. _Rollback:_ Galexie back to S3; it
   resumes after the newest file the mirror put there.
2. **Explorer indexer to the box** (after 3, 4, 6): disable the Lambda's event
   source mapping, then start the service; it continues from `max(sequence)`.
   Never both at once. _Rollback:_ stop the service, re-enable the mapping; the
   Lambda resumes from the same cursor, reading the mirror.
3. **prices processor to the box** (after 5, 6): the same pattern in its repo,
   with its own cursor and alarms.
4. **Enrichment** (7), if it moves.
5. **Retire** (8): after a week without rollback, stop the mirror; remove the
   Lambdas, SNS and SQS in CDK; the 30-day lifecycle empties the bucket, then
   it is deleted. From here a rollback means a re-mirror.

## Open for the team

- stellar-prices-api's part (5) and its timing: Oskar (0685's criterion).
- Enrichment: keep the Lambda or move (7).
- Images: GHCR or ECR, and which repo's CI builds x86_64.
- Alarms: CloudWatch via the box role (no change to ADR 0054) or Prometheus.
