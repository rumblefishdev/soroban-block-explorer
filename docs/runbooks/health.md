# Health — how do I tell if it is broken?

The single entry point for "something looks wrong". It names every signal
and where it lives, so an investigation starts from a map instead of from
memory. Specialised procedures branch off it: [api-5xx.md](./api-5xx.md),
[dlq.md](./dlq.md), [costs.md](./costs.md), the pause procedure in
[deployment.md](../deployment.md), and the post-cutover watchlist in
[live-tail-cutover.md](./live-tail-cutover.md).

## The four sentences (what each surface is FOR)

These are the rules every signal below follows; a new signal that cannot
say which sentence it serves is a smell (ADR 0054 carries the alarm-side
rules).

1. **Logs answer WHY**, once something is known to be wrong. Variables
   belong in structured fields; detection never reads log text (the one
   metric filter keys on a structured field, CI-guarded).
2. **Metrics answer WHETHER.** Alarms read metrics only.
3. **The dashboard answers WHERE.** It carries what the alarms read, plus
   standing conditions deliberately left unalarmed.
4. **What pages is on the dashboard; what is on the dashboard comes from a
   metric; a metric exists because a component published it deliberately.**

## Coverage matrix (every cell DECIDED, not necessarily filled)

`✅` = exists and effective · `➖` = deliberately none, reason given ·
`🔜` = in code on this branch, live after the next deploy.

