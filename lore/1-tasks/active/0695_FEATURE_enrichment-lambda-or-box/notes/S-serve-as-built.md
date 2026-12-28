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
  - date: '2026-12-18'
    status: developing
    who: stkrolikiewicz
    note: 'Review of PR 825: pause, stellar.toml cache, panic; how it reaches ClickHouse.'
  - date: '2026-12-18'
    status: developing
    who: stkrolikiewicz
    note: 'The image, built by the release workflow beside the indexer image.'
  - date: '2026-12-18'
    status: developing
    who: stkrolikiewicz
    note: 'The first image on GHCR; the container in the ingestion role; the stall alarm.'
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
- Tests: 20 in the crate's lib (9 new for `serve`, 4 of them drive `run`
  against a stand-in SQS endpoint; 2 new for `acknowledge`) plus the 2
  `#[ignore]` smoke tests, 6 for the Lambda glue; 3 new for the SEP-1 client
  in `enrichment-shared`; 4 for the stack, 1 more in `box-roles.test.ts`.
- The image: `crates/Dockerfile` (0693's, moved from `crates/indexer/`) takes
  the crate as a build argument, and the job `indexer-image` of
  `deploy-production.yml`, now `box-images`, runs once per crate. Package
  `ghcr.io/rumblefishdev/soroban-block-explorer/enrichment-worker`; the same
  tags, triggers and public package as the indexer's (0693,
  `S-image-as-built.md`). The dispatch input is now `box_images`.
- The container: service `enrichment` in `docker-compose.ingestion.yml`. The
  role's steps for one service (identity, container) are now
  `tasks/service.yml`, which `tasks/main.yml` imports for the indexer and for
  the worker; the preflight looks for a running container of either. Runbook:
  `infra-hetzner/README.md`, "Enrichment worker on the box".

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
7. **Backoff after failures in a row** (5 → 60 s), counting those of what
   every message needs: a failed receive or delete, a ClickHouse error, a
   message out of time. In a ClickHouse outage every message fails, and each
   one taken spends one of its three deliveries. A failed fetch does not count
   (it did before the review): anyone can point `home_domain` or `token_uri`
   at a host that never answers, and the queue would wait for it. The price:
   an RPC pool that answers 429 or 5xx, or not at all, is not told apart, so
   `serve` does not slow down for it and its NFT messages end in the DLQ after
   3 deliveries, as with the Lambda, and need a redrive.
8. **No background task**, so 0693's "end when a background task dies" does
   not apply: the loop is the process.
9. **Default log filter `info,aws_config=warn`**: at INFO `aws_config` logs
   the access key id it loaded. The indexer's `serve` still logs it.
