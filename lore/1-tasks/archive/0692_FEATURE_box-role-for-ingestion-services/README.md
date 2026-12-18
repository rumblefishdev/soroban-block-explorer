---
id: '0692'
title: 'FEATURE: box role for the ingestion services — CloudWatch PutMetricData, SQS SendMessage, S3 read of the ledger bucket'
type: FEATURE
status: completed
assignee: stkrolikiewicz
related_adr: ['0054', '0062']
related_tasks: ['0685', '0691', '0693', '0695']
tags: [priority-medium, effort-small, layer-infra, ingestion]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 3.'
  - date: '2026-12-17'
    status: active
    who: stkrolikiewicz
    note: 'Activated. Plan corrected after mapping: own certificate and stack, no credentials unit (credential_process), a test that fires no alarm.'
  - date: '2026-12-18'
    status: completed
    who: stkrolikiewicz
    note: 'Deployed (#823), CSR signed, test from the box passed (notes/R-box-test-2026-12-18.md). Spawned 0699.'
---

# FEATURE: box role for the ingestion services

## Summary

The explorer indexer on the box must read the ledger bucket (until Galexie
moves last, 0691), publish `IngestionLagSeconds` and fill the enrichment
queue, as the Lambda does. Give the box a role for that through IAM Roles
Anywhere, on the same CA as Galexie's.

## Current state

- Done: deployed and tested from the box; certificate ends 2027-12-18.
- Next: 0693/0694 run the indexer with `/etc/indexer-box/aws-config`.
- In force: the one ingestion alarm is the indexer's own metric, BREACHING on
  missing data (`infra/src/lib/stacks/ingestion-alarms.ts`, ADR 0054); it
  keeps working when the metric comes from the box.

## Context

Galexie already gets credentials on the box via Roles Anywhere and
`credential_process` (`galexie-box-stack.ts`, 0687). The open question "alarms:
CloudWatch via the box role or Prometheus" (plan § Open for the team) is
answered here; this task assumes CloudWatch, as recommended, unless the team
decides otherwise.

## Implementation Plan

