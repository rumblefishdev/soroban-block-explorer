---
title: 'serve as built: the check on real ledgers, the decisions, what is left'
type: synthesis
status: mature
spawned_from: '0693'
tags: [indexer, serve, ingestion]
links:
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/803
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/814
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/821
history:
  - date: '2026-12-17'
    status: mature
    who: stkrolikiewicz
    note: 'Written after PR a) and PR b) merged.'
---

# serve as built

## Implementation Notes

- **PR a) #803:** `reconcile` moved to `handler/reconcile.rs`, no behaviour
  change.
- **PR b) #814, on `develop` through #821:** `src/bin/serve.rs` and
  `indexer::serve`. #814 was merged into #803's branch after that branch had
  been merged, so #821 carried the same commits to `develop`.
- **The read-only check.** `serve` read `production-stellar-ledger-data` with
  a read-only profile and wrote a local ClickHouse seeded from production.
  Sixteen per-ledger tables were compared with production by row count and a
  hash of every stored column:

  | Run                            | Ledgers               | Result |
  | ------------------------------ | --------------------- | ------ |
  | 1, with a `kill -9` mid-ledger | 65,983,001–65,985,000 | same   |
  | 2                              | 65,985,002–65,985,030 | same   |
  | 3                              | 65,985,052–65,985,077 | same   |
  | 4, with a SIGTERM mid-run      | 65,985,079–65,985,091 | same   |

- **What that check does not show.** One range of about three hours from
  2026-12-07. The 17 state tables were not compared. Every `PutMetricData`
  got `AccessDenied` and every SQS send failed (a dummy queue), so only their
  failure paths ran. `LEDGER_S3_ENDPOINT` with its own keys was not run.
- 52 tests in the crate's lib and bins (15 new).

## Design Decisions

### From Plan

1. **A loop around the same `reconcile()`**, polling for the next key.
2. **An endpoint override for the ledger store**, path-style.
3. **ClickHouse over plain HTTP**, without the Lambda's mTLS bundle.

### Emerged

4. **The lag metric goes out as per-minute statistic sets every 15 s**, not a
   datapoint per ledger. A process outside Lambda has no EMF. The alarm reads
   the maximum, which a statistic set keeps.
5. **A time limit per step, in `reconcile()`** (120 s for the cursor query,
   the HEAD, and each file). From review: no client limits a request, so one
   that never answered held a reconcile for ten minutes. It is in the shared
   code, so the Lambda has it too.
6. **SIGTERM finishes the current file.** From review: a file's enrichment
   candidates are published after its ledgers are stored, so a kill in between
   lost them. Only SIGKILL still can.
7. **The ledger store gets its own keys** (`LEDGER_S3_ACCESS_KEY_ID`,
   `LEDGER_S3_SECRET_ACCESS_KEY`) when an endpoint is set. From review: the
   box store has its own keys, and the AWS identity still signs SQS and
   CloudWatch.
8. **Every setting is required; none has a local default.** A fallback would
   write to the wrong place quietly.
9. **"Mainnet only" and "one runner" are not checked in code.** The cutover
   stops the Lambda first.

## Issues Encountered

- **#814 merged into its base branch.** Its base was #803's branch, already
  merged; GitHub showed "Merged" while `develop` had none of it. Fixed by
  #821. A stacked PR needs its base changed before the merge.

## From the reviews of #814: settled in PR c)

Fixed:

- **A missing AWS region** stops the start (`AWS region is not set`). Without
  one every SQS and CloudWatch call failed. The box's `aws-config` (0692)
  names no region, so the container (0694) must set `AWS_REGION`.
- **"Stubbed" enrichment publish**: step 6 of the pipeline overview and the
  comment in `reconcile.rs` now say both publishes are live.

Kept, and why:

- **A panic in `reconcile` logs no `indexer_failure` line.** Nothing would
  read it: the metric filter that counts that line reads only the Lambda's
  log group. The panic's message reaches the container's log on stderr, and
  the restart policy (0694) starts it again from the cursor.
- **A `PutMetricData` that timed out but arrived counts a minute twice.** The
  stall alarm reads the maximum, which a repeat does not change; only that
  minute's sample count and average grow.
- **One that CloudWatch always rejects blocks the later sends.** For two hours
  at most: the unsent minutes are capped at 120 (`MAX_UNSENT_MINUTES`), the
  oldest go first, so a rejected minute leaves as the oldest. In the meantime
  no lag arrives and the stall alarm pages, which is the right outcome when
  the metric cannot be sent. Every timestamp is this host's clock, and
  CloudWatch takes data two weeks back, so a datum rejected forever has no
  known cause.
- **`run()` and the lag sender loop have no unit test.** Each is a thin loop
  over tested parts (`pause_after`, `retry_pause`, `lag_datum`,
  `MinuteLag`); a test of the loop needs fake ClickHouse, S3 and CloudWatch
  clients. The read-only check ran `run()` over real ledgers with a kill and a
  SIGTERM; the first run on the box (0694) sends the lag for real.
- **The idle line is `debug` for the Lambda too.** Nothing reads it (no metric
  filter, runbook or query names it), and a Lambda invocation that stored
  nothing still shows as one with no `processing ledger` line. At `info`,
  `serve` would log it every second.