10. **A missing AWS region stops the start** (an open item from 0693's review).
11. **`serve` reuses a fetched `stellar.toml` for 60 s, not 24 h.** The Lambda's
    copy went with its container (median 0.6 min, at most 147); in `serve` an
    asset added to the file later that day would be looked up in the old copy
    and get an empty row, which is not asked about again. The Lambda, the API
    and the backfill keep 24 h.
12. **A panic is a transient failure of its message**, caught in the loop as the
    Lambda runtime catches it. Without that one message would end the process
    at each of its three deliveries.
13. **`Sep1Error::HttpStatus`, for every user of the SEP-1 client.** A host
    answering 101, 600 or 999 panicked it, in the Lambda and the API too; now
    it is a permanent error, as in the NFT client.
14. **One Dockerfile for both services.** They need the same runtime (the
    `credential-process` script, the mounted helper) and the same pinned
    compiler, so two files would have to be kept equal by hand.
15. **One job per image, on its own runner.** Two builds in one job would
    share no compiled dependency (two `docker build`s, no layer in common
    after the crate's name) and double its time. A dispatch builds both: an
    image nobody pins costs nothing.
16. **One task file for both services**, not a second copy of the indexer's
    steps: the role had the third copy of the identity's steps coming
    (Galexie's is the first, and stays its own). The indexer's rendered files
    change only in comments, and its Compose configuration not at all.
17. **No check of the Lambda before a start.** Two consumers of one queue are
    what SQS is for, and the rows are written again unchanged. So the cutover
    overlaps instead of leaving a gap, and the rollback has no order.
18. **A missing ARN skips the worker** instead of failing the role: until the
    stack is deployed, and on other operators' laptops, the indexer must stay
    deployable. With `enrichment_box_running=true`, or with the container
    running, the preflight stops the run instead. The ARNs of both services are
    checked there now, not in the role: a wrong one found at the end of a full
    run would drop the handlers of the roles before it.
19. **`cap_drop: ALL` and `no-new-privileges`**, which the indexer does not
    have: this one parses what strangers serve, next to a ClickHouse that
    trusts its network.
20. **The alarm is in both environments and names its queue by a literal**, as
    the role's policy does. Compute's queue construct would add an export to
    Compute, and a `-CloudWatch` release alone would fail until Compute had
    shipped it. A test ties the name to the queue in Compute's template and the
    threshold to its redrive: a failing message is 540 s old when it moves to
    the DLQ, and must not page here. Measured over 60 days to 2026-12-18 (5-minute
    maxima, 17,280 of 17,280 points each): production at most 538 s; testnet
    over 30 minutes once, 2026-11-10, ~2,100 messages queued, at most 2,831 s.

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

After the review, the binary before and after decisions 7, 11, 12 and 13,
against stand-ins for SQS, ClickHouse and the issuers' hosts (`https://`
replaced by the stand-in's address; visibility timeout 20 or 30 s):

| Case                                                   | Before                          | After                          |
| ------------------------------------------------------ | ------------------------------- | ------------------------------ |
| 6 messages of a host that never answers, then 3 others | the 3 not taken in 150 s        | taken and written at once      |
| B added to `stellar.toml` 64 s after A's fetch, issued | empty row, file not asked again | fetched again, name and icon   |
| a host answering 999                                   | process ends, exit code 101     | empty row, next message worked |
| the same host with the SEP-1 client still panicking    | -                               | DLQ after 3, next one worked   |

The image (linux/amd64 under Rosetta, 117 MB), run as it will be on the box:
root, read-only, `--memory 128m`, ClickHouse 26.3 with our `init.sql` and
`users.d` as `ingestion_writer` with a placeholder password, production's RPC
pool, SQS a stand-in:

- AQUA: `stellar.toml` fetched from aqua.network over TLS, name and icon
  written, message deleted. An NFT key of a contract without a usable
  `token_uri`: empty row with the collection's name, message deleted.
- 19 MiB used; `docker stop` ends it at once with exit 0; without its settings
  it exits 1 with `ENRICHMENT_QUEUE_URL is not set`.

The role, against a stand-in for the box (a container with its own Docker,
our ClickHouse users, the images above, stand-ins for SQS and the signing
helper, a throwaway CA), 2026-12-18:

| Case                                                                          | Outcome                                                  |
| ----------------------------------------------------------------------------- | -------------------------------------------------------- |
| inventory without the worker's ARNs                                           | the indexer as before, the worker skipped                |
| ARNs, no certificate                                                          | key and CSR made, hash printed, nothing started          |
| signed, `enrichment_box_running=false`                                        | files installed, nothing started                         |
| `enrichment_box_running=true`                                                 | started; two messages written and deleted, 19 MiB of 128 |
| the same again                                                                | `changed=0`, the same container                          |
| running, inventory says `false` or has no ARNs                                | stops before any change                                  |
| `true` without an ARN; the indexer's ARN in its place; only the worker's ARNs | stops before any change                                  |

`--check` against the box, with the operator's inventory of 2026-12-18: three
files change (two only in comments), `Bring up indexer` reports no change.

The cutover's last step, `enrichmentWorkerLambdaConcurrency: 0`, failed
`indexer-on-box.test.ts`, which looks for the worker's mapping; the test now
sets the number itself, and the whole `infra` suite passes with 0 in
`production.json`.

The first images from `develop` (`6b5f34e7`, dispatch with `box_images`): both
packages are public, pull without a login by digest and start (without settings:
`ENRICHMENT_QUEUE_URL is not set`, exit 1). The enrichment worker's is
`sha256:21f45daf…`, 117 MB. Its first push failed with `unknown blob` from GHCR,
while the package did not exist yet; the same job run again pushed it.

The hash of the indexer's Compose configuration is the same before and after,
and the same as on the container running on the box, so installing the new file
does not recreate it.

**Not shown:** real SQS (a test queue would be an AWS write) and its DLQ move
(only a stand-in's), the Roles Anywhere credentials, a run on the box.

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

That handshake is the only thing between such an address and ClickHouse. No
password is: on `app_default` ClickHouse admits a container as
`ingestion_writer` and also as the admin `dev_shared`, both without one, and a
token URI may name port 8123. The indexer on the same network reads only our
bucket; this worker does not.

What is left is a TCP connect and a TLS hello to an internal address and port,
with no answer for the sender. A DNS resolver that drops private addresses
would close that too; it is worth adding if a fetcher ever speaks plain HTTP
or stops verifying certificates.

## Left (in order)

1. ~~**Deploy** `Explorer-production-EnrichmentBox`, sign the CSR, get a
   session from the box~~: done 2026-12-21 (`-3-EnrichmentBox`; the box's
   container printed `1` and `clickhouse ok`).
2. ~~**Pin the image of a release tag**~~: done, PR 845
   (`production-2026.12.21-1-Compute`, `sha256:577a31bf…`).
3. **The alarm** `enrichment-stall`: deployed on production 2026-12-21
   (`-2-CloudWatch`), `OK`. Its message reached Slack (forced `ALARM`
   2026-12-21 14:20 UTC; ADR 0054 rule 5). Left: testnet from a laptop. Remove
   `production-enrichment-worker-error-rate`, which goes quiet, with the
   Lambda.
4. ~~**Cutover** (README, "Cut over")~~: done 2026-12-21 14:27 UTC; the
   mapping deleted and concurrency 0 by `production-2026.12.22-1-Compute`.
   Then, after a few days without an alarm, in one step: the Lambda, its
   `lambda-enrichment-production` mTLS secret, and its CN
   `lambda-enrichment-production` in `CLICKHOUSE_CN_USER_MAP`
   (`docs/runbooks/internal-ca-and-certificates.md`, "Change the CN map",
   applied with B, the box-side edit and a graceful reload). Not the CN
   first: a rollback (`1` and a Compute deploy) would get 403 from Caddy.
5. **The DLQ**: done before the cutover (review of #840), since after it the
   DLQ alarm is the only page for a box worker that fails every message. Its 2
   NGACT messages were purged on 2026-12-21, not redriven: `asset_enrichment`
   already had NGACT's empty row, its issuer has no `home_domain`. `OK` since
   10:06 UTC; the README's Prepare now checks it. Still open: should a SEP-1
   timeout on its third delivery be a sentinel instead of a DLQ entry? (14
   hosts in 30 days.)
