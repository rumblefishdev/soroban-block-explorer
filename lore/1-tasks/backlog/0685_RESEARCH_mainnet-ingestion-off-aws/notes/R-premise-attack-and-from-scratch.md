---
title: 'Independent review of the plan and a from-scratch design'
type: research
status: mature
spawns: []
tags: [galexie, review]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: karolkow
    note: 'Two independent reviews, 2026-12-03; points marked checked were verified'
---

# Independent review and from-scratch design

## Review findings

- Checked: ClickHouse service users are passwordless from 172.30.0.0/16
  (`crates/db-clickhouse/users.d/services.xml`), and the Docker default address
  pool on the box is the same range. stellar-core must run on a network
  ClickHouse does not trust.
- Checked: Galexie's Filesystem backend is unsafe for production (torn file).
- Checked: the prices ledger processor re-reads each ledger ~6–7 times.
- Testnet on the lake: 6,055,393 ledgers contiguous, p50 lag 3.9 s, six ~125 s
  spikes in 30 days. A testnet Galexie saves nothing and needs code: an empty own
  bucket is a no-op (`crates/indexer/src/handler/mod.rs`), a folder is refused
  (`main.rs`), `START` is hard-coded (`ingestion-stack.ts`), and each testnet
  reset needs a new bucket.
- `galexie-protocol-watch` reads ECS: move it first.
- Cutover: two exporters on the same bucket (conditional PUT), then ECS
  `desiredCount 0` kept as the rollback.
- Trial: one mainnet Galexie on the box, own network, ≤16 GiB, low CPU weight,
  persistent storage, scratch S3 prefix, 7 days.
- Refreshable views take 86% of query CPU; indexer insert p99 rises 8 → 36 ms
  while they run.

## From-scratch design

A fresh design from only the goal and where data is born: no running core at
all; the public lake is the log and each indexer pulls the next key; an own
Galexie only as a cold spare. Rejected for mainnet ingestion (no lake fallback,
see README). Its second best is Galexie per network → an object store → indexers
pulling the same keys, which is the stage 2 shape.

## Peers

- SDF's documented layout: Galexie → object store → many consumers (stage 1).
- stellar-rpc runs captive core in the same process as ingest
  (`rpcv1/ingest/service.go`), closest to stage 2.
