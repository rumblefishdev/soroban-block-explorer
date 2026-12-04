---
title: 'Ingestion today, after stage 1, after stage 2'
type: generation
status: developing
spawns: []
tags: [galexie, diagram]
links: []
history:
  - date: '2026-12-04'
    status: developing
    who: karolkow
    note: 'Diagrams of the three shapes'
---

# Ingestion today, after stage 1, after stage 2

## Today

```mermaid
flowchart TB
  NET((Stellar mainnet))
  subgraph AWS["AWS eu-central-1"]
    G["Galexie + stellar-core on ECS Fargate"]
    S3[("S3: one file per ledger")]
    SNS["SNS doorbell"]
    Q1["SQS explorer"] --> L1["Lambda: explorer indexer"]
    Q2["SQS prices"] --> L2["Lambda: prices ledger processor"]
    L3["Lambda: testnet indexer"]
    E["Lambda: enrichment worker"]
    API["Lambda: explorer API"]
  end
  LAKE[("Public data lake")]
  subgraph HZ["ch-prod-01"]
    CADDY["Caddy"] --> CH[("ClickHouse")]
    X["x402 facilitator"]
  end
  NET --> G --> S3 --> SNS
  SNS --> Q1
  SNS --> Q2
  S3 -. reads .-> L1
  S3 -. reads .-> L2
  LAKE -. testnet .-> L3
  LAKE -. transaction details .-> API
  L1 --> CADDY
  L2 --> CADDY
  L3 --> CADDY
  E --> CADDY
  API <--> CADDY
```

## Stage 1: Galexie on the box, everything else stays

```mermaid
flowchart TB
  NET((Stellar mainnet))
  subgraph HZ["ch-prod-01"]
    G["NEW: Galexie mainnet, own Docker network"]
    CADDY["Caddy"] --> CH[("ClickHouse")]
    X["x402 facilitator"]
  end
  subgraph AWS["AWS eu-central-1"]
    S3[("S3: one file per ledger, 30-day retention?")]
    SNS["SNS → SQS"]
    L1["Lambda: explorer indexer"]
    L2["Lambda: prices ledger processor"]
  end
  NET --> G
  G -- "file goes to AWS" --> S3 --> SNS
  SNS --> L1
  SNS --> L2
  L1 -- "rows come back" --> CADDY
  L2 --> CADDY
```

## Stage 2: files, indexers and enrichment on the box

```mermaid
flowchart TB
  NET((Stellar mainnet))
  subgraph HZ["ch-prod-01"]
    G["Galexie mainnet"]
    F[("NEW: S3-compatible store, ~30 days of files")]
    I1["MOVED: explorer indexer"]
    I2["MOVED: prices ledger processor"]
    E["MOVED: enrichment worker"]
    CH[("ClickHouse")]
    X["x402 facilitator"]
  end
  subgraph AWS["AWS eu-central-1"]
    GONE["REMOVED: ECS, S3 bucket, SNS, ingest SQS, indexing Lambdas"]
    API["Lambda: explorer API stays"]
  end
  LAKE[("Public data lake")]
  NET --> G --> F
  F --> I1 --> CH
  F --> I2 --> CH
  E --> CH
  API <--> CH
  LAKE -. transaction details, backfill .-> API
```