| Condition                                                                                                                                                                              | Alarm                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Metric                                   | Logs (WHY)                                                          | Dashboard                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Galexie stops writing ledgers                                                                                                                                                          | ✅ `ingestion-stall` (newest indexed ledger > 60 s for 3 min; BREACHING on silence; task 0674)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | custom `IngestionLagSeconds`             | ECS logs, 90 d                                                      | doorbell-rate widget (producer side)                                                       |
| Galexie disk fills                                                                                                                                                                     | ➖ no alarm (task 0673): a full disk stops the export and `ingestion-stall` pages; unlike an OOM the task is not replaced, fix by hand ("doorbells are at 0" below)                                                                                                                                                                                                                                                                                                                                                                                                                   | none (Container Insights off, task 0673) | ECS logs                                                            | ➖ measured 26.5-30.5% across 57 days, never past 40% - a flat line                        |
| A Galexie with a newer core is out, ours is not on it; or a `soroban-env-host` on the `stellar-xdr` of the protocol core supports is out and our indexer lacks it (next protocol vote) | 🔜 `galexie-protocol-watch` (Lambda Errors, both runs of a 6 h period failed; BREACHING - a watch that stopped running checks nothing)                                                                                                                                                                                                                                                                                                                                                                                                                                                | Lambda `Errors`                          | function log, 30 d: the reason (NEW CORE / BUMP / cannot determine) | ➖ the reason is a sentence, not a number; a custom metric was declined (tasks 0610, 0646) |
| Ledgers queued but not consumed (the 0454 gap)                                                                                                                                         | ✅ `ingestion-stall`, the same alarm (a planned pause pages once, knowingly; `ingestion-backlog-age` removed in 0674, it paged on healthy throttled doorbells)                                                                                                                                                                                                                                                                                                                                                                                                                        | custom `IngestionLagSeconds`             | indexer ERROR logs, full error detail                               | backlog-age widget (consumer side)                                                         |
| Indexer fails a CH write                                                                                                                                                               | ✅ `indexer-failures` (filter on `fields.alarm`, CI-guarded; 🔜 zero-tolerance — any single post-retry failure)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 2 custom metrics                         | `alarm="indexer_failure"` events with full error                    | 🔜 errors + indexer-failures widget                                                        |
| Ingest DLQ receives                                                                                                                                                                    | ✅ `ledger-processor-dlq-depth` (level; steady state zero; drain = purge per [dlq.md](./dlq.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | SQS depth                                | indexer logs                                                        | depth widget                                                                               |
| Enrichment fetch dead-ends (dead issuer domain)                                                                                                                                        | ➖ deliberate: classifies permanent → sentinel row, not an incident                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | —                                        | worker WARN `reason=sep1_fetch_permanent`/`transient`               | ➖                                                                                         |
| Enrichment DLQ receives (DB incident / poison pill)                                                                                                                                    | ✅ `enrichment-dlq-depth` (level; drain = redrive per [dlq.md](./dlq.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | SQS depth                                | worker ERROR logs                                                   | depth widget                                                                               |
| Enrichment queued but not worked off (worker stopped, on Lambda or the box; or a burst)                                                                                                | 🔜 `enrichment-stall` (oldest message over 30 min; task 0695)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | SQS `ApproximateAgeOfOldestMessage`      | worker log (Lambda), or `docker logs ingestion-enrichment-1` (box)  | 🔜 oldest message age, on the enrichment errors widget                                     |
| API request returns 5xx                                                                                                                                                                | ✅ `api-gateway-5xx` (any single one; zero-tolerance per [api-5xx.md](./api-5xx.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | APIGW `5XXError`                         | API ERROR logs, structured fields                                   | 4xx/5xx widget                                                                             |
| API slow                                                                                                                                                                               | ➖ deliberate: latency is not a page for this team; hard stall becomes 504 → 5xx alarm                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | APIGW `Latency`                          | REPORT lines                                                        | latency widget                                                                             |
| `accounts_recent` MV refresh silently fails                                                                                                                                            | ➖ deliberate (measured 694/693 clean hours; alarm design + return conditions in task 0428)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | —                                        | —                                                                   | ➖ — diagnosis query below                                                                 |
| Costs step-change                                                                                                                                                                      | 🔜 Cost Anomaly Detection → SNS ([costs.md](./costs.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | billing data                             | —                                                                   | ➖ by design - reading note beside the cost graph says why                                 |
| Database host (Hetzner) degrades                                                                                                                                                       | ➖ known gap, task 0237 — indicated shape is an external dead-man's-switch (ADR 0054), NOT CloudWatch. Cost measured 2026-08-14: disk pressure stopped ingestion ~9.5 h with one quiet page                                                                                                                                                                                                                                                                                                                                                                                           | Prometheus on the box, not forwarded     | on the box                                                          | ➖                                                                                         |
| Origin-lock canary trips (a direct origin answers instead of 403)                                                                                                                      | ➖ flag-gated OFF in production (`enableOriginLockCanary: false`); pages when armed, and would then have no widget                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Synthetics canary                        | canary run logs                                                     | ➖ — arm the canary before giving it one                                                   |
| Frontend errors                                                                                                                                                                        | ➖ out of the umbrella's scope (task 0087 owns it when activated)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | —                                        | —                                                                   | ➖                                                                                         |
| Slack delivery chain itself breaks                                                                                                                                                     | ➖ DECIDED 2026-08-19 — ADR 0054 rule 5: the alarm stack's deploy is not finished until one message is seen in the channel. Chosen because a deploy is what broke it (2026-08-18/19: a topic-policy change revoked CloudWatch's publish right and every alarm action failed, found by accident; the 2026-08-19 repair was checked by reading the policy and did not work, so the mute actually ran nine days and 18 actions before the 2026-08-27 delivery test caught it). Email co-subscriber rejected — the denial was above the subscribers. Dead-man's-switch named, not adopted | —                                        | —                                                                   | ➖                                                                                         |

Thresholds quoted in this table are **restatements**. The source is
`infra/envs/production.json` (range-validated in `infra/src/lib/types.ts`),
read by `infra/src/lib/stacks/cloudwatch-stack.ts`. If a number here disagrees
with the config, the config is what pages you — fix the table.

## Symptom → first move

- **"Ingestion is behind"** → `ingestion-stall` pages for both sides; the
  dashboard's doorbell-rate (producer) and backlog-age (consumer) widgets
  say which: doorbells at 0 = Galexie side, age climbing = indexer side.
  With `indexerBox.live: true` (`infra/envs/production.json`) the indexer is
  `ingestion-indexer-1` on `ch-prod-01`: nothing consumes the queue, so the
  age widget says nothing, `indexer-failures` (it reads the Lambda's log) is
  silent, and the errors are in `docker logs ingestion-indexer-1`.
  On testnet a lake reset looks the same: [testnet-reset.md](./testnet-reset.md).
  An indexer more than 30 days behind (an old backup restored, a long pause)
  waits at its first expired file with no error: the bucket keeps 30 days
  (ADR 0006), and a missing file looks like one not yet written. Fill the gap
  with `backfill-runner run` from the public lake
  ([backups.md § After a restore](../backups.md#after-a-restore--re-ingest-the-gap)).
  Then indexer Logs Insights:
  `filter level="ERROR"` — since 2026-08-10 errors carry FULL ClickHouse
  detail (the old sanitizer is gone). Cross-check the DB side:
  `chq "SELECT event_time, exception_code, left(exception,140) FROM
system.query_log WHERE event_date=today() AND exception_code!=0 ORDER BY
event_time DESC LIMIT 20"`. NOTE: a stall page right after you paused
  the indexer is expected and correct — one knowing page per pause (ADR
  0054 rule 4); it doubles as the forgot-to-re-enable bound.
- **"A production `ingestion-stall` page arrived and doorbells are at 0"**
  → first check for a Galexie task restart: `/ecs/production/galexie-live`
  logs, look for `Starting Galexie` around the page time, and the ECS service events
  (`aws ecs describe-services --cluster production-ingestion --services
production-galexie-live --query 'services[0].events[0:5]'`). A
  stop+start pair with NO deployment = AWS-initiated Fargate task
  replacement (host patching) — measured 2026-08-12: ~25 min from restart
  to full catch-up, one page, one recovery message, zero ledger gaps.
  That is the expected envelope, not an incident; afterwards verify
  continuity: `chq "SELECT count() FROM (SELECT sequence,
lagInFrame(sequence) OVER (ORDER BY sequence ROWS BETWEEN 1 PRECEDING
AND CURRENT ROW) AS prev FROM ledgers WHERE closed_at >
now() - INTERVAL 3 HOUR) WHERE prev != 0 AND sequence - prev > 1"`
  (expect 0; the ROWS frame AND the `prev != 0` filter are both
  load-bearing — without them the window's first row fakes a gap, which
  bit twice before this phrasing).
  **A full Galexie disk looks the same but does not recover**: no
  `Starting Galexie`, no service event, and the same log has
  `No space left on device` (filter it for that string). ECS does not
  replace the task, as it would after an OOM: in 2026-07 the `pgrep`
  health check stayed healthy and the export stayed stopped until the
  disk was raised (tasks 0286, 0342). Raise `galexieEphemeralStorage` in
  `infra/envs/production.json` and deploy `-Ingestion`; the new task
  starts with an empty disk and the indexer catches up from its cursor.
  No alarm warns before the disk is full (task 0673).
- **"Indexer errors say `Code: 243` / NOT_ENOUGH_SPACE"** → the shared
  ClickHouse box is out of disk (materialized 2026-08-14: ~9.5 h of
  stopped ingestion whose only page was the DLQ level alarm, hours in).
  First moves: `chq "SELECT name, formatReadableSize(free_space),
round(100*(1-free_space/total_space),1) AS used_pct FROM system.disks"`
  and `chq "SELECT user, left(query,60), count() FROM system.query_log
WHERE exception_code = 243 AND event_time > now() - INTERVAL 12 HOUR
GROUP BY 1,2 ORDER BY 3 DESC"` — code 243 hits EVERY writer on the box
  (both tenants), so also check for an operator bulk job (a backfill
  staging data on the box's own disk is the known cause class). Freeing
  space is a box-side operator action; the indexer then self-heals from
  its cursor with no intervention (measured catch-up ≈ 7-8× realtime) —
  afterwards purge the accumulated DLQ doorbells per [dlq.md](./dlq.md)
  and run the continuity query above.
- **"Enrichment is behind"** → `enrichment-stall` pages: a message has waited
  over 30 minutes in `<env>-enrichment`. Nothing is lost for 14 days, and
  explorer pages only miss new names, icons and NFT images meanwhile. Look at
  the queue twice, a minute apart:
  `aws sqs get-queue-attributes --queue-url https://sqs.eu-central-1.amazonaws.com/750702271865/<env>-enrichment --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible`.
  - It shrinks: a burst, wait. On testnet ~2,100 queued messages took an hour
    (2026-11-10).
  - It does not, and `ingestion-stall` paged too, or the worker's log shows
    ClickHouse errors: ClickHouse is the cause. On the box `serve` then waits
    up to 60 s between messages, so a ~30-minute outage pages both. Fix
    ClickHouse ("Ingestion is behind" above); the queue drains by itself.
    Messages that used their three deliveries meanwhile are in the DLQ:
    redrive them ([dlq.md](./dlq.md)).
  - It does not, and the worker is the Lambda: is its event source mapping
    `Enabled`? Then read the log of
    `<env>-soroban-explorer-enrichment-worker`.
  - It does not, and the worker is on `ch-prod-01` (production, once
    task 0695 has cut over): `docker ps`, then
    `docker logs ingestion-enrichment-1`. "receiving from the enrichment queue
    failed" is AWS access: an expired certificate
    ([renew the box identity](./internal-ca-and-certificates.md#renewals)) or a
    changed box IP
    ([redeploy the box stacks](../deployment.md#galexie-live-ingestion--ingestion-stack)).
- **"A 5xx page arrived"** → [api-5xx.md](./api-5xx.md), every error gets
  an owner.
- **"A DLQ page arrived"** → [dlq.md](./dlq.md), inspect → attribute →
  fix → drain.
- **"Accounts list / total-accounts KPI look stale"** →
  `chq "SELECT view, status, last_success_time, exception, retry FROM
system.view_refreshes WHERE view LIKE '%accounts_recent%'"` — healthy is
  `Scheduled`, empty exception, `last_success_time` within ~2 min. Stale +
  exception → task 0428 holds the ready alarm design (that observation is
  its return condition).
- **"A `galexie-protocol-watch` page arrived"** →
  [galexie-protocol-watch.md](./galexie-protocol-watch.md): the function's
  log says NEW CORE (deploy the named Galexie before the vote), BUMP (bump
  `stellar-xdr`) or that it could not check.
- **"The bill looks wrong"** → [costs.md](./costs.md).
- **"Slack has been quiet a long time"** → quiet usually means healthy,
  but the chain has no witness (open decision above). Manual check:
  CloudWatch console → Alarms (any ALARM without a Slack message = chain
  broken) and Chatbot "Send test message" after every CloudWatch deploy.

## When nothing above matches (the escape hatch)

The list above is finite; failures are not. General toolkit, in the order
that has actually worked:

1. **Alarm state history** — `aws cloudwatch describe-alarm-history` (90 d)
   — what changed state around the symptom window, including transitions
   nobody was paged for (OK→OK re-evaluations excluded by design).
2. **Logs Insights per component** — groups
   `/aws/lambda/production-soroban-explorer-{api,indexer,enrichment-worker}`
   (30-day retention — anything older is unanswerable, see below):
   `filter level in ["ERROR","WARN"] | stats count(*) by fields.message,
fields.error | sort count desc`. Cold starts live here too —
   `InitDuration` is NOT a CloudWatch metric (the widget removed in 0455
   graphed one that never existed), but Logs Insights parses it from every
   REPORT line: `filter @type = "REPORT" | stats count(@initDuration),
avg(@initDuration), max(@initDuration)`.
3. **ClickHouse system tables via `chq`** — `system.query_log` (who failed
   what, ~85 d), `system.part_log` (write cadence per table, ~85 d),
   `system.view_refreshes` (refresh health, current), `system.errors`
   (counters since restart). Remember RMT dedup rules when reading data
   tables.
4. **Deploy correlation** — `git log` on `infra/` + CloudFormation stack
   events; a symptom that starts at a deploy boundary usually is one.
5. **The co-tenant** — the box is shared; their write pressure has shown up
   in our windows before. `system.query_log` filtered on their database
   answers it read-only.

Hard bounds every investigation inherits: **Lambda logs 30 days**, **no
CloudTrail trail** (only the free 90-day event history), alarm history 90
days. Anything older is unanswerable by construction.

## The feedback rule

Every incident and every page ends with one question: **what did this
runbook not know?** The answer gets added — a new matrix row, a new symptom
path, a new escape-hatch tool. A runbook that stops growing turns into a
tunnel; this one has the obligation to grow written in (same zero-tolerance
loop as api-5xx and dlq: every event gets an owner, every gap gets a line).
