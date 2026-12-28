---
id: '0696'
title: 'OPS: retire AWS ingestion — indexer Lambda, ingest SNS/SQS, ECS Galexie, ledger bucket (stage 2 end)'
type: OPS
status: backlog
related_adr: ['0006', '0047', '0062']
related_tasks: ['0685', '0689', '0691', '0694', '0695']
tags: [priority-medium, effort-medium, layer-infra, ingestion, cost]
links:
  - https://github.com/rumblefishdev/stellar-prices-api/tree/develop/lore/1-tasks/backlog/0367_FEATURE_ledger-processor-runs-without-the-explorer-bucket
  - https://github.com/rumblefishdev/stellar-prices-api/pull/460
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 8.'
  - date: '2026-12-17'
    status: backlog
    who: stkrolikiewicz
    note: >
      Waits for stellar-prices-api 0367 step 1f (with its 3b), agreed in the
      review of stellar-prices-api#460.
  - date: '2026-12-21'
    status: backlog
    who: stkrolikiewicz
    note: >
      No week of waiting: the removal starts as soon as stellar-prices-api's
      1f is deployed, and its 1f follows its cutover as soon as the service
      runs on the box.
  - date: '2026-12-22'
    status: backlog
    who: stkrolikiewicz
    note: >
      Production's ECS Galexie added. The plan of 0685 removes it, but no task
      did.
---

# OPS: retire AWS ingestion

## Summary

As soon as nothing needs it, remove what stage 2 left unused in AWS: the
production indexer Lambda, the ingest SNS/SQS, the ECS Galexie, and the ledger
bucket once its lifecycle (0689) empties it (plan step 5).

## Current state

- Next: needs every other stage 2 task, and stellar-prices-api off the
  bucket: its 0367 step 1f, deployed. Its processor moves to the box with
  Galexie (0691), and 1f retires its Lambda path right after that cutover,
  with no week of waiting (decided 2026-12-21).
- **Nothing here starts before that 1f is deployed.** Until then the prices
  stacks subscribe a queue to the ingest topic and read three
  `/platform/{env}/*` SSM parameters at deploy, all in Compute: the bucket's
  name and ARN and the topic's ARN (`ch-domain` and the network passphrase
  moved to `/prices/{env}/*` in its step 3a, stellar-prices-api#464). Remove
  the topic or a parameter first and their Compute deploy fails, and
  CloudFormation cannot delete their subscription.
- In force: from here a rollback means copying the box store back to a
  bucket.

## Implementation Plan

1. CDK: remove the indexer Lambda and its DLQ
   (`production-ledger-processor-dlq`), the ingest SNS topic and SQS queue,
   and the bucket's event notifications. First make `galexie-protocol-watch`
   read the `stellar-xdr` major of the image the box runs: it reads the
   Lambda's `STELLAR_XDR_MAJOR`, which says nothing about the box since 0694's
   cutover and is gone with the Lambda.
   - Two alarms go with them: `production-ledger-processor-dlq-depth` and
     `production-indexer-failures`. The second is a metric filter on the
     Lambda's log group, so it sees nothing from the box since 0694's
     cutover; the box's failures show only as `production-ingestion-stall`.
     Replace it, or record why not.
2. CDK: remove the stack `Explorer-production-Ingestion`, the ECS Galexie at
   `galexieDesiredCount: 0`. After 0691's switch it is no fallback any more: it
   writes to S3, which nothing reads then. Its code stays: testnet's Galexie
   runs on it.
   - First `galexie-protocol-watch`, which reads Galexie's image from this ECS
     service: the box's deploy writes the digest to SSM and the watch reads it
     there (0685, `notes/R-disk-retention-local-store.md`).
   - With it go the ECR repo `production-galexie` (the box pulls from Docker
     Hub), the check in `galexie-box.test.ts` that both pin one digest, the
     secret `soroban/production/mtls/galexie-production` and that CN in the map.
   - Docs that offer or describe it: `infrastructure-overview.md`,
     `docs/runbooks/internal-ca-and-certificates.md`, `docs/deployment.md`.
3. Outside CDK, which only reads them:
   - delete the Lambda's mTLS secret
     `soroban/production/mtls/lambda-ingestion-production`;
   - drop its CN `lambda-ingestion-production` from `CLICKHOUSE_CN_USER_MAP`,
     so its certificate no longer reaches ClickHouse. The map is rendered by
     the `app` role, and `--tags app` recreates ClickHouse (~30 s).
4. When the bucket is empty, delete it; `galexie-box-stack.ts` and 0692's
   role lose their S3 rights.
5. Docs and ADRs 0006, 0047, 0062 brought to the box-only state.

## Acceptance Criteria

- [ ] Before the first removal: stellar-prices-api 0367 step 1f is deployed,
      and no prices template reads a `/platform/{env}/*` parameter or
      subscribes to the ingest topic
- [ ] The protocol watch checks the box's indexer and the box's Galexie, not
      the Lambda and the ECS service
- [ ] Lambda, its DLQ, SNS and SQS gone; `cdk diff` clean
- [ ] `Explorer-production-Ingestion` gone; no doc offers it as a rollback
- [ ] `production-indexer-failures` replaced, or the reason it goes recorded
- [ ] The Lambda's mTLS secret deleted and its CN out of the ClickHouse map
- [ ] Bucket deleted after it emptied
- [ ] ADRs 0006, 0047, 0062 amended
- [ ] **Docs updated** — `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`,
      `docs/architecture/infrastructure/infrastructure-overview.md`,
      `docs/architecture/technical-design-general-overview.md`
- [ ] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.
