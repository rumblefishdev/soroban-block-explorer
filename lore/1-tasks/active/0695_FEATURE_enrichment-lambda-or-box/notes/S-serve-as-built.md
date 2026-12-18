---
title: 'serve as built: the loop, the role, the check on real messages, what is left'
type: synthesis
status: developing
spawned_from: '0695'
spawns: []
tags: [enrichment, serve, ingestion]
links: []
history:
  - date: '2026-12-18'
    status: developing
    who: stkrolikiewicz
    note: 'Written with the PR; the image, the container and the cutover are left.'
---

# serve as built

## Implementation Notes

- `crates/enrichment-worker` is now a library and two binaries. `lib.rs` holds
  what happens to one message (`handle_body`, `acknowledge`), moved out of
  `main.rs` unchanged except the transient log line, which now ends "left for
  redelivery". `main.rs` stays the Lambda. `serve.rs` + `src/bin/serve.rs` is
  the service.
- `infra/src/lib/stacks/enrichment-box-stack.ts`: stack
  `Explorer-production-EnrichmentBox`, role `production-enrichment-box`, CN
  `enrichment-box-production`, its own trust anchor. Config
  `enrichmentBox` in `envs/production.json`; `boxRoleErrors` now refuses any
  two box roles sharing a CN.
- Tests: 16 in the crate's lib (5 new for `serve`, 2 of them drive `run`
  against a stand-in SQS endpoint; 2 new for `acknowledge`) plus the 2
  `#[ignore]` smoke tests, 6 for the Lambda glue; 4 for the stack, 1 more in
  `box-roles.test.ts`.

## Design Decisions

### From Plan

1. **A loop around the same per-message code**, long-polling the same queue.
2. **ClickHouse over plain HTTP** on the box's network, as the indexer's
   `serve`: every `CLICKHOUSE_*` variable required, no local default.
3. **Its own CN, anchor and stack** (0692's rule: one CN per identity).

### Emerged

4. **One message per receive, 30 s for each.** 30 s is the Lambda's function
   timeout. Ten per receive could take 300 s, past the queue's 180 s
   visibility timeout, and a message would be delivered again while queued
   behind the others. A test holds receive + message + delete under 180 s.
5. **The queue's visibility timeout and `maxReceiveCount` are left as they
   are**: no `VisibilityTimeout` on the receive, no `ChangeMessageVisibility`.
   So retry pacing and the DLQ behave as with the Lambda.
6. **The role allows `sqs:ReceiveMessage` and `sqs:DeleteMessage` only.** The
   Lambda's grant (`grantConsumeMessages`) also has `ChangeMessageVisibility`,
   `GetQueueUrl`, `GetQueueAttributes`, none of which `serve` calls; its
   Secrets Manager read is for the mTLS bundle `serve` does not use. No
   CloudWatch: `serve` publishes no metric.
7. **Backoff after failures in a row** (5 → 60 s), counting a failed receive,
   a failed delete, and a message left for redelivery. In a ClickHouse outage
   every message fails, and each one taken spends one of its three deliveries.
   The Lambda did not slow down on partial-batch failures.
8. **No background task**, so 0693's "end when a background task dies" does
   not apply: the loop is the process.
9. **Default log filter `info,aws_config=warn`**: at INFO `aws_config` logs
   the access key id it loaded. The indexer's `serve` still logs it.
10. **A missing AWS region stops the start** (an open item from 0693's review).

## The check on real messages (2026-12-18)

The `serve` binary, local ClickHouse 26.3 with `init.sql` and four rows
copied from production (`accounts`, `soroban_contracts`), a local stand-in for
SQS (`ReceiveMessage`/`DeleteMessage` with a visibility timeout), real SEP-1
hosts and the production RPC pool. Five messages, from the worker's own
recent production keys:

| Message                                 | Outcome                                           | Deleted |
| --------------------------------------- | ------------------------------------------------- | ------- |
| `sep1_assets` ZUCKERBERG (litemint)     | name `Mark` + icon URL written                    | yes     |
| `nft_token_uri` 7554…009 / 156 (XOXNO)  | sentinel: `token_uri` now `Error(Contract, #200)` | yes     |
| `nft_token_uri` 9022…139 / 25884        | sentinel: `MissingValue`, as in production        | yes     |
| `sep1_assets` NGACT (nesara-gesara.org) | sentinel (the DLQ key, see the R- note)           | yes     |
| `{not json`                             | permanent, acked                                  | yes     |

With ClickHouse paused: each attempt hit the 30 s limit (transient), the
message came back on receives 2 and 3 with 5 s and 10 s pauses between, and
was written and deleted once ClickHouse resumed. Missing
`ENRICHMENT_QUEUE_URL` or `CLICKHOUSE_PASSWORD` stops the start.

**Not shown:** real SQS (a test queue would be an AWS write), the DLQ move
itself (the stand-in has no redrive), the Roles Anywhere credentials, a run on
the box.

## SSRF: checked, not a blocker

`home_domain` and `token_uri` are written on chain by anyone. The fetchers
refuse IP literals and (token URIs) dot-less hosts, but a DNS name that
resolves to a private address passes (`sep1/client.rs` says so), and on the
box private addresses hold ClickHouse, Caddy and the other services.

No request gets through to them: every fetch is `https://`, redirects
included, and the client verifies the certificate against the name it asked
for (rustls; nothing in the crates turns that off). Caddy serves only our own
names, with no on-demand certificates, and ClickHouse's 8123 speaks plain
HTTP, so the handshake fails before a request is sent. (Read from the code and
the Caddyfile; not tried on the box.)

What is left is a TCP connect and a TLS hello to an internal address and port,
with no answer for the sender. A DNS resolver that drops private addresses
would close that too; it is worth adding if a fetcher ever speaks plain HTTP
or stops verifying certificates.

## Left (in order)

1. **Image**, once 0693's indexer image PR is merged: a second image from this
   crate's `serve` in the same job of `deploy-production.yml`.
2. **0694 (`ingestion` Ansible role)**: the container (`mem_limit: 128m`, 3×
   the Lambda's 42 MiB peak; `stop_grace_period` ≥ 45 s so SIGTERM can finish
   a message), the key in its own directory and the CSR for
   `enrichment-box-production`, the env above, and a ClickHouse user with
   SELECT/INSERT on `default` and a password, as the indexer's `serve` gets.
3. **Deploy** `Explorer-production-EnrichmentBox` (user's go-ahead), sign the
   CSR, receive one message from the box.
4. **Alarm**: `ApproximateAgeOfOldestMessage` on `production-enrichment`
   (> 30 min), to replace `production-enrichment-worker-error-rate`, which
   goes quiet; remove that one with the Lambda.
5. **Cutover**: start `serve`, set `enrichmentWorkerLambdaConcurrency` to 0
   (removes the event source mapping; deploy Compute), watch the DLQ alarm.
   Then the Lambda and its `lambda-enrichment-production` mTLS secret go.
6. **The DLQ now**: 2 NGACT messages, alarm latched since 2026-12-14; redrive
   or purge per `docs/runbooks/dlq.md`. Separately: should a SEP-1 timeout on
   its third delivery be a sentinel instead of a DLQ entry? (14 hosts in 30
   days.)
