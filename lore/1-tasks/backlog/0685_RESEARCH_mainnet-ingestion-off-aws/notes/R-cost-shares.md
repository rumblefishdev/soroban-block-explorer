---
title: 'What each part of ingestion costs, as a share of the AWS bill'
type: research
status: mature
spawns: []
tags: [galexie, cost]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: karolkow
    note: 'November 2026, measured 2026-12-04 (read-only). Absolute amounts kept out of the public repo.'
---

# What each part of ingestion costs

Shares of the shared AWS account's net November 2026 bill (the account also
bills another project, see 0449). Sources: Cost Explorer by
usage type; CloudWatch per Lambda function (GB-seconds, invocations) and per
SQS queue (messages sent, empty receives). Where a usage type is shared, the
split follows those metrics and is marked "estimate".

| Part                                                               | Share of the bill               | How      |
| ------------------------------------------------------------------ | ------------------------------- | -------- |
| Galexie on ECS (vCPU, memory, egress, ephemeral disk, public IPv4) | ~55%                            | measured |
| S3 storage of raw ledger files                                     | ~5%, rising ~0.8 points a month | measured |
| Lambda egress of the indexers to ClickHouse                        | ~3%                             | estimate |
| X-Ray traces                                                       | ~2%                             | estimate |
| S3 requests (PUT, LIST, GET, HEAD)                                 | ~2%                             | measured |
| Explorer mainnet indexer (Lambda + SQS)                            | ~1%                             | measured |
| Testnet indexer (Lambda + SQS)                                     | ~1%                             | measured |
| prices ledger processor (Lambda + SQS)                             | ~1%                             | measured |
| Enrichment workers, both networks                                  | ~0.6%                           | estimate |
| **Everything above**                                               | **~70%**                        |          |

What stays: API Lambdas, API Gateway cache, CloudWatch alarms and metrics,
Secrets Manager, DNS. Alarms and secrets that leave with these parts are not
counted.

## By stage

| Variant                               | Share saved | Work (estimate)                       |
| ------------------------------------- | ----------- | ------------------------------------- |
| Galexie only                          | ~55%        | 2–3 days                              |
| Galexie + 30-day file retention in S3 | ~59%        | + ~2 h                                |
| Everything on the box                 | ~70%        | 2–3 weeks, stellar-prices-api changes |

Of the ~11 points stage 2 adds, X-Ray (~2) can be cut without a move and the
testnet indexer (~1) is deferred with testnet: ~8 points are specific to stage 2.

## Rejected: indexers on the box, files left in S3

S3 bills egress for every file read from outside AWS. ~92 GB of files a month
(measured growth), read once by the explorer and ~6–7 times by the prices ledger
processor (its reconcile re-reads the minute still being filled), costs about
21–24% of today's bill, far more than moving the indexers saves.
