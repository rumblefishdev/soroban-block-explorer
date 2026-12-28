---
title: 'The worker in numbers: cost, what it reaches, the DLQ alarm, the alarms under serve'
type: research
status: mature
spawned_from: '0695'
spawns: []
tags: [enrichment, cost, alarms, ingestion]
links: []
history:
  - date: '2026-12-18'
    status: mature
    who: stkrolikiewicz
    note: 'Measured read-only on AWS (soroban-admin, eu-central-1) and production ClickHouse.'
---

# The worker in numbers

All figures are mainnet, the 30 days 2026-11-18 → 2026-12-18, read from
CloudWatch metrics and Logs Insights over the whole period (no sample).

## Cost of the Lambda

| What                             | 30 days                                       | Monthly cost              |
| -------------------------------- | --------------------------------------------- | ------------------------- |
| Invocations                      | 20,999 (batches), 0 `Errors`, 5,103 throttles | ~$0.004 (requests)        |
| Duration                         | 8,217 s at 256 MB arm64 → 2,054 GB-s          | ~$0.03                    |
| Memory used (REPORT lines)       | max 42 MiB, p99 41 MiB                        | —                         |
| Duration per invocation          | p99 1.9 s, max 11.0 s                         | —                         |
| Logs ingested                    | 33 MB (16 MB stored, 30-day retention)        | ~$0.02                    |
| SQS: 38,473 sent, 306,365 empty  | ~0.4 M requests with the ESM's pollers        | ~$0.15 past the free tier |
| X-Ray (one trace per invocation) | ~21k traces                                   | ~$0.10                    |
| **Total, mainnet worker**        |                                               | **~$0.3 a month**         |

0685's `R-cost-shares.md` estimated ~$1.6 for both networks; the mainnet
half measures lower. Moving saves almost nothing in money: the reason to move
is stage 2's, one place for ingestion, and ClickHouse reached on the box's own
network instead of over the internet with the `lambda-enrichment-production`
mTLS secret.

On the box `serve` makes one long poll at a time: at most ~130k empty
receives a month (three a minute) plus one receive and one delete per message
(~77k), fewer SQS requests than the ESM's ~306k.

## What it reaches outside

From the worker's log lines over the 30 days (28,025 non-INFO lines):

- **Soroban RPC** (`sorobanRpcUrls`: SDF, gateway.fm, Ankr, OnFinality):
  every `nft_token_uri` message simulates `token_uri()`. 22,193 messages ended
  in a permanent sentinel, nearly all `HostError: Error(WasmVm, MissingValue)`
  on two contracts (`9022210590485568139`, `1984468682991623596`).
- **SEP-1 hosts** (`https://<home_domain>/.well-known/stellar.toml`): 217
  permanent failures, 87 transient (all timeouts, 14 hosts).
- **IPFS gateways** (`ipfs.filebase.io`, then `gateway.pinata.cloud`): 28
  transient errors, all one CID on Pinata.
- **ClickHouse**: one INSERT per message (from the Lambda over the internet
  through Caddy; from the box over its own network).

Bytes cannot be measured: the Lambda runs outside a VPC, so there are no flow
logs. The bodies are capped (SEP-1 100 KB, metadata 256 KB), so 38.5k
messages bound it at ~10 GB a month; most messages end at an RPC error of a
few KB, so the real figure is far below. AWS egress at $0.09/GB is under $1
even at the bound; the box's traffic is included in its rent. Egress does not
decide this.

What changes is **where the calls come from**: one fixed box IP, shared with
ClickHouse, Galexie and the indexer, instead of Lambda's rotating AWS IPs. A
per-IP rate limit (Pinata's public gateway has one) now hits one address. And
the box has internal services the Lambda could not reach; `S-serve-as-built.md`
§ SSRF says why the worker's fetches do not reach them either.

## Why `production-enrichment-dlq-depth` is in ALARM since 2026-12-14

Read-only (alarm history, DLQ attributes, the worker's logs). The DLQ holds 2
messages; the alarm went to ALARM at 2026-12-14 22:08 UTC (OK before, since
2026-12-01).

Both are `sep1_assets` for `NGACT`, issuer id `4472357151638848508`
(`GACOGM2A…MUQG`), home domain `nesara-gesara.org`: two separate publishes of
the same key. Each was delivered 3 times between 21:58 and 22:05 UTC, and each
time `timeout fetching stellar.toml from nesara-gesara.org` (the 2 s request
timeout). A timeout is transient by design, so three deliveries in ~6 minutes
went to the DLQ. Not a database incident and not the move: the alarm
description's "dead-domain fetches sentinel instead of landing here" holds for
connect-level failures only; a host that accepts and never answers still
times out as transient. The same happened for 13 other hosts in the 30 days.

The issuer's latest `accounts` row now has no home domain (one older version
had it), and a local run on 2026-12-18 wrote a sentinel for this key. The
alarm stays latched until the DLQ is redriven or purged (`docs/runbooks/dlq.md`,
an AWS write, the operator's decision).

## Which alarms survive the move

- `production-enrichment-dlq-depth` — `AWS/SQS ApproximateNumberOfMessagesVisible`
  on the DLQ. The redrive (`maxReceiveCount` 3) is the queue's, not the
  consumer's, so it works the same under `serve`: a message `serve` does not
  delete comes back after 180 s and moves to the DLQ on its 3rd receive.
- `production-enrichment-worker-error-rate` — the Lambda's `Errors` metric
  (not a log metric filter). It goes quiet under `serve`, as
  `production-indexer-failures` does for the indexer. It caught crashes and
  timeouts, not per-message failures (those are `BatchItemFailures`, which
  never count as `Errors`): 0 in the 30 days.
- No metric filter reads the worker's log group (the only `MetricFilter` in
  CDK is the indexer's).

Nothing alarms on a worker that stopped consuming, under either runner. The
replacement that needs no code in the worker: `ApproximateAgeOfOldestMessage`
on `production-enrichment`. Over the 30 days its daily maximum peaked at 538 s
(a message on its third delivery), p99 19 s, so a threshold of 30 minutes
never fired.
