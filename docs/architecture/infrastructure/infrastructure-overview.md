# Stellar Block Explorer - Infrastructure Overview

> This document expands the infrastructure portion of
> [`technical-design-general-overview.md`](../technical-design-general-overview.md).
> It preserves the same hosting, deployment, and operational assumptions, but specifies the
> infrastructure model in more detail so it can later serve as input for implementation task
> planning.

---

## Table of Contents

1. [Purpose and Scope](#1-purpose-and-scope)
2. [Infrastructure Principles](#2-infrastructure-principles)
3. [Target System Topology](#3-target-system-topology)
4. [Deployment Model](#4-deployment-model)
5. [Managed Components](#5-managed-components)
6. [Networking and Security Boundary](#6-networking-and-security-boundary)
7. [Environments and Scalability](#7-environments-and-scalability)
8. [Observability and Operations](#8-observability-and-operations)
9. [Delivery Model and Workspace Boundary](#9-delivery-model-and-workspace-boundary)

---

## 1. Purpose and Scope

Infrastructure is the AWS-hosted runtime foundation of the block explorer. Its role is to
run ingestion, storage, API delivery, static frontend hosting, and operational monitoring in
one deployable system that can be operated without depending on third-party explorer
services.

This document covers the target infrastructure design only. It does not redefine frontend
behavior, backend API contracts, indexing logic, or database schema beyond the parts needed
to explain how the infrastructure is deployed and operated.

This document was originally written as an _intended_ infrastructure model, ahead of a
skeletal repository. That caveat is retired: the system is deployed and serving mainnet
traffic. Per [ADR 0032](../../../lore/2-adrs/0032_docs-architecture-evergreen-maintenance.md)
this file is evergreen — it must describe what runs, and any PR that changes the shape of
the system updates it in the same PR.

If any statement in this file conflicts with
[`technical-design-general-overview.md`](../technical-design-general-overview.md), the main
overview document takes precedence. This file is an infrastructure-focused refinement of
that source, not an independent redesign.

## 2. Infrastructure Principles

The source design implies a small set of infrastructure principles that should remain
stable unless the main document changes first.

### 2.1 Full-Stack Ownership

The block explorer runs on infrastructure owned by the project team in a dedicated AWS
sub-account. Core functionality does not depend on Horizon, Soroswap, Aquarius, Soroban
RPC, or any external explorer API.

The infrastructure is expected to host:

- canonical ledger ingestion
- explorer database storage
- public REST API delivery
- public frontend delivery
- operational visibility and alarms

### 2.2 AWS-Managed Runtime Bias

The current design favors managed AWS services over self-operated long-running platforms.

That shows up as:

- AWS Lambda for event-driven processing (Ledger Processor) and API handlers
- Hetzner-hosted ClickHouse for the production data plane (cross-cloud,
  reached over mTLS from AWS — see §5.6)
- API Gateway and CloudFront for public delivery
- Secrets Manager, CloudWatch, and X-Ray for operational concerns
- local `crates/backfill-runner` (production) or `crates/backfill-bench`
  (benchmark) CLI on a developer workstation for historical
  backfill per [ADR 0010](../../../lore/2-adrs/0010_local-backfill-over-fargate.md) —
  **not** a Fargate task; streams from Stellar public archives into the same
  `process_ledger` pipeline, writes directly to the database

Exception: live Galexie is self-operated, a Docker Compose container on the
Hetzner ClickHouse box `ch-prod-01`, deployed by Ansible and writing to S3 with
IAM Roles Anywhere credentials (§5.1). The ECS Fargate service defined for it
stays at zero tasks as the rollback path.

This keeps the runtime model operationally narrow and aligned with the serverless/event-
driven shape of the product.

### 2.3 Event-Driven Ingestion Path

Infrastructure is designed around an asynchronous ingestion chain:

1. Galexie streams canonical ledger data from Stellar peers
2. `LedgerCloseMeta` XDR files land in S3
3. S3 object creation rings an SQS doorbell; the Ledger Processor Lambda reconciles
   against a ClickHouse cursor rather than trusting one event per file (task 0241)
4. typed summary columns + appearance-index rows + derived state are written to
   ClickHouse. **There is no per-ledger transaction** — ClickHouse has no cross-table
   ACID. Atomicity is approximated by ordering: the `ledgers` row is flushed **last**,
   after every other insert has ack'd, so it acts as the commit marker and a partial
   write is re-done by the reconcile rather than half-committed
5. list / partition-pruned API reads serve entirely from the explorer's own
   database; heavy-field detail endpoints (E3, E14) additionally fetch raw
   `.xdr.zst` from the public Stellar ledger archive at request time
   ([ADR 0029](../../../lore/2-adrs/0029_abandon-parsed-artifacts-read-time-xdr-fetch.md))

This separation is a core infrastructure assumption, not an implementation detail.

### 2.4 Progressive Reliability

Launch infrastructure is intentionally simpler than a long-term high-availability target.

The plan as originally documented was: start in a single Availability Zone, use Single-AZ
RDS at launch, expand to Multi-AZ when SLA requirements justify it.

**That progression was abandoned, not completed.** Per
[ADR 0047](../../../lore/2-adrs/0047_clickhouse-primary-api-datastore.md) the datastore is
a single self-hosted ClickHouse box at Hetzner, and it was never an RDS instance in
production. The reliability posture is correspondingly different, and the trade was made
knowingly:

- **no Multi-AZ, no managed failover** — one box. Losing it costs a restore, not a
  failover.
- **redundancy is disk-level** — mdadm RAID 1 on the server itself.
- **backup is weekly**, not continuous: Borg → Hetzner BX21, `--keep-weekly 4`. There is
  no PITR. See [`docs/backups.md`](../../backups.md) — after a restore the Lambdas do
  **not** re-deliver the rolled-back range; it must be re-ingested with `backfill-runner`.
- **the scaling lever is vertical first** — a bigger auction server, then a replicated
  second node, not a managed read replica.

## 3. Target System Topology

### 3.1 End-to-End Topology

The infrastructure currently resolves into five runtime zones:

- Stellar network inputs
- ingestion components
- transient object storage
- explorer database storage
- public delivery layer

Logical flow:

```text
Stellar peers / history archives
  -> Galexie on Hetzner ch-prod-01 (Docker; IAM Roles Anywhere to S3)
  -> S3 ledger object storage
  -> S3 PutObject -> SQS doorbell
  -> Ledger Processor Lambda (outside the VPC)
  -> ClickHouse on Hetzner ch-prod-01, over mTLS via Caddy
  -> API Gateway + Lambda API
  -> CloudFront-served frontend clients
```

### 3.2 Public Traffic Path

Public user traffic should follow a simple path:

- the frontend is served through CloudFront as a static React application
- the frontend calls the public REST API through API Gateway
- public browser traffic is anonymous read-only and does not carry API keys
- API Gateway invokes Lambda-based Rust/axum handlers
- handlers read from ClickHouse only

No public client should connect directly to the database or to ingestion components.

### 3.3 Ingestion Traffic Path

Canonical chain data should follow a separate path:

- Galexie connects to Stellar peers through Captive Core
- the historical backfill task reads Stellar public history archives
- both live and historical ingestion produce `LedgerCloseMeta` XDR files in the same S3
  bucket format
- the same Ledger Processor Lambda handles both paths after S3 delivery

This infrastructure design avoids separate persistence pipelines for live data and backfill.

## 4. Deployment Model

### 4.1 AWS Account Model

All infrastructure runs in a dedicated AWS sub-account owned by Rumble Fish.

This matters because the infrastructure document assumes:

- isolated ownership of runtime resources and IAM boundaries
- infrastructure lifecycle controlled by the project team
- ability to redeploy the full stack without coordinating with an external platform owner

### 4.2 Deployment Topology

Production runs in `eu-central-1` in a single Availability Zone
(`eu-central-1a`). The earlier `us-east-1` footprint was retired by
task 0249; the greenfield redeploy in eu-central-1 (task 0239)
applies the minimal-AWS topology described below from day one — no
incremental migration.

Resources by location:

- **Minimum VPC, public subnet only** — hosts the ECS Fargate Galexie
  service, which production keeps at zero tasks (§5.1). No
  NAT Gateway, no private subnets, no S3 Gateway endpoint. Galexie
  tasks get a per-task public IPv4 (`assignPublicIp: ENABLED`),
  which is the only egress path.
- **Hetzner `ch-prod-01`, outside AWS** — ClickHouse behind Caddy
  (§5.6) and production Galexie (§5.1), which reaches S3 over the
  box's public IPv4.
- **Lambdas out-of-VPC** — API, Ledger Processor, type-1 enrichment
  worker. Egress goes via the AWS-managed Lambda pool (no NAT GW cost,
  no IP pinning). (The PG-era migration + partition Lambdas were removed
  in task 0241 — CH applies its schema box-side and auto-partitions.)
- **CloudFront + Route 53** — global resources, region-independent.
- **`us-east-1` retained for two resources only**: the `CDKToolkit`
  bootstrap stack and the CloudFront viewer-side ACM certificate
  (CloudFront only accepts viewer certs from us-east-1 — a hard AWS
  constraint).

The design does not assume active-active regional redundancy or a
multi-region failover plan.

### 4.3 Trust Boundaries

- **Public ingress**: CloudFront (SPA), API Gateway (REST API), Route 53.
- **Application compute**: Lambdas reach the internet directly (no VPC
  isolation). Cross-cloud identity
  to the Hetzner-hosted ClickHouse box is asserted by mTLS client
  certificates from AWS Secrets Manager — VPC walls are replaced with
  cryptographic identity (see §5.6). The other direction, Galexie on
  `ch-prod-01` to S3, is IAM Roles Anywhere: a client certificate from
  the same CA, exchanged for AWS sessions that work only from the box's
  IP (§5.1).
- **Secrets**: never baked into images or source. Per-service mTLS
  bundles (`{cert, key, ca}`) live in AWS Secrets Manager and are
  fetched by Lambdas via the AWS Parameters and Secrets Lambda
  Extension. Galexie on the box holds no Secrets Manager secret: its
  Roles Anywhere key is generated on the box and never leaves it.

## 5. Managed Components

### 5.1 Ingestion Components

**Galexie process**

- runs on the Hetzner box `ch-prod-01`, the ClickHouse host, as one
  continuous container for live ingestion: its own Docker Compose project
  (`docker-compose.galexie.yml` at the repo root), deployed to `/srv/app`
  by the Ansible role `galexie` (`site.yml --tags galexie`), so a Galexie
  deploy or restart never recreates ClickHouse or Caddy
- image `stellar/stellar-galexie` from Docker Hub, pinned by digest — the
  same digest as `galexieImageTag` in `infra/envs/production.json`, which
  the protocol watch reads (§8.2); a bump changes both
  ([runbook](../../runbooks/galexie-protocol-watch.md))
- connects to Stellar network peers via Captive Core; the core's state
  lives on a Docker volume (`/data`)
- emits one `LedgerCloseMeta` file per ledger close in `append` mode (zstd,
  64 000 files per partition). Uploads are conditional PUTs
  (`If-None-Match: *`): a file is never overwritten, and a second writer gets
  412 and, on S3, fires no event
- writes to the box store (versitygw, §5.2) since 2026-12-23
  (`galexie_box_store=true` in the inventory, task 0691), and the indexer on the
  box reads there: `docker-compose.galexie.box-store.yml` and
  `docker-compose.ingestion.box-store.yml` add versitygw's endpoint, network
  and root keys. S3 gets no files and sends no events, so both Lambdas stay off
- the rollback, `galexie_box_store=false`, writes to S3,
  `production-stellar-ledger-data`; the S3 credentials below are for it
- `restart: unless-stopped`, 120 s stop grace; a restarted Galexie resumes
  at the bucket's newest file + 1
- isolated from ClickHouse on the same host: its network is pinned to
  `172.31.201.0/28`, outside the `172.30.0.0/16` bridge whose ClickHouse
  service users are trusted without a password, and has no route to
  ClickHouse. It holds no mTLS bundle; it never queries ClickHouse
- resource limits: `mem_limit 16g` and `cpu_shares 256` (ClickHouse and
  the x402 facilitator win under contention; idle CPU is still used);
  read-only root filesystem; runs as root (`user: 0:0`) because the
  signing key is root's `0600`
- S3 credentials through **IAM Roles Anywhere**, from the CDK stack
  `Explorer-production-GalexieBox` (`infra/src/lib/stacks/galexie-box-stack.ts`):
  a trust anchor on `infra-hetzner/ca/ca.crt`, a profile with 12 h
  sessions, and the role `production-galexie-box`, trusted only for the
  certificate CN `galexie-box-production` through that anchor. Its policy
  allows `s3:GetObject` / `s3:PutObject` on objects and `s3:ListBucket`
  on the ledger bucket, only from the
  box's IP (`aws:SourceIp`, from SSM `/soroban/production/ch-ip`, read at
  deploy, so a changed IP needs a redeploy of the stack); no
  delete. The private key is generated on the box and never leaves it;
  the CA holder signs its CSR
- in the container, `AWS_CONFIG_FILE=/etc/galexie-box/aws-config` sets
  `credential_process` to `/etc/galexie-box/credential-process`, a script
  that runs `aws_signing_helper credential-process` (the host's binary,
  mounted read-only; stellar-x402's playbook installs it) and reports the
  session's `Expiration` 5 min early, so the SDK takes a new session
  before the old one ends. IMDS is off (`AWS_EC2_METADATA_DISABLED`).
  The credentials must never be missing: without any, Galexie's S3 client
  uploads anonymously instead of failing
- no scratch bucket in the stack: task 0687 took out the first catch-up's
  (`production-galexie-box-ledgers`). A run that must not reach the indexer
  needs a bucket without a notification, granted to the role in this stack
  (otherwise every call gets 403), never a prefix in the ledger bucket, whose
  notification fires for every `.xdr.zst` key whatever its prefix

**Indexer on the box (tasks 0692, 0694)**

- the indexer's `serve` as a container on `ch-prod-01`, an alternative to the
  Ledger Processor Lambda below, never beside it. Which one is production's
  indexer is `indexerBox.live` in `infra/envs/production.json`
- its own Compose project (`docker-compose.ingestion.yml`), installed in
  `/srv/app` by the Ansible role `ingestion`, which starts it only with
  `indexer_box_running=true` and the Lambda's queue mapping off. 512 MiB,
  read-only root, no published port, restarted unless removed
- on ClickHouse's network (`app_default`, `172.30.0.0/16`), the only one
  `ingestion_writer` is accepted from without a certificate. Unlike Galexie it
  has a route to ClickHouse, and to its password-less admin `dev_shared` too:
  acceptable for our own code that listens on nothing and reads only our
  bucket
- its AWS identity is the CDK stack `Explorer-production-IndexerBox`
  (`infra/src/lib/stacks/indexer-box-stack.ts`), its own trust anchor on
  `infra-hetzner/ca/ca.crt`, a profile with 12 h sessions, and the role
  `production-indexer-box`, trusted only for the certificate CN
  `indexer-box-production` through that anchor
- its own certificate, never Galexie's: Galexie's container mounts its own
  key, and the CN is what keeps each from taking the other's role
  (Galexie's has `s3:PutObject`; the indexer's publishes the lag that the
  stall alarm reads)
- the policy allows, each only from the box's IP (as Galexie's):
  `s3:GetObject` (also HEAD) and `s3:ListBucket` on the ledger bucket, read
  only (without `ListBucket` a HEAD on a missing key answers 403, and the
  indexer polling the tip takes that as an error); `sqs:SendMessage` on
  `production-enrichment` (also `SendMessageBatch`); `cloudwatch:PutMetricData`
  with the condition `cloudwatch:namespace` = `SorobanBlockExplorer/Indexer`,
  the namespace `production-ingestion-stall` reads. No KMS: the queue is
  SSE-SQS and the bucket SSE-S3
- on the box, the Ansible role `ingestion` (`site.yml --tags ingestion`)
  makes the key in `/etc/indexer-box` (root `0700`), fetches the CSR for the
  CA holder, and once it is signed installs the certificate, `aws-config` and
  the same `credential-process` script as Galexie's
- the image (task 0693): `serve` for linux/amd64, built by the
  release workflow into the public GHCR package
  `ghcr.io/rumblefishdev/soroban-block-explorer/indexer`. Debian slim, not
  distroless: the `credential-process` script runs inside the container and
  needs `/bin/sh`, `sed`, GNU `date`, and glibc for the mounted
  `aws_signing_helper`; root, to read the key. The box pulls it without a
  login, pinned by digest in the compose file. No secret and no setting is in
  the image: the key comes from the box, the settings from the compose file

**Prices' ledger processor on the box (task 0694, stellar-prices-api 0367)**

- stellar-prices-api's `serve` as a container on `ch-prod-01`, an alternative
  to its Lambda `prices-production-ledger-processor`, never beside it;
  production's since 2026-12-23. It reads
  the box store (versitygw, §5.2), with the public lake as its fallback, and
  never the S3 bucket
- its own Compose project (`docker-compose.prices.yml`), installed by the
  Ansible role `ingestion`, which starts it only with
  `prices_box_running=true`, the Lambda's queue mapping off and the metrics key
  in place. 512 MiB, read-only root, no capabilities, an unprivileged user, no
  published port
- on two networks: the store's (`versitygw`) and ClickHouse's (`app_default`),
  where it writes as `prices_writer`
- its keys are two files that only root reads in `/etc/prices-box`: the store's
  root keys, copied by the role, and the access key of the IAM user
  `prices-production-ledger-processor-box` (stellar-prices-api's Compute stack),
  put there by an operator. That user can only publish metrics to
  `Prices/Ingest`, only from the box's IP. No Roles Anywhere identity
- the image is built by stellar-prices-api's release into the public GHCR
  package `ghcr.io/rumblefishdev/stellar-prices-api/prices-ledger-processor`
  and pinned here by digest: a new version reaches the box through a change in
  this repository

**Enrichment worker on the box (task 0695)**

- the enrichment worker's `serve` as a container on `ch-prod-01`, production's
  worker since 2026-12-21. The Lambda below stays deployed with no concurrency
  and no event source mapping, for a rollback; the two may run at once, since
  both take from one queue
- the service `enrichment` of `docker-compose.ingestion.yml`, installed and
  started by the Ansible role `ingestion` as the indexer's, with its own switch
  (`enrichment_box_running`). 128 MiB, read-only root, no capabilities, no
  published port, restarted unless removed
- its AWS identity is the CDK stack `Explorer-production-EnrichmentBox`
  (`infra/src/lib/stacks/enrichment-box-stack.ts`), its own trust anchor on
  `infra-hetzner/ca/ca.crt`, a profile with 12 h sessions, and the role
  `production-enrichment-box`, trusted only for the certificate CN
  `enrichment-box-production` through that anchor
- its own certificate, never the indexer's: the indexer fills the queue this
  role empties. The Ansible role makes the key in `/etc/enrichment-box`, with
  the same steps and files as `/etc/indexer-box`
- the policy allows `sqs:ReceiveMessage` and `sqs:DeleteMessage` on
  `production-enrichment`, only from the box's IP. Nothing else: `serve`
  leaves a failed message for the queue's visibility timeout instead of
  changing it, is given the queue URL, publishes no metric, and does not read
  the Lambda's mTLS secret
- ClickHouse as the indexer reaches it: plain HTTP on `app_default`, as
  `ingestion_writer`, which has no password. ClickHouse takes any, but `serve`
  refuses an empty one, so `CLICKHOUSE_PASSWORD` gets a placeholder. The
  network is what lets a container in, and it lets one in as the admin
  `dev_shared` too
- unlike the indexer it fetches addresses that strangers write on chain
  (`home_domain`, `token_uri`). What keeps such a fetch from ClickHouse is
  TLS alone: the fetchers speak only `https://`, ClickHouse there only plain
  HTTP (task 0695, `S-serve-as-built.md`, SSRF). A fetcher that spoke plain
  HTTP would let a stranger run queries as that admin
- the image is built as the indexer's, into the public GHCR package
  `ghcr.io/rumblefishdev/soroban-block-explorer/enrichment-worker`

**ECS Galexie service (rollback)**

- the Ingestion stack still defines the ECS Fargate service
  `production-galexie-live`, at `galexieDesiredCount: 0` in production.
  Its task definition stays because the protocol watch reads the image
  digest from it (§8.2). Setting `galexieDesiredCount` to 1 is the
  rollback: the task starts from an empty disk and exports again after
  25–62 min. Two writers are safe, because the conditional PUT keeps
  each file once
- placed in a public subnet with `assignPublicIp: ENABLED` — per-task
  public IPv4 is the only egress path post-task-0239 (no NAT GW).
  Flipping this flag breaks ECR pull, S3 writes and peer overlay
  simultaneously — there is a CODEOWNERS-flagged
  inline comment in `infra/src/lib/stacks/ingestion-stack.ts` to
  catch drive-by reverts
- the task definition injects the `galexie-production` mTLS bundle
  (`{cert, key, ca}`) via ECS native Secrets Manager injection —
  each field a separate container env var, materialised to PEM files at
  startup — although Galexie never queries ClickHouse

**Historical backfill task**

- runs as a **local CLI tool** (`crates/backfill-runner` or `crates/backfill-bench`)
  on a developer workstation per [ADR 0010](../../../lore/2-adrs/0010_local-backfill-over-fargate.md)
- reads from Stellar public history archives
- invokes the same `process_ledger` code path used by the Ledger Processor Lambda

### 5.2 Storage Components

**S3 bucket `stellar-ledger-data`**

- production's gets no files since 2026-12-23: Galexie writes to the box store
  below, and this bucket is the rollback (task 0691). The points below
  describe it in that role
- receives `LedgerCloseMeta` XDR files
- acts as transient object storage between Galexie and the Ledger Processor Lambda
- triggers the Ledger Processor via S3 object creation events
- keeps files for 30 days: a lifecycle rule on the whole bucket (task 0689,
  [ADR 0006](../../../lore/2-adrs/0006_no-s3-lifecycle-on-ledger-data.md)).
  Versioning is off, so an expired file is gone; `backfill-runner` reads older
  ledgers from the public lake. Stellar-prices-api's processor never reads this
  bucket

**Box store — versitygw on `ch-prod-01` (stage 2 of 0685, task 0690)**

- an S3-compatible server (versitygw v1.11.0, `posix` backend) for the raw
  ledger files. Live since 2026-12-23 (task 0691): Galexie writes to it, the
  indexer and prices' processor read it
- its own Compose project (`docker-compose.versitygw.yml`), deployed by the
  Ansible role `versitygw` (`site.yml --tags versitygw`); network pinned to
  `172.31.201.16/28`, outside ClickHouse's trusted `172.30.0.0/16`; port
  7070 on `127.0.0.1` only
- objects are plain files under `/var/lib/versitygw/<bucket>/` on the box's
  disk, written through a temp file, so a reader never sees half an object,
  and fsynced before the PUT is answered (`VGW_FSYNC`), so an acknowledged
  file survives a power cut; conditional PUT (`If-None-Match: *`) as
  Galexie's `append` needs
- its region is AWS's, `eu-central-1` (`VGW_REGION`): it refuses a request
  signed for another, and the indexer signs for `AWS_REGION`
- one bucket, `stellar-ledger-data`; root keys made on the box in
  `/etc/versitygw/root.env` (root `0600`), never leaving it
- retention: a daily cron (`/usr/local/bin/versitygw-cleanup`) removes files
  older than 14 days, never the highest ledger, so a stalled Galexie keeps
  its resume point (0685 decision 2)
- limits: `mem_limit 1g`, `cpu_shares 256`, read-only root, user `10001`

**Production data plane — Hetzner ClickHouse (post-task-0239)**

- The block explorer's owned relational/columnar data plane lives on
  a Hetzner-hosted ClickHouse box, not in AWS. See §5.6 for the full
  description (Caddy mTLS termination, per-service RBAC, Borg backups).
- There is **no AWS-side database** in the production topology — and there never was.
  Task 0239's RDS "decommission" phase closed vacuously: production stacks were never
  deployed (`validateConfig` blocked on `hostedZoneId: "CHANGE_ME"`), so no production
  RDS existed to remove. Only a _staging_ RDS ever ran, and task 0249 destroyed the whole
  staging footprint on 2026-05-21.

**Local-dev ClickHouse**

- runs as the `clickhouse` service in `docker-compose.yml`
  (`clickhouse/clickhouse-server:26.3`), exposing HTTP `8123` and native `9000`.
  There is **no `postgres` service** — Postgres and sqlx were removed from the codebase
  in task 0244.
- holds the schema in `crates/db-clickhouse/schema/init.sql` (28 tables, 3 materialized
  views, 1 `Dictionary` as of 2026-07-22); applied idempotently by the
  `db-clickhouse-init` sidecar after `clickhouse` reports healthy — to mainnet's
  `default` and testnet's `testnet` database alike (task 0553) — and equally by the
  Rust `db-clickhouse-init` CLI when iterating outside Docker
- the ClickHouse _pilot_ framing this section used to carry is spent. ClickHouse is no
  longer a parallel store being evaluated next to RDS — per
  [ADR 0047](../../../lore/2-adrs/0047_clickhouse-primary-api-datastore.md) it is the
  sole production datastore, and the indexer and API both write and read it. The pilot
  ADR ([0044](../../../lore/2-adrs/0044_clickhouse-pilot-parallel-store.md)) and
  [task 0204](../../../lore/1-tasks/archive/0204_FEATURE_clickhouse-pilot-crate-docker-schema/README.md)
  are history; [`clickhouse-pilot.md`](../database-schema/clickhouse-pilot.md) should be
  read the same way.

### 5.3 Processing Components

**Lambda — Ledger Processor**

- is triggered by S3 PutObject events on the Galexie-owned bucket
- downloads and parses XDR using the Rust `stellar-xdr` crate via
  `crates/xdr-parser` (per [ADR 0004](../../../lore/2-adrs/0004_rust-only-xdr-parsing.md))
- writes typed columns to the Hetzner-hosted ClickHouse over mTLS,
  authenticated as the `lambda-ingestion-production` CN → `ingestion_writer`
  CH user mapping (see §5.6). Runs OUT-of-VPC; the AWS Parameters
  and Secrets Lambda Extension fetches the cert bundle from Secrets
  Manager at cold start (no SDK call on the hot path).
- the application-layer PG→CH query migration is tracked separately
  (task 0241) — task 0239 only landed the transport (out-of-VPC +
  mTLS wiring + cert distribution)

### 5.4 API and Delivery Components

**Lambda — Rust/axum API handlers**

- serve all public REST endpoints
- read list / partition-pruned endpoints from the Hetzner-hosted
  ClickHouse over mTLS, authenticated as the `lambda-api-production`
  CN → `api_reader` CH user mapping (see §5.6). Run OUT-of-VPC;
  cert bundle delivered via the AWS Parameters and Secrets Lambda
  Extension as for the Ledger Processor.
- additionally fetch `.xdr.zst` from the **public Stellar ledger archive** for
  heavy-field endpoints (E3 `/transactions/:hash`, E14 `/contracts/:id/events`)
  and re-parse with the shared `crates/xdr-parser` at request time, per
  [ADR 0029](../../../lore/2-adrs/0029_abandon-parsed-artifacts-read-time-xdr-fetch.md)
- do not perform chain indexing and do not depend on Horizon, Soroban RPC, or
  third-party indexers for any response

**API Gateway**

- exposes the public REST API
- provides request routing, throttling, request validation, and response caching
- may issue API keys for trusted non-browser consumers, but normal explorer browsing does
  not depend on browser-embedded keys

**Edge protection — Cloudflare on the API, nothing on the frontend**

Per [ADR 0048](../../../lore/2-adrs/0048_cloudflare-edge-over-aws-waf.md) and task
0302, **both AWS WAF WebACLs were dropped** and the constructs, the us-east-1 stack
and the `enableWaf` setting were deleted from the CDK app. There is no AWS WAF in
this system and no switch to re-enable one. What replaced it is asymmetric, and the
asymmetry is deliberate:

- **API** (`api.sorobanscan.com`, `api-testnet.sorobanscan.com`) — fronted by **Cloudflare**: WAF
  managed rules, unmetered DDoS, Managed Challenge, rate limiting. The AWS origin
  accepts Cloudflare only, via a secret request header verified in the application
  (`crates/api/src/common/edge_lock.rs`). The raw `execute-api` address is closed
  (`disableExecuteApiEndpoint`, task 0285): it answers `403` to every request.
  The REGIONAL custom domain is still reachable without Cloudflare — any
  regional API Gateway IP with SNI `api.sorobanscan.com` — and only the
  edge-secret lock guards it (`/health` exempt) until API mTLS is on.
  `sorobanscanApiDomainName` is one more custom domain on the same API (task
  0662), with the `*.sorobanscan.com` certificate in `sorobanscanApiCertificateArn`
  (task 0661). Its records and edge rules live in soroban-infrastructure's
  `cloudflare/`, in the `sorobanscan.com` zone. The old hosts
  (`api-sorobanscan.rumblefishdev.com` and its testnet twin) only answer `308` to the
  new ones, path and query kept, from dns-cloudformation (task 0664); their custom
  domains are gone (`enableCloudflareApiDomain: false`).
- **Frontend** (`sorobanscan.com`, `testnet.sorobanscan.com`; task 0663) — **no
  edge filtering at all.** Their records are DNS-only in soroban-infrastructure's
  `sorobanscan.com` zone. The old hosts (`legacyDomainName`:
  `sorobanscan.rumblefish.dev` and its testnet twin) stay second aliases on the
  same distribution, with their Route 53 records, and only redirect: every
  viewer-request function answers `301` to the same path and query on the new
  host (task 0664, `cloudfront-functions/legacy-host-redirect.ts`), and the
  portal's old paths reach `/api/prices-api/` in the same hop. The Prices portal
  follows since the Prices API moved to `prices-api.sorobanscan.com`
  (stellar-prices-api task 0340). Until then `pricesPortalOnLegacyHost` kept it
  on the old host, because its session cookie (`SameSite=Lax`) and CORS need the
  page and the API same-site. The flag stays for that case. The
  `rumblefish.dev` zone stays on Route 53; the nameserver flip in task 0277
  covered `rumblefishdev.com`, not the parent `rumblefish.dev`. This is an accepted end
  state, not a pending migration: the distribution serves a static, edge-cached
  bundle from a private S3 origin via Origin Access Control, so injection-oriented
  managed rules have no application to protect, and putting Cloudflare ahead of
  CloudFront would stack two CDNs. AWS Shield Standard still covers volumetric
  L3/L4; nothing caps HTTP requests per IP.

API Gateway stage throttling is independent of all of the above and is the only
volumetric control on the AWS side (the partner usage plan was removed in task
0679: on a `{proxy+}` method that requires no API key it limited nothing).
On testnet the paid routes' `GET /x402/{proxy+}` has a method limit of its own,
`10` rps / `20` burst (task 0682), so unpaid requests cannot spend the stage's
budget. It equals Cloudflare's per-address limit, so one caller can fill it;
callers then get `429` and nothing is charged. Only `GET` is mapped there: other
methods under `/x402` get the gateway's own `403`.
Production defaults are `50` rps / `100` burst. They are **not** unconditional: setting
`loadTesting: true` raises both to the account ceiling for a coordinated
load-test window (`LOAD_TEST_THROTTLE_RATE` / `_BURST` in
`stacks/api-gateway-stack.ts`), which leaves the public API with no rate
protection at all. `validateConfig` prints a loud banner while it is set; restore
the defaults by setting the flag back to `false` in `envs/production.json` and
redeploying `ApiGateway` as soon as the run ends.

**CloudFront CDN**

- serves the React frontend
- caches static assets and documentation assets; API responses are not assumed to traverse
  CloudFront in the initial topology
- since task 0519, also serves a second, independently-built SPA (the
  Stellar Prices portal) from its own S3 bucket
  (`${envName}-soroban-explorer-api-spa`, key prefix `api/prices-api/`) under
  `/api/prices-api` + `/api/prices-api/*` on the same distribution (task
  0660; two behaviors: `/api/prices-api/*` requires the literal trailing
  slash and doesn't match bare `/api/prices-api`, so that gets its own
  exact-match behavior, and both sit above `/api/*`, since behaviors match in
  order). Both point at one CloudFront Function (`api-spa-routing.ts`) that
  always rewrites extensionless paths to `/api/prices-api/index.html` (SPA
  routing fallback, including the bucket root) and redirects bare
  `/api/prices-api` to `/api/prices-api/` — the main behaviors' `errorResponses`
  can't cover this because custom error pages resolve through the
  _default_ behavior's origin, not the originating one. The same function
  also does the basic-auth check when `enableApiSpaBasicAuth` is on,
  independent of the main site's `enableBasicAuth`/`enableOriginSecretLock`
  — sharing the KeyValueStore (not the Function itself) and its key
  `auth-token`, so those two gates have one credential, not two (the x402
  portal's gate, below, has its own). The KVS is provisioned even with both
  flags off, so turning a gate off keeps its credentials for re-arming.
  Production runs with `enableApiSpaBasicAuth=false` (the portal is
  public; its backend lives on a separate host).
- since task 0670, a third SPA, the API key portal of stellar-x402, under
  `/api/x402-facilitator` + `/api/x402-facilitator/*`: the same bucket (key
  prefix `api/x402-facilitator/`), the same pair of behaviors above `/api/*`
  and a second function from the same source (`api-spa-routing.ts` takes the
  prefix). stellar-x402 uploads the files with `aws s3 sync`; this stack only
  routes. `enableX402PortalBasicAuth` puts it behind Basic Auth with a key of
  its own in the shared KeyValueStore, `auth-token-x402`, so its password is
  not the main site's or the Prices portal's; until the key is written the
  answer is `503`. Production runs with it `true` while the portal is built
  and tested, testnet with `false`.
- `/api` and `/api/` are the portal hub, a route of the main SPA (task 0660):
  bare `/api` falls to the default behavior, and `/api/` has an exact-match
  behavior with the main behaviors' settings, since `/api/*` would take it.
- The Prices portal's old homes keep behaviors on the portal origin, but their
  function (`api-path-redirect.ts`) answers every request with a `301` to the
  same path under `/api/prices-api`, query string kept, so links shared
  before a move still land on the portal in one hop: `/prices-api` +
  `/prices-api/*` (task 0608 until task 0660) and `/pricing-api` +
  `/pricing-api/*` (a few hours on 2026-10-02).
- Every other `/api/*` path has its own function (`api-hub-redirect.ts`, task
  0670). The routes the Prices portal had while it lived at `/api/` (until
  task 0608: `docs`, `dashboard`, `login`, `quick-start`, `privacy-policy`,
  `openapi.json`) answer `301` to the same path under `/api/prices-api`, query
  string kept; anything else answers `302` to the hub at `/api/` (not a
  `301`, which a browser keeps: an unknown path can be the next portal's).
  `api-path-redirect.ts` still strips `/api` too, for the minutes of a deploy
  in which the distribution has not moved `/api/*` to the new function.
- since task 0680, `apiHub` in `envs/<env>.json` hands `/api/` to the separate
  API hub app (`sorobanscan-api-portal`), in two stages. Its fields:
  `{backendHostParameter, originSecretName, originSecretRevision, pages}`. The
  bullets above on the `/api` behaviors describe the stack with it unset, which
  is what production and testnet build until a setting is added:
  - `apiHub` set, `pages: false`: the same, plus `/api/hub/*`, the hub's
    backend, a Lambda function URL over HTTPS only. Its host is not in git:
    `backendHostParameter` names the SSM String parameter the hub's own stack
    writes (`/sorobanscan-hub/production/backend-host`, same account and
    region), which the stack reads as a template parameter of type
    `AWS::SSM::Parameter::Value<String>` on every deploy. This repo and the
    hub's are public, and a call straight to the function URL would skip
    CloudFront and use up the backend's reserved concurrency. The parameter
    must exist before the first deploy with `apiHub`; a new host takes a
    Delivery deploy, which `cdk diff` (comparing templates) does not show, and
    with `apiHub` set the CDK CLI never skips Delivery as unchanged
    ([`docs/deployment.md`](../../deployment.md)). Nothing is
    cached, every method is allowed, and cookies, the query string and the
    headers `Origin`, `Content-Type`, `Accept` and `X-Hub-Viewer-Ip` are
    forwarded. CloudFront adds `X-Hub-Origin-Secret` (the `current` field of the
    Secrets Manager secret `originSecretName`, a dynamic reference that
    CloudFormation reads again whenever it updates the distribution, for any
    reason; `originSecretRevision`, sent as `X-Hub-Origin-Revision`, is raised
    after the value changes to force that) so the backend can refuse a call
    that did not come through here. A viewer-request function (`api-hub-backend-headers.ts`) writes the
    client's address from `event.viewer.ip` into `X-Hub-Viewer-Ip` and drops a
    viewer's own secret and revision headers. The behavior sits before
    `/api/*`; no page changes and nothing links to it.
  - `pages: true` (the start): the hub's bundle, in the same bucket under
    `api/`, serves the pages. `/api`, `/api/*`, `/api/prices-api` and
    `/api/prices-api/*` run one function (`api-hub-routing.ts`): the old host's
    `301`; bare `/api`, `/api/prices-api` and `/api/x402-facilitator` get
    their trailing slash; for `/api/`, `login`, `dashboard`, `quick-start`,
    `docs`, `privacy-policy`, `prices-api` and `x402-facilitator` (the x402
    Facilitator's landing page, part of the hub's bundle since 2026-11-23) a
    path with a `.` in its last segment is the bundle's file and
    any other is rewritten to `/api/index.html`; `openapi.json` is a `301` to
    `/api/prices-api/openapi.json`, and `/api/docs/x402/openapi.json` one to
    the document the x402 Facilitator serves,
    `https://x402-facilitator.sorobanscan.com/openapi.json`; any other first
    segment is a `302` to `/api/`. The two Prices behaviors add `X-Robots-Tag: noindex`.
    `/api/assets/*` is the bundle's hashed files with the long cache of the
    explorer's own `/assets/*`; `/api/hub/*` is as above. No longer applying:
    the x402 portal's two behaviors and function (`/api/x402-facilitator*` is
    the hub's page now, from its bundle, not from the bucket's
    `api/x402-facilitator/` prefix), so `enableX402PortalBasicAuth` gates
    nothing; the
    Prices portal's `api-spa-routing.ts` function, so `enableApiSpaBasicAuth`
    gates nothing; `api-hub-redirect.ts`; and `/api/` as a route of the main
    SPA. `pages: true` is refused together with `pricesPortalOnLegacyHost` or
    `enableBasicAuth`, and `apiHub` with `enableOriginSecretLock` (behind
    Cloudflare `event.viewer.ip` is Cloudflare's address, so the hub's request
    limit would count everybody behind one edge as one client).
    Setting `pages` back to `false` is the way back. The behaviors are built in
    `stacks/api-hub-behaviors.ts` (with the pages) and
    `stacks/api-portal-behaviors.ts` (without).
- since task 0576, writes standard (access) logs for every request, explorer
  and portal alike, to `${envName}-soroban-explorer-cf-logs`: path, status,
  referrer, user agent and viewer IP, never cookies. Objects expire after 30
  days, because the lines carry viewer IPs and the Prices portal's privacy
  policy keeps technical logs for up to 30 days. It is the only complete
  record of traffic to the portal. Since Prices task 0316 (2026-09-29)
  that SPA also loads GA4 through the explorer's GTM, but GA counts only
  visitors who consent. The logs count page loads, not in-app navigation.
  The bucket is `ObjectWriter`-owned because
  legacy standard logging delivers through ACLs.

**Swagger UI**

- served directly from the API (utoipa-swagger-ui `/api-docs` endpoint)
- no separate S3 bucket or CloudFront distribution needed

### 5.5 Operational Components

**Secrets Manager**

- stores per-service mTLS client cert bundles (`{cert, key, ca}`) for
  AWS workloads (the Lambdas) authenticating to the Hetzner-hosted
  ClickHouse; the ECS Galexie task definition still references a
  `galexie-production` bundle it never uses. Secrets live under
  `${mtlsSecretNamePrefix}/<cn>`
  (e.g. `soroban/production/mtls/lambda-api-production`).
- stores the API Lambda's key for the x402 facilitator under
  `soroban/<env>/x402/api-key`, created by hand: the Lambda reads it at
  cold start through the same extension as its mTLS bundle, and starts without
  it. A new value needs no deploy, but a warm instance keeps the old key until
  it is replaced
- stores any other non-browser integration secrets

**CloudWatch + X-Ray**

- provide logs, metrics, dashboards, alarms, and distributed tracing

**GitHub Actions -> AWS CDK**

- provide the infrastructure deployment pipeline
- are the documented mechanism for infrastructure-as-code rollout

### 5.6 Production ClickHouse on Hetzner (task 0216)

The local-development ClickHouse pilot described in §5.2 is graduated
to a production deployment on a Hetzner-hosted dedicated server.
Hetzner hosts the data plane and production Galexie (§5.1); the
application API remains on AWS.

As part of this migration, the AWS-side topology is restructured:
Lambda functions are moved out of the VPC and the ECS Galexie service
sits in a public subnet, eliminating the NAT Gateway; production
Galexie itself runs on this box (§5.1), with that service at zero
tasks. Authentication between AWS-side workloads and the Hetzner-
hosted database is based on cryptographic identity (mutual TLS).

DNS for the Hetzner endpoint, `ch.sorobanscan.com`, is a DNS-only
Cloudflare A record in soroban-infrastructure (`cloudflare/clickhouse.tf`)
that points directly at the dedicated server's public IPv4. It must stay
DNS-only: Cloudflare's proxy would terminate TLS, so the client certificate
would never reach Caddy. (Until task 0665 the name was
`ch.sorobanscan.rumblefish.dev`, a Route 53 record from a CDK
`HetznerDnsStack`.) The same hostname is the target of
the Let's Encrypt HTTP-01 challenge that Caddy on the box uses to
obtain its TLS certificate, so this record must exist before the
Hetzner stack can serve traffic.

High-level decisions are recorded in the
[task 0216 notes](../../../lore/1-tasks/active/0216_RESEARCH_hetzner-clickhouse-deploy/notes/S-decisions.md).

**Per-service identity and RBAC.** Within the Hetzner stack,
ClickHouse exposes per-service users (one per Lambda / Galexie /
dev consumer class) bound to capability-scoped profiles
(`read_only`, `write_no_ddl`, `migration_full`, …) and quotas
(task 0240). Caddy verifies the mTLS client cert and maps the
verified CN to the ClickHouse user it forwards as
`X-ClickHouse-User`; the cert is the credential, the CH user is
`<no_password/>` restricted to the compose bridge subnet. The
host-side admin user (`default`, used by the init sidecar and
backup script) keeps its password and is reachable only from
loopback. See
[`docs/architecture/security/clickhouse-rbac.md`](../security/clickhouse-rbac.md)
for the per-service user matrix, the CN→user mapping mechanism,
and known limitations (notably quota enforcement gap on the
proxy-trust path).

**Cert distribution AWS → Hetzner (task 0239).** Each AWS-side
workload that talks to Hetzner CH has a dedicated mTLS bundle
(`{cert, key, ca}` JSON) in AWS Secrets Manager under
`${mtlsSecretNamePrefix}/<cn>`. CN naming follows
`<service>-<environment>` (e.g. `lambda-api-production`,
`galexie-production`). Secrets are issued by
`infra-hetzner/ca/issue-client-cert.sh` on the operator laptop
(Linux-only, CA key fetched from AWS Secrets Manager,
`soroban/production/ca/key`, onto `/dev/shm`), then uploaded via
`aws secretsmanager create-secret` and registered on the box by
appending the CN to `CLICKHOUSE_CN_USER_MAP` in the operator env secret
(`soroban/production/operator/env`) and replaying
`ansible-playbook --tags app` (procedures:
[`docs/runbooks/internal-ca-and-certificates.md`](../../runbooks/internal-ca-and-certificates.md)). Lambdas read their bundle via
the AWS-managed "Parameters and Secrets Lambda Extension" layer
(in-memory cache at `http://localhost:2773`); the ECS Galexie task
definition injects its bundle natively (per-field env vars
materialised to PEM files at container startup), though Galexie never
queries ClickHouse. Production Galexie on the box holds no bundle. Its
own certificate, `galexie-box-production`, is signed by the same CA
from a CSR whose key is generated on the box (the `galexie` Ansible
role fetches the CSR and stops; once the CA holder has signed it, a
second `--tags galexie` run installs the certificate); it serves
IAM Roles Anywhere only (§5.1) and needs no entry in
`CLICKHOUSE_CN_USER_MAP`. The indexer's `indexer-box-production` is made
the same way by the `ingestion` role (task 0692), for the same use, and so is
the enrichment worker's `enrichment-box-production` (task 0695).

**Relationship to the AWS sections above:** §§3–5.5 describe the
current topology, including production Galexie on `ch-prod-01`.
Post-CH-migration, the AWS-hosted database is decommissioned, Lambdas
exit their VPC, the ECS Galexie service sits in a public subnet at
zero tasks (the rollback path), and the NAT Gateway is removed. A
separate, future ADR records this architectural realignment in which
the Hetzner-hosted ClickHouse becomes the production data plane.

**Region change.** As part of the same realignment, the AWS-side
production deployment moves from `us-east-1` to `eu-central-1`
(task 0239). Task 0249 destroys the entire `us-east-1` footprint
(staging in full + `Explorer-Cicd`; no production stacks ever
deployed there) so the new region starts greenfield, avoiding
cross-region cost overlap on NAT Gateway and RDS. Two AWS resources
must remain in `us-east-1` regardless of the production region:
the `CDKToolkit` bootstrap stack and the ACM certificate that backs
the CloudFront viewer-side TLS (a hard CloudFront requirement —
viewer certificates must live in `us-east-1`). Route 53 hosted
zones are global and are unaffected by the region change; only the
records inside them are recreated as the new stacks come up in
`eu-central-1`.

## 6. Networking and Security Boundary

### 6.1 Network Shape

Post-task-0239 the AWS-side runtime is intentionally stateless and
minimal. Network shape:

- **CloudFront, API Gateway** — public ingress layer (CloudFront viewer
  cert in `us-east-1`, API Gateway regional cert in `eu-central-1`).
  The AWS WAF layer that used to sit here is gone; edge protection is
  Cloudflare on the API only, with the origin locked to it —
  [ADR 0048](../../../lore/2-adrs/0048_cloudflare-edge-over-aws-waf.md),
  tasks 0277 and 0302.
- **Application Lambdas (API, Ledger Processor, type-1 enrichment
  worker)** — run OUTSIDE the VPC. Egress via AWS-managed Lambda pool.
  Identity to Hetzner CH is asserted by mTLS (no IP pinning, no VPC
  walls).
- **Galexie (production)** — on `ch-prod-01`, outside AWS, on its own
  Docker network (`172.31.201.0/28`) with no route to ClickHouse.
  Reaches the Stellar peer overlay and the ledger-data S3 bucket over
  the box's public IPv4; its IAM role accepts S3 calls only from that
  address (§5.1).
- **ECS Fargate Galexie** — public subnet, per-task public IPv4
  (`assignPublicIp: ENABLED`), reaching the peer overlay and S3 via
  the Internet Gateway; kept at zero tasks in production.

The data plane is intentionally out of AWS — Hetzner-hosted
ClickHouse is the production source of truth (see §5.6). VPC
isolation no longer protects "the database" because there is no
AWS-side database.

### 6.2 Secret Handling

Credential handling is centralised in AWS Secrets Manager.

Stored material:

- per-service mTLS client cert bundles (`{cert, key, ca}`) for AWS
  workloads authenticating to the Hetzner-hosted ClickHouse (see §5.6)
- any other non-browser integration secrets or keys

Production Galexie's AWS credential is not stored there: it is an IAM
Roles Anywhere private key generated on `ch-prod-01` (root, `0600`) that
never leaves the box, exchanged for sessions of at most 12 h (§5.1). The
indexer's identity on the box (`/etc/indexer-box`, task 0692) is the same
kind, and so is the enrichment worker's (`/etc/enrichment-box`, task 0695).

Browser-delivered frontend bundles do not contain API keys or other shared secrets.

Production transport and storage hardening baselines:

- CloudFront and API Gateway serve public traffic over HTTPS/TLS
- production S3 buckets use server-side encryption at rest; the
  `stellar-ledger-data` ledger bucket uses SSE-S3 (AES256) — its contents are
  public on-chain XDR, so KMS would only add per-object request cost on the
  high-volume ingest path (one Put per ledger + one Get per processor run)
  without buying confidentiality (task 0278)
- AWS → Hetzner ClickHouse connections require mTLS (cert-pinned at
  the CA from `infra-hetzner/ca/`); Caddy on the box terminates TLS
  and enforces the CN allowlist before forwarding to ClickHouse over
  the compose bridge subnet
- ClickHouse-on-Hetzner storage encryption is handled at the host
  level (per task 0216 — see Hetzner stack docs); AWS-side storage
  hardening no longer covers the analytics data plane

The architecture does not imply storing runtime secrets in source control, Lambda code, or
container images.

### 6.3 Public Exposure Rules

The infrastructure should keep public exposure narrow.

Publicly exposed surfaces are:

- CloudFront-hosted frontend delivery
- API Gateway-hosted REST API
- public DNS routing via Route 53
- API documentation served from utoipa-swagger-ui `/api-docs` endpoint

Protection on those surfaces is API Gateway throttling plus, on the API only, the
Cloudflare edge with the origin locked to it via a secret request header. API keys,
if issued, are for trusted automation or partner use cases and are never required
by the browser application; partner `x-api-key` callers egress through the proxied
hostname. `ch.sorobanscan` stays DNS-only (mTLS + ACME).

> **AWS WAF is not part of this picture** — both WebACLs were dropped
> ([ADR 0048](../../../lore/2-adrs/0048_cloudflare-edge-over-aws-waf.md), task
> 0302). The frontend distribution has no edge filtering; see § 5.4 for why that is
> the accepted end state rather than an open gap.

Non-public components should remain directly unreachable to external users.

### 6.4 External Dependency Boundary

External runtime dependencies are limited to read-only canonical Stellar data sources:

- Stellar network peers — live data feed for Galexie (ingest-time)
- Stellar public history archives — one-time backfill feed for the local
  `backfill-runner` or `backfill-bench` CLI run from a developer workstation per
  [ADR 0010](../../../lore/2-adrs/0010_local-backfill-over-fargate.md)
  (no Fargate task in production topology)
- Stellar public ledger archive — read-time XDR fetch for E3 / E14 at the API
  layer per [ADR 0029](../../../lore/2-adrs/0029_abandon-parsed-artifacts-read-time-xdr-fetch.md)

No other external API is required. Horizon, Soroban RPC, and third-party
indexers are explicitly not in the trust boundary. Docker Hub, Horizon's root
document and the crates.io listing of `soroban-env-common` are read by the Galexie
protocol watch (§8.2) only, for an alarm; no data path depends on them. Docker
Hub is also where `ch-prod-01` pulls the Galexie image from at deploy, by
digest (§5.1).

## 7. Environments and Scalability

### 7.1 Environment Model

Current environments (post-task-0249):

- **Development** — local ClickHouse via `docker-compose.yml` for developer and CI
  workflows. Postgres is gone: no `postgres` service in the compose file, and sqlx was
  removed from the codebase in task 0244.
- **Production** — mainnet data; AWS workloads in `eu-central-1`
  (Lambdas out-of-VPC) reaching the Hetzner-hosted ClickHouse data
  plane over mTLS; Galexie on the same Hetzner box, writing the ledger
  bucket with IAM Roles Anywhere credentials (the ECS Galexie service
  in the public subnet at zero tasks).
- **Testnet** (task 0553, ADR 0052) — the same code against Stellar
  Testnet, `Explorer-testnet-*` stacks from `envs/testnet.json`. No Galexie,
  ledger bucket or VPC: the indexer reads SDF's public data lake and paces
  itself, one delayed SQS message per ledger it expects, with a
  once-a-minute Scheduler keepalive. Data in a `testnet` database on the same
  ClickHouse box, under its own users and quotas.

AWS-side staging was retired by task 0249 and is not redeployed in
`eu-central-1`; testnet takes its functional role. It is not a performance
tier — its data is a fraction of mainnet's — so performance is still
validated against production (canary / smoke runs on cert-restricted
endpoints).

### 7.2 Scaling Model

The source design documents scaling by component rather than a single platform-wide
mechanism.

Current expectations:

- API Lambda scales on demand, up to the documented concurrency tier
- Ledger Processor Lambda scales per S3-triggered ledger file
- CloudFront scales automatically
- ClickHouse scaling is vertical for the foreseeable future
  (single-box Hetzner deploy per task 0216); replication / sharding
  decisions are deferred to a future ADR if/when query load demands it

### 7.3 Availability Progression

High availability is staged rather than assumed at launch.

Documented progression:

- AWS side: single AZ in `eu-central-1a` for the public subnet of the
  ECS Galexie service (zero tasks in production).
  Lambdas are AZ-agnostic (out-of-VPC, AWS-managed pool).
- Data plane: single Hetzner box on RAID 1 + Borg backups to a
  Storage Box; replication / multi-region HA deferred until SLA
  requires it.
- Ledger export: production Galexie shares that box, so losing it
  stops the export too. The fallback is the ECS service
  (`galexieDesiredCount: 1`), exporting again after 25–62 min.

This is important because the infrastructure doc should not imply higher availability than
what the source design currently commits to.

### 7.4 Production Limits and Protections

Post-task-0249 there is only a production AWS environment. Profile:

- public-internet availability with API throttling sized for anonymous
  browser traffic, and Cloudflare edge protection on the API hostname
- response caching and Lambda concurrency tuned for real public demand
- longer operational retention for logs, traces, and replay-relevant
  artifacts; production replay artifacts in `stellar-ledger-data`
  are kept for 30 days (§5.2)
- SSE-S3 (AES256) encryption for the `stellar-ledger-data` S3 bucket
  (public XDR — no KMS, to avoid per-object KMS request cost, task 0278);
  KMS-backed encryption for ECR (Galexie images); CloudFront + API
  Gateway serve over HTTPS/TLS; AWS → Hetzner CH connections enforce
  mTLS at the Caddy layer on the box
- ClickHouse-on-Hetzner: Borg-encrypted backups to BX21 Storage Box,
  RAID 1 on the box, password rotation policy in
  `infra-hetzner/README.md`
- full paging and SLA-oriented alert thresholds

Exact values live in `infra/envs/production.json`.

## 8. Observability and Operations

### 8.1 Monitoring Surface

The infrastructure design already defines a monitoring baseline.

CloudWatch dashboards should expose at least:

- Galexie S3 file freshness
- Ledger Processor duration
- Ledger Processor error rate
- API latency across p50/p95/p99
- highest indexed ledger sequence versus network tip

ClickHouse server-side metrics (CPU, memory, query latency, merge
backpressure) live on the Hetzner box itself via CH's native
Prometheus endpoint (`config.d/prometheus.xml`; port 9363 on every
interface inside the container, reachable from the Compose network, not
published on the host) and `system.metric_log` — they are NOT mirrored
to CloudWatch. Nothing scrapes the endpoint yet: per
[ADR 0062](../../../lore/2-adrs/0062_two-alarm-engines-by-where-a-signal-starts.md)
it waits for a task that needs those metrics, and that task makes the
monitoring VM's agent on ch-prod-01 scrape it (§8.2).

The server's own log tables keep 30 days (task 0563,
`config.d/system-logs.xml`): `metric_log`, `asynchronous_metric_log`,
`query_log`, `part_log`, `trace_log`, and `text_log` at `information` and
above (`processors_profile_log` has 30 days from ClickHouse's own config;
`query_metric_log` is left unbounded). Since nothing scrapes or ships them,
server history older than that exists nowhere. Debug detail lives only in the
rotated file log under `/srv/clickhouse-logs`, a few days deep.

### 8.2 Alerting Surface

**Two engines, chosen by where a signal starts**
([ADR 0062](../../../lore/2-adrs/0062_two-alarm-engines-by-where-a-signal-starts.md),
amending rule 1 of ADR 0054). Each signal has exactly one:

| Where the signal starts                                                               | Engine and path                                                                                                                                                            | Examples                                                                                          |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| AWS: a metric an AWS resource emits, or one our Lambdas measure as part of their work | CloudWatch, SNS -> Chatbot -> Slack; thresholds in `CloudWatchStack`                                                                                                       | every alarm listed below                                                                          |
| The Hetzner host, or ClickHouse's own metrics                                         | Prometheus and Alertmanager on the monitoring VM `monitoring-hel1-01` (soroban-infrastructure `monitoring/`), Slack; dashboards in Grafana at `monitoring.sorobanscan.com` | ch-prod-01's root disk and memory (`x402-disk-root`, `x402-memory`); a pending reboot (task 0237) |

- **The explorer adds no agent or rule on the host.** The VM's one writer is
  stellar-x402's Prometheus agent on ch-prod-01, which owns the host's
  metrics; a host fact the explorer needs becomes a row in x402's host probe
  and rules. Galexie, the explorer's one workload there (§5.1), is watched
  from CloudWatch by the ingestion stall alarm and the protocol watch below
  ([ADR 0062](../../../lore/2-adrs/0062_two-alarm-engines-by-where-a-signal-starts.md),
  amendment 2026-12-11).
- **Exception: a fact that must page when the VM can't** (a dead VM, a
  whole-Hetzner outage) goes to CloudWatch — a fact ClickHouse serves over
  SQL through an mTLS Lambda, a host fact through x402's CloudWatch agent on
  ch-prod-01. Neither route is built until a fact needs it.
- **No signal goes through both**, unless it already has an alarm on each side
  for its own reason: ClickHouse's disk is `prices-production-ch-disk-free` in
  stellar-prices-api's CloudWatch and `x402-disk-root` in Prometheus.

**One path per engine, five rules.** No component notifies anyone directly,
and no other notifier (a webhook, an email relay, a cron that posts) is added
for any signal. Rules 2–5 govern both engines; the list below is CloudWatch's,
including alarms added later — see [ADR 0054](../../../lore/2-adrs/0054_one-alarm-engine-and-three-rules-for-alarms.md)
for why each was adopted and what it cost:

1. **CloudWatch is the engine for AWS-side signals, SNS -> Chatbot -> Slack is the path.**
   Components emit metrics; they do not notify. Thresholds, suppression and
   routing are declared together so they can be reviewed as a set. Every
   alarm's description is written for the person it wakes: what is happening,
   and where the runbook is.
2. **Alarm on change, not on level**, wherever the condition can persist —
   CloudWatch pages on transition, so a latched level alarm is silent from its
   second minute. One carve-out: a level alarm is correct where policy forces
   the steady state to zero (the DLQs, the 5xx count), because it can be
   drained and re-armed.
3. **Absence is `breaching` only where nothing else witnesses the same thing.**
   The ingestion stall alarm uses it, where "no ledger was indexed" has no
   other witness; so does the Galexie protocol watch, where a function that
   stopped running has none.
4. **A page caused by planned work the operator just performed is cheap.**
   Pauses are not machine-readable; one knowing page per pause is the accepted
   design rather than a suppression mechanism.
5. **The delivery path is verified on every change to it, before the change is
   called done** — a deploy of the alarm stack is not finished until one
   message has travelled the whole chain and been seen in the channel. This
   rule exists because a topic-policy change once revoked CloudWatch's right
   to publish and every alarm went mute for nine days while evaluating and
   transitioning perfectly. Reading the policy declared it fixed twice; only
   sending something found it.

The deployed alarms (production; authoritative definitions in
`infra/src/lib/stacks/cloudwatch-stack.ts`, `ingestion-alarms.ts` and
`enrichment-alarms.ts`):

- Ingestion stall — the newest indexed ledger over 60 s old for 3 minutes
  (custom `IngestionLagSeconds`, an EMF line from the indexer Lambda, task 0673; the `serve` binary sends it with `PutMetricData`, task 0693), missing data treated as breaching. The one
  ingestion alarm in both environments (task 0674): it sees Galexie stopping
  (a full disk or memory included, tasks 0673 and 0674),
  the indexer paused or failing and a ledger missing on S3. The doorbell-rate
  and backlog-age widgets say which side stalled
- Galexie protocol watch — a scheduled Lambda (every 3 h) reads the
  captive-core version of the image in the ECS Galexie service's task
  definition (from its ECR image config; production Galexie on `ch-prod-01`
  is pinned to the same digest in `docker-compose.galexie.yml`, and a bump
  changes both) and of the newest `stellar/stellar-galexie` image on Docker
  Hub; it throws when Docker Hub's core major is newer than ours, or when it
  cannot read either. The same run compares the indexer's `STELLAR_XDR_MAJOR`
  (set from `Cargo.toml` by the Compute stack) with the protocol Horizon says
  core supports, and throws when a `soroban-env-host` built on that
  protocol's `stellar-xdr` is on crates.io — the two move together through
  `contract-executor` (task 0646). Alarm when both runs of a 6 h period fail (the function's
  `Errors`), missing data breaching. Pages when the Galexie or the crate for
  the next protocol is out, before the pubnet vote (task 0610); runbook
  [`docs/runbooks/galexie-protocol-watch.md`](../../runbooks/galexie-protocol-watch.md)
- Indexer ClickHouse write failures — **any** post-retry hard-failure log line
  in 5 min (zero tolerance; a matching line means the whole in-band retry
  envelope was exhausted)
- Ledger Processor DLQ depth above 0
- Type-1 enrichment DLQ depth above 0
- Enrichment worker errors — any Lambda `Errors` in 5 minutes (task 0672);
  quiet since the worker moved to `ch-prod-01` (2026-12-21), where the DLQ
  and stall alarms stand in for it
- Enrichment stall — the oldest message in the enrichment queue over 30 minutes
  old (task 0695), in both environments: on production since 2026-12-21, on
  testnet with its next laptop deploy. It reads the queue, so it sees a worker that
  stopped wherever it runs, the Lambda or `ch-prod-01`
- API Gateway 5xx — **any single** 5xx in a 5-minute window (zero tolerance;
  the response to a page is to fix the class, not to raise a threshold — see
  [`docs/runbooks/api-5xx.md`](../../runbooks/api-5xx.md))
- Origin-lock canary (flag-gated, off until the Cloudflare cutover) — a direct
  origin answering instead of 403

These values are the production baseline. ClickHouse-side alerts are
not here: the host's disk and memory alarm on the monitoring VM (table
above), and ClickHouse's own metrics (query backpressure, merge stalls)
have no alarm until a task needs one (§8.1).

### 8.3 Recovery Assumptions

The source design documents specific operational recovery assumptions:

- Galexie is checkpoint-aware and resumes from the last exported ledger on restart
- Lambda retries S3-triggered processing automatically
- failed ledger files remain in S3 and can be replayed by re-triggering the Lambda
- schema migrations run before new Lambda code deployment in the CI/CD pipeline
- protocol upgrades are handled by bumping the pinned `stellar-xdr` Rust crate
  (per [ADR 0004](../../../lore/2-adrs/0004_rust-only-xdr-parsing.md)) together
  with `soroban-env-host` in `crates/contract-executor`, which pins it exactly,
  **and** the
  pinned Galexie image, whose captive core is tied to a protocol and stops
  exporting to S3 without erroring if it is left behind — the Galexie
  protocol watch (§8.2) pages when the new image or crate is out; the frontend consumes
  typed API responses via OpenAPI-generated TS client (task 0096).

These assumptions connect runtime infrastructure directly to safe ingestion operations.

## 9. Delivery Model and Workspace Boundary

### 9.1 Infrastructure as Code Boundary

The documented infrastructure direction is AWS CDK written in TypeScript.

Within the current workspace structure, that boundary maps to:

- `infra` for infrastructure definitions
- application packages under `crates/*` and `web` as runtime artifacts deployed by the infrastructure

The infrastructure doc should therefore be read as the target design input for the future
CDK stack, not as a claim that the full stack already exists in the repository.

### 9.2 CI/CD Model

The source design defined the delivery path as GitHub Actions → `cdk deploy`, with
environment parity across staging and production.

**That is not what happens.** Read
[`docs/deployment.md`](../../deployment.md) before acting on this section:

- there is **no staging environment**, so there is no parity to maintain
- there is **no CI-driven deploy** — `cdk deploy` is run **manually from an operator
  laptop**, and the `staging` CI path is dead (`.github/workflows/deploy-staging.yml`
  references `bin/staging.js` and `envs/staging.json`, neither of which exists;
  removal is pending in PR #338)

GitHub Actions still runs build, test and lint. It does not deploy. Treat infrastructure
rollout as a manual operations process until a production deploy workflow lands
(task 0103).

### 9.3 Public-Repo Configuration Model

Because the repository is public, infrastructure configuration must be split between
non-secret config committed to git and secrets resolved outside the repository.

Safe-to-commit infrastructure config includes:

- environment names, AWS region, and account/stack identifiers
- instance classes, cache sizes, retention periods, and scaling thresholds
- public domain names and routing structure
- feature flags and non-sensitive deployment toggles
- secret references such as parameter names, secret names, or ARNs, but not secret values

The repository should not contain:

- database passwords, staging web passwords, API keys, webhook secrets, or private keys
- `.env.prod`, `.env.staging`, or similar files containing real secret values
- copied secret payloads inside CDK context files, TypeScript constants, or GitHub workflow
  YAML

Expected secure configuration model:

- non-secret environment config lives in `infra/config/*`
- real secret values live in AWS Secrets Manager or SSM Parameter Store SecureString
- CDK consumes secret references, not hard-coded secret values
- runtime workloads (Lambda, ECS) read only the specific secrets they need through IAM
- the mTLS client certificate and key that AWS presents to Caddy live in Secrets Manager
  and are read at Lambda cold start through the Secrets Manager extension
- production Galexie's only secret, its IAM Roles Anywhere private key, is generated on
  `ch-prod-01` and never leaves it (§6.2); it is in neither the repository nor Secrets
  Manager

### 9.4 CI/CD Credentials and Deployment Access

For a public repository, CI/CD authentication should avoid long-lived AWS credentials stored
in GitHub secrets.

Preferred model:

- GitHub Actions uses OIDC to assume AWS roles at deploy time
- staging and production use separate AWS roles and separate environment protections
- IAM permissions remain least-privilege and environment-scoped
- deployment workflows may know which secret to reference, but not embed the secret value

This keeps the public repository redeployable without turning the repository itself into a
secret distribution channel.

### 9.5 Open-Source Redeployability

The main design explicitly assumes the full stack can be redeployed by third parties.

That means the infrastructure design should remain:

- self-contained
- AWS-account reproducible
- free of hidden dependency on internal-only external services for core runtime behavior

Live ledger export is the one part `cdk deploy` alone does not bring up in production's
shape: with production's `galexieDesiredCount: 0` the ECS Galexie service runs nothing.
A third party either sets `galexieDesiredCount: 1` and exports on ECS Fargate, or, as
production does, runs Galexie on a Linux host with the Ansible role `galexie`, which
needs the `GalexieBox` stack (IAM Roles Anywhere, anchored on `infra-hetzner/ca/ca.crt`),
a client certificate signed by that CA, and `aws_signing_helper` on the host (§5.1).

### 9.6 Current Workspace State

The repository currently documents the intended infrastructure shape and reserves
`infra` as the infrastructure boundary, but does not yet contain the final deployed
runtime implementation.

That is expected. This document should serve as the detailed reference for future
infrastructure implementation planning, while
[`technical-design-general-overview.md`](../technical-design-general-overview.md) remains
the primary source of truth.
