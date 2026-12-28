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
    note: 'November 2026, measured 2026-12-04 (read-only). USD net of tax, with shares.'
---

# What each part of ingestion costs

USD per month, net of tax, and shares of the shared AWS account's net November
2026 bill of 274.85 USD (the account also bills another project, see 0449). Sources: Cost Explorer by
usage type; CloudWatch per Lambda function (GB-seconds, invocations) and per
SQS queue (messages sent, empty receives). Where a usage type is shared, the
split follows those metrics and is marked "estimate".

| Part                                                                                       | USD / month             | Share of the bill | How      |
| ------------------------------------------------------------------------------------------ | ----------------------- | ----------------- | -------- |
| Galexie on ECS (vCPU 67.0, memory 47.8, egress 25.7, ephemeral disk 7.6) + public IPv4 3.6 | 151.8                   | ~55%              | measured |
| S3 storage of raw ledger files                                                             | 12.9, +~2.15 each month | ~5%               | measured |
| Lambda egress of the indexers to ClickHouse                                                | ~8                      | ~3%               | estimate |
| X-Ray traces                                                                               | ~5.8                    | ~2%               | estimate |
| S3 requests (PUT, LIST 2.83; GET, HEAD 2.57)                                               | 5.4                     | ~2%               | measured |
| Testnet indexer (Lambda 1.4 + SQS 1.2)                                                     | 2.6                     | ~1%               | measured |
| Explorer mainnet indexer (Lambda 1.4 + SQS 1.1)                                            | 2.5                     | ~1%               | measured |
| prices ledger processor (Lambda 1.2 + SQS 1.1)                                             | 2.3                     | ~1%               | measured |
| Enrichment workers, both networks (Lambda 0.1 + SQS 0.8 + X-Ray ≤0.7)                      | ~1.6                    | ~0.6%             | estimate |
| **Everything above**                                                                       | **~193**                | **~70%**          |          |

What stays: API Lambdas, API Gateway cache, CloudWatch alarms and metrics,
Secrets Manager, DNS. Alarms and secrets that leave with these parts are not
counted.

## By stage

| Variant                               | USD / month saved | Share saved | Work (estimate)                       |
| ------------------------------------- | ----------------- | ----------- | ------------------------------------- |
| Galexie only                          | ~152              | ~55%        | 2–3 days                              |
| Galexie + 30-day file retention in S3 | ~162              | ~59%        | + ~2 h                                |
| Everything on the box                 | ~193              | ~70%        | 2–3 weeks, stellar-prices-api changes |

Of the ~11 points (~31 USD) stage 2 adds, X-Ray (~2) can be cut without a move and the
testnet indexer (~1) is deferred with testnet: ~8 points (~23 USD) are specific to stage 2.

## Rejected: indexers on the box, files left in S3

S3 bills egress for every file read from outside AWS. ~92 GB of files a month
(measured growth), read once by the explorer and ~6–7 times by the prices ledger
processor (its reconcile re-reads the minute still being filled), costs about
58–66 USD a month (21–24% of the bill; egress 0.09 USD/GB), far more than moving the indexers saves.