1. CDK: a new stack `Explorer-production-IndexerBox` (`indexer-box-stack.ts`)
   with its own trust anchor on the same CA, and a role and profile
   `production-indexer-box` that trust only the CN `indexer-box-production`.
   Allowed, each only from the box's IP: `cloudwatch:PutMetricData` (resource
   `*`, condition `cloudwatch:namespace` = `SorobanBlockExplorer/Indexer`, what
   the stall alarm reads), `sqs:SendMessage` on `production-enrichment` (also
   authorizes the indexer's `SendMessageBatch`), and `s3:GetObject` plus
   `s3:ListBucket` on `production-stellar-ledger-data`. Without `ListBucket` a
   HEAD on a missing key answers 403, not 404, and the indexer's
   `s3_object_exists` takes anything but 404 as an error
   (`crates/indexer/src/handler/mod.rs`, `handler/reconcile.rs` after #803), so
   every poll at the tip would fail. No KMS: the queue is SSE-SQS, the bucket
   SSE-S3 with no bucket policy. `GalexieBox` is not touched.
2. Box: there is no credentials unit since 2026-12-11; Galexie signs each
   session through `credential_process`. A new Ansible role `ingestion` (0694
   adds the containers to it) does the same for the indexer: key made on the
   box in `/etc/indexer-box` (root 0700), CSR for the CA holder, the signed
   certificate, `credential-process` and `aws-config`.
3. Test from the box, with the role's own credentials: a datum of a probe
   metric in the namespace (not `IngestionLagSeconds`: a wrong value there
   moves the stall alarm), a valid enrichment message for an asset already
   enriched (the worker is idempotent; a malformed one lands in the DLQ), and
   a HEAD on the next, missing ledger key answering 404.

### Decisions (mapping, 2026-12-17)

- **Its own certificate, not Galexie's.** Galexie's container mounts its
  private key (`/etc/galexie-box`, root, read-only). With one CN, Galexie could
  publish `IngestionLagSeconds` and hold the only ingestion alarm in OK, and the
  indexer could take Galexie's `s3:PutObject`. The CN is the boundary; x402
  does the same on this CA (one CN per identity).
- **Its own stack and anchor.** The deploy diff then shows only the new stack;
  Galexie's role, profile and anchor stay byte-identical (their ARNs are in the
  live `credential_process`). Importing Galexie's anchor would add an export.
- **Named `indexer-box`**: every permission is the indexer's, and "ingestion"
  already names the ECS stack and `lambda-ingestion-production`. Renaming
  later replaces the role and changes its ARNs.

### Found while mapping (not this task)

- Under `serve`, `production-indexer-failures` goes quiet: it is a metric
  filter on the Lambda's log group (`cloudwatch-stack.ts`), and `serve` logs to
  Docker. Only the stall alarm is left (0693/0694).
- `serve` builds one AWS config for S3, SQS and CloudWatch. Once
  `LEDGER_S3_ENDPOINT` points at versitygw, its S3 client needs versitygw's own
  keys, not this role's session (0691/0694).

## Acceptance Criteria

- [x] The role exists, scoped to the namespace, the one queue and the bucket
      (in code: `infra/src/lib/stacks/__tests__/indexer-box-stack.test.ts`; in AWS after the
      deploy)
- [x] A test datum and message from the box arrive; a missing key is a 404
      (2026-12-18, [notes/R-box-test-2026-12-18.md](notes/R-box-test-2026-12-18.md))
- [x] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (§5.1, §5.6, secrets), `docs/deployment.md` (IP change redeploys both box
      stacks), `docs/architecture/security/clickhouse-rbac.md` (CN list)
- [x] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.

## Implementation Notes

- `infra/src/lib/stacks/indexer-box-stack.ts`: anchor, role, profile, tags,
  three outputs. `GalexieBox` unchanged: its `cdk diff` against production
  shows only `CDKMetadata`.
- `infra/src/lib/box-roles.ts`: `BoxRoleConfig` and its validation, moved out
  of `types.ts` (824 lines, over the limit; now 809). A CN shared by the two
  box roles fails the synth.
- `infra/envs/production.json`: `indexerBox`; testnet has none.
- `infra-hetzner/ansible/roles/ingestion`: Galexie's identity steps with the
  indexer's variables, and three changes found in review (each a flaw
  Galexie's role still has): a full `site.yml` run skips the role until
  `inventory.ini` has its ARNs; no `end_host` while the CSR waits, since it
  drops the handlers earlier roles queued; a certificate is installed only
  if it carries the box's key, so a key made again fetches a new CSR instead
  of installing the old certificate.
- `infra-hetzner/ca/README.md`: "Signing a CSR made on the box" (the roles
  pointed at a runbook not on develop), box identities in revocation and CA
  rotation.
- From the review of #817, in the `ingestion` role: the key's hash comes from
  the key and a CSR for another key is made again; a pipeline that fails is
  an error (`pipefail`); a certificate from `out/` never replaces a newer one
  on the box; a warning 30 days before the end date. A full run also skips
  the role while `inventory.ini` holds the example's `REPLACE_WITH_` values.
- For the image (0693) and its container (0694): `credential-process` runs
  inside the container, which needs `/bin/sh`, `sed`, GNU `date`, glibc for
  the mounted `aws_signing_helper`, and root to read the key.
- Deployed 2026-12-18 in that order: stack, ARNs into `inventory.ini`,
  `--tags ingestion` (CSR), signing, `--tags ingestion` again, the test.

## Issues and decisions at close (2026-12-18)

- The playbook's operator env and the CA key come from AWS Secrets Manager;
  the docs' "team password manager" entries do not exist (fixed in 0666).
- Emerged: the test ran in a throwaway `amazon/aws-cli` container (glibc,
  root, role files mounted), as 0693/0694 will run `credential_process`.
- Future work: an alarm before the box certificates expire → 0699.
