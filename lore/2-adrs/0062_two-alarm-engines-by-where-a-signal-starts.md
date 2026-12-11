---
id: '0062'
title: "Two alarm engines by where a signal starts, with ADR 0054's rules for both"
status: accepted
deciders: [karolkow, stkrolikiewicz]
related_tasks:
  [
    '0237',
    '0476',
    '0583',
    '0683',
    '0428',
    '0488',
    '0447',
    '0455',
    '0671',
    '0672',
    '0673',
    '0674',
    '0687',
  ]
related_adrs: ['0054', '0032']
tags: [observability, ops, infrastructure, policy, prometheus]
links:
  - lore/2-adrs/0054_one-alarm-engine-and-three-rules-for-alarms.md
  - lore/1-tasks/archive/0428_OPS_alert-on-accounts-recent-mv-refresh-failure.md
  - infra/src/lib/stacks/cloudwatch-stack.ts
  - infra/src/lib/stacks/ingestion-alarms.ts
  - crates/db-clickhouse/config.d/prometheus.xml
history:
  - date: 2026-11-26
    status: proposed
    who: stkrolikiewicz
    note: >
      Drafted to supersede ADR 0054 (`0054_one-alarm-engine-and-three-rules-for-alarms.md`) now
      that a monitoring VM runs outside ch-prod-01 (stellar-x402 ADR 0011, task 0139). The first
      draft added an explorer metrics agent beside ClickHouse, a data-check exporter and a
      textfile exporter (tasks numbered 0681–0683 in commit `cf2d207b` on PR #763, never merged;
      those ids now belong to other tasks).
  - date: 2026-11-27
    status: proposed
    who: stkrolikiewicz
    note: >
      Slimmed after Karol's review on PR #762. The demand behind the machinery was 0237 and
      0476: 0476 stays closed by 0428's decision, with a ready CloudWatch design, and ClickHouse's
      disk is already alarmed (`prices-production-ch-disk-free`). Decision 2 (the explorer's own
      agent) is replaced by "nothing new runs for the explorer", the first draft's tasks are
      dropped, and rule 1 gains an exception for facts that must page when the VM can't.
      Checked on ch-prod-01: the ClickHouse metrics endpoint listens on `0.0.0.0:9363`, not the
      container's loopback.
  - date: 2026-11-30
    status: proposed
    who: stkrolikiewicz
    note: >
      After Karol's second review on PR #762, which replayed 13 incidents against it. Amends
      ADR 0054's rule 1 instead of superseding 0054, so its "Considered and withdrawn" list stays
      where the code cites it. The exception names a route per kind of fact (an mTLS Lambda for
      what ClickHouse serves over SQL, x402's CloudWatch agent for a host fact). 0476 is closed on
      its own, with 0583 as its return condition. A future ClickHouse scrape joins a metrics
      network, not the Compose network. CloudWatch's delivery path going silent without a
      deploy (the Slack app removed 11-20..25) is left to task 0683. Karol approved the same
      day; his three notes for the tasks that build on it are in decisions 1 and 2 (x402's
      `PutMetricData` scope, the metrics network's pinned subnet and `default`'s `::/0`) and in
      task 0683 (us-east-1).
  - date: 2026-12-04
    status: accepted
    who: stkrolikiewicz
    note: >
      Gates closed. 0237's stellar-x402 task is open (0166) and its planned reboot is written
      (#774). 0488 step 4 reread under rule 1: its disk alarm exists on both sides already and
      its lag alarm is a Lambda measure, so both stay in CloudWatch. ADR 0054 records that this
      ADR amends its rule 1, and the "In force" lines of 0671–0674 cite both.
  - date: 2026-12-11
    status: accepted
    who: stkrolikiewicz
    note: >
      Amended decision 2 for Galexie, the explorer's first workload on ch-prod-01
      (task 0687): no monitor added; its signals keep the engines decision 1 gives them.
---

# ADR 0062: Two alarm engines by where a signal starts, with ADR 0054's rules for both

**Related:**

- [ADR 0054: one alarm engine and three rules](./0054_one-alarm-engine-and-three-rules-for-alarms.md)
  (not `0054_concurrent-clickhouse-reads.md`, which shares its id): its rule 1 is amended here;
  0054 stays in force, with its rules 2–5 (restated below, for both engines) and its "Considered
  and withdrawn" list
- [Task 0428](../1-tasks/archive/0428_OPS_alert-on-accounts-recent-mv-refresh-failure.md): the
  `accounts_recent` refresh alarm closed by decision; its design is the one 0476 would use
- [Task 0237: reboot-required alert](../1-tasks/backlog/0237_FEATURE_reboot-required-notification.md),
  the one host fact this ADR places now
- [Task 0476: alert on a stalled `balance_aggregates_mv` refresh](../1-tasks/archive/0476_OPS_balance-aggregates-refresh-alert.md),
  closed on its own, with [0583](../1-tasks/backlog/0583_PERF_balance-aggregates-mv-half-the-cpu.md)
  as its return condition
- [Task 0488](../1-tasks/backlog/0488_OPS_backfill-must-not-starve-production.md), whose step 4
  plans a disk and a lag alarm
- [Task 0683](../1-tasks/archive/0683_OPS_external-witness-for-the-cloudwatch-slack-path.md):
  an external witness for CloudWatch's delivery path, ADR 0054's return condition for it met;
  closed 2026-12-01 without one (`ERROR` logs and a manual triage, ADR 0054 Negative)
- Tasks 0671–0674: CloudWatch-side work under ADR 0054's rules; their "In force" lines cite this ADR
  beside ADR 0054
- stellar-x402 ADR 0011 ("Logs, metrics and alerts") and task 0139; soroban-infrastructure
  `monitoring/README.md`

---

## Context

ADR 0054 made CloudWatch the alarm engine for AWS-side signals and left the database host
without one, on purpose. A CloudWatch path would have put an AWS credential on the host to carry
one boolean, and Prometheus on the host itself was rejected as "partially inside the system it
observes" (its Alternative 1b). Its Negative consequences say so: "Signals that originate outside
AWS have no ruling here, so each still needs its own decision."

What changed between 2026-11-17 and 2026-11-25 (stellar-x402 ADR 0011, task 0139):

- **A monitoring VM**, `monitoring-hel1-01`, a Hetzner Cloud CPX12 in Helsinki, in another
  location than ch-prod-01 in Falkenstein. It runs Prometheus, Alertmanager and Grafana for every
  project on ch-prod-01, provisioned from soroban-infrastructure `monitoring/`. Each project keeps
  its rules in its own repository; the VM downloads them at a pinned commit and checks them with
  `promtool`. Today only x402's are pinned.
- **One Prometheus agent on ch-prod-01, x402's**, the VM's only writer. It scrapes the
  facilitator, the host's node_exporter (with the textfiles x402's host probe writes) and itself.
  x402 owns the host's metrics: `x402-disk-root` (80%) and `x402-memory`. ADR 0011 planned that
  one agent to scrape ClickHouse too; its config doesn't.
- **A witness for the VM.** An always-firing Watchdog goes to an SNS topic every minute, and a
  CloudWatch alarm fires when it stops. A failed Slack send is posted through SNS, a failed SNS
  send through Slack. Both reach x402's channel.
- **One Slack webhook**, to x402's alarm channel `#stellar-x402-bot`. The explorer's CloudWatch
  alarms post to its own channels, one per environment.

What the explorer was waiting on:

- **0237:** `/var/run/reboot-required` on ch-prod-01, a host fact. The task proposed its own Slack
  webhook and a cooldown file.
- **0476:** a stalled `balance_aggregates_mv` refresh. 0428 closed the same class of alarm for
  `accounts_recent` by decision: that view's `part_log` showed a refresh in every hour over 29
  days, and one `view_refreshes` snapshot showed no exception on any of the 8 refreshable views.
  It left a design for a return: `now() - last_success_time` published from the indexer's
  existing CloudWatch call. Its return condition (b), 0447 raising `REFRESH EVERY`, can't happen
  any more (rejected 2026-09-25). What changed for `balance_aggregates_mv` is 0583: the view
  takes about half the CPU, and refreshing it less often is that task's first option.
- **ClickHouse's disk:** already alarmed, as `prices-production-ch-disk-free` (`Prices/Rollup`,
  20% free) and by `x402-disk-root` on the same filesystem.
- **ClickHouse's own metrics** (merges, failed queries): no task needs them yet. The endpoint is
  on (`crates/db-clickhouse/config.d/prometheus.xml`) and nothing scrapes it. It listens on
  `0.0.0.0:9363` inside the container, so the Compose network reaches it: checked on ch-prod-01
  on 2026-11-27 (`ss` in the container's namespace, and `wget http://clickhouse:9363/metrics`
  from the Caddy container). The `<listen_host>` under `<prometheus>` had no effect; ClickHouse
  binds the port on the top-level `listen_host` list like every other port. It is not published
  on the host.

ADR 0054's revisit conditions for its Alternatives 1 and 1b are not met, and this ADR doesn't
claim them. It answers 0054's Negative consequences instead: signals that start outside AWS need
their own decision, and the stack 1b rejected now runs off the box and is already operated for
x402.

---

## Decision

**1. Each signal has one engine, chosen by where it starts.** This amends ADR 0054's rule 1; the
rest of 0054 stays in force.

- **Components emit metrics, or a host probe writes a textfile; none notifies a human.** No other
  notifier (a webhook, an email relay, a cron that posts) is added for any signal.
- **AWS-side signals stay in CloudWatch**, as ADR 0054 decided: metrics an AWS resource in this
  account emits (SQS, Lambda, API Gateway, ECS), and what our Lambdas measure as part of their own
  work (`IngestionLagSeconds`, the `IndexerFailures` log filter, and 0428's
  `now() - last_success_time` when it returns). Delivery stays SNS → Chatbot (Amazon Q
  Developer) → Slack, and thresholds stay in CloudWatchStack.
- **Host facts and ClickHouse's own metrics go to Prometheus on the monitoring VM.** They are
  read on the host, by x402's agent, and no new Lambda is written to read one.
- **Exception: a fact that must page when the VM can't goes to CloudWatch.** A whole-Hetzner
  outage or a dead VM silences the VM's path, so a fact whose alarm has to survive that goes to
  CloudWatch by the route its kind allows:

  - a fact ClickHouse serves over SQL is read by a Lambda over mTLS, as stellar-prices-api's
    `rollup-freshness-probe` reads ClickHouse, with no AWS credential on the host;
  - a host fact is sent by the CloudWatch agent x402 already runs on ch-prod-01 with its Roles
    Anywhere credential, as x402 does for OpenBao's audit disk (its ADR 0011:649-650, "it must
    page when the VM can't"). That agent's role allows `PutMetricData` only in x402's namespace
    (stellar-x402 `infra/src/lib/stacks/telemetry-stack.ts:86-92`), so the first explorer fact on
    this route widens it there first.

  Neither route is built until a fact needs it, and the rule that places such a fact names why.

- **No signal goes through both**, except a fact that already has an alarm on each side for its
  own reason, such as the disk above.

**2. Nothing new runs for the explorer.** ADR 0011's single agent stays the only writer on the VM.
_Amended 2026-12-11 for Galexie (below)._

- **0237** becomes a `reboot_required` metric in x402's host probe, a dashboard panel and one rule
  for a missed reboot slot: a pending reboot is a fact about the shared host, which x402's probe
  and rules already cover. In stellar-x402 that is a row in `infra/src/lib/alarms/host.ts`, a
  `packages/metrics-catalog` entry and a `unit_of()` case in the probe; the rule file is
  generated. The explorer's `security` role keeps what writes the flag (task 0227) and checks
  that the hook exists, since without it the probe writes a fresh 0 forever. Its gate is an
  owner for reboots and a written planned-reboot procedure (task 0237).
- **0476** is closed on its own. Its return condition is 0583 changing `balance_aggregates_mv`'s
  refresh; it is then built with 0428's design, on the CloudWatch path.
- **ClickHouse's own metrics** wait for a task that needs them. That task makes x402's agent scrape
  `clickhouse:9363`, with:
  - the scraper on a metrics network that only it and `clickhouse` join, which no `<networks>`
    ACL admits: on the Compose network (172.30.0.0/16) `dev_shared`, an admin with
    `<no_password/>`, accepts it on 8123, and stellar-x402 ADR 0011 keeps its containers off that
    network for this reason. The network gets a pinned subnet: Docker's default address pool on
    ch-prod-01 is empty, since the Compose network's 172.30.0.0/16 takes it (stellar-x402 task
    0026 hit this). "No ACL admits it" holds only once `default` stops admitting `::/0`;
  - a target-down rule for the `project="explorer"` job, since `x402-target-down` selects
    `project="x402"` only;
  - `project="explorer"` set by the job's relabelling, so the explorer's alerts don't read as
    x402's;
  - an allowlist of metric names and a `sample_limit` on the job, since a CPX12 holds about
    8,000 series (stellar-x402 ADR 0011) and the explorer's series must not crowd out x402's;
  - the rules in this repository, checked with `promtool` in CI, pinned in soroban-infrastructure,
    with the order of the three repositories' changes and who runs the playbook named in that
    task;
  - a CI check that every explorer rule's selectors carry `project="explorer"`: the ingest admits
    a writer by its certificate's CN, so labels are trusted, not checked;
  - rules on ClickHouse's `events` and `errors` counters with `increase()`, since a restart resets
    them.
- **The channel.** Until an explorer rule exists on the VM, there's nothing to route. If one
  arrives with an explorer route of its own, that route gives up what x402's channel gets: the
  Watchdog's alarm, the failed-send rule and `x402-disk-root`. It also has to sit before the
  shared `shape` and `severity` routes, which have no `continue`, and so loses their no-resolved
  and hourly behaviour unless it repeats them.

**3. ADR 0054's rules 2–5 hold for both engines.** Restated here, so this ADR stands on its own,
with what each means on the VM:

- **Rule 2: alarm on change, not on level, wherever a condition can persist.** A standing
  condition belongs on a dashboard, an event on the pager. Carve-out: a level alarm is correct
  where policy forces the steady state to zero (a DLQ, 5xx), because it is drained and re-armed.
  In Alertmanager an alert instance is its label set, so a new cause posts while another fires. A
  standing alert repeats at the shared route's interval, a `warning` every 24 hours and a
  `critical` every hour (stellar-x402 task 0139, decisions 1 and 2). That is a deliberate change,
  for the VM's path, to ADR 0054's rule 2, under which "a standing condition never re-pages";
  CloudWatch's path keeps it as it was.
- **Rule 3: absence is breaching only where nothing else witnesses the same absence.** Paging
  twice for one fault is how alarms get muted. On the VM, x402's `server-silent` and
  `textfile-stale` witness its agent and its host probe, so a rule placed there by decision 2
  inherits them and adds no absence rule of its own.
- **Rule 4: a page caused by planned work the operator just performed is cheap; suppression
  logic is expensive. Don't build it.** One knowing page per planned pause is the accepted cost.
  Revisit only if knowing pages become genuinely noisy, with a count, not a feeling.
- **Rule 5: the delivery path is verified on every change to it, before the change is called
  done.** A message that arrives counts, not a diff that looks right.
  - CloudWatch's path, as ADR 0054 had it: every deploy of the alarm stack is done only when one
    message has travelled CloudWatch → SNS → Chatbot → Slack and been seen in the channel.
  - The VM's path: a new or changed rule is done when the VM lists it at the new pin
    (`/api/v1/rules`) and it has fired once into the channel from a real or a drill series.
  - A change to `alertmanager.yml` is soroban-infrastructure's, verified there after every
    playbook run.
- **In every rule:** the labels the shared Alertmanager routes and groups on (`project`, `check`,
  `severity`, with `critical` only for what would page on mainnet, and `shape`); a description
  written for whoever it wakes; for a level rule, a comment with its re-arm answer; and a comment
  naming what covers its silence.

## Amendment 2026-12-11 — Galexie on ch-prod-01

Decision 2 said nothing new runs for the explorer. Since 2026-12-10 the live mainnet Galexie does:
a Compose project on ch-prod-01 (task 0687; ADR 0047, amendment 2026-12-11). It is a workload,
not a monitor, so decision 2 still holds for what it rules on: the explorer adds no agent,
exporter, scrape job or rule on the host or the VM. Galexie's signals keep the engines decision 1
gives them:

- **It stops exporting** (a crash, out of memory at its 16 GiB cap, a full disk, expired
  credentials, a protocol its core cannot apply): no ledger is indexed and
  `production-ingestion-stall`, an indexer measure in CloudWatch, pages. Rule 3 gives it no
  absence alarm of its own. A dead VM or a whole-Hetzner outage stops the export too, so this
  alarm already pages when the VM can't, and the exception in decision 1 needs no route for it.
  It paged on 2026-12-11, 02:29–02:41 UTC, for the 16-minute stall when the box's first S3
  session expired.
- **A newer core is out:** the protocol watch keeps reading the ECS task definition's image.
  `docker-compose.galexie.yml` pins the same digest, and `infra/src/__tests__/galexie-box.test.ts`
  fails while they differ.
- **Its memory and disk** are the host's, already `x402-memory` and `x402-disk-root` on the VM;
  Compose caps its memory. A per-container rule waits for a task that needs one, and then reaches
  the VM through x402's host probe (decision 1).

---

## Rationale

- The demand was two signals. 0237 is one host fact on a host whose metrics x402 already reads;
  0476 is closed by a measurement, with a design for its return that needs no new component.
  ClickHouse's disk is alarmed twice already. A second agent, a data-check exporter, a textfile
  exporter, a ClickHouse user, a client certificate and their drills (roughly 45–70 hours across
  the first draft's three tasks) would serve none of them better.
- Rule 1 still settles where the next signal goes, which is what ADR 0054 left open. AWS-side
  signals gain nothing by moving: Prometheus can't scrape a Lambda, and pulling the explorer's
  ~25 alarm metrics into the VM would cost $2–11 a month and add `cloudwatch_exporter`'s 600 s
  default delay to a 120 s backlog threshold (`ingestion-alarms.ts`).
- The exception keeps rule 1 from forbidding what stellar-x402 already did for a good reason.

---

## Alternatives Considered

### Alternative 1: Keep ADR 0054 unchanged

**Description:** ADR 0054's pointer for 0237, a healthchecks.io-style ping from a host timer, and
CloudWatch for the rest.

**Cons:**

- A third delivery path and another vendor for one host fact the VM can already read.
- Leaves host facts and ClickHouse's metrics without a ruling, as 0054 itself says.

**Decision:** REJECTED.

### Alternative 2: The explorer's own agent beside ClickHouse (this ADR's first draft)

**Description:** A Prometheus agent in ClickHouse's network namespace as a second writer on the
VM, a data-check exporter with a read-only ClickHouse user, and a textfile-only node_exporter with
a host timer (three tasks in commit `cf2d207b`, never merged).

**Cons:**

- The namespace bought no privacy: the endpoint listens on `0.0.0.0` and the Compose network
  already reaches it. It did cost: every restart of `clickhouse` strands the agent and the
  exporter until they are recreated, right when they matter.
- Its first host fact was its own certificate, and its first data check a signal 0428 closed.
- A second writer, CN, key, WAL, rules pin and route to run for two signals.

**Decision:** REJECTED. Revisit when the explorer has enough host or ClickHouse signals that
x402's agent and host probe can't carry them.

### Alternative 2b: Supersede ADR 0054 (this ADR's second draft)

**Cons:** It drops 0054's "Considered and withdrawn" list, kept "so they are not re-proposed
without new evidence", which `cloudwatch-stack.ts`, `ingestion-alarms.ts` and
`docs/runbooks/health.md` cite. What this ADR changes is rule 1 only.

**Decision:** REJECTED. Amend 0054's rule 1 instead.

### Alternative 3: Move every explorer alarm to Prometheus

**Description:** Read SQS, Lambda and API Gateway metrics into Prometheus with a CloudWatch
exporter on the VM, or have the Lambdas push their metrics.

**Cons:**

- `GetMetricData` on every scrape, an AWS credential on the VM beyond its SNS role, $2–11 a month,
  and a delay that undoes the backlog threshold.
- A Lambda push needs a client certificate per function; stellar-x402 ADR 0011 leaves "metrics
  from the Lambdas" for later.

**Decision:** REJECTED for now. Revisit when one rule needs an AWS metric and a ClickHouse one
together.

### Alternative 4: Prometheus on ch-prod-01

**Cons:** It would stop with every fault, full disk and reboot of the box it watches (ADR 0054's
Alternative 1b, stellar-x402 ADR 0011).

**Decision:** REJECTED.

### Alternative 5: ClickHouse as the sink

**Cons:** Observability inside the system it observes goes quiet exactly when it is needed (ADR
0054's Alternative 2).

**Decision:** REJECTED.

---

## Consequences

### Positive

- 0237 gets an engine for the cost of one probe metric, a panel and one rule, with no webhook and
  no cooldown file.
- The next host or ClickHouse signal has a ruling and a path that already runs.
- Nothing new to deploy, secure or drill on ch-prod-01 for the explorer's alarms (Galexie, a
  workload, runs there since the amendment of 2026-12-11).

### Negative

- Two engines: a reviewer first asks where a signal starts, and an alarm is defined in one of two
  places.
- A standing alert on the VM reminds every 24 hours or every hour; one in CloudWatch never does.
- The explorer's host alarms are x402's rules in x402's channel, so the explorer's operators read
  `#stellar-x402-bot` for them.
- The explorer depends on a VM and an agent this repository doesn't run.
- CloudWatch's path still has no external witness. ADR 0054's return condition for one, "a break
  that a deploy-time check cannot see", was met on 11-20..25: the Slack app was removed by hand,
  with no deploy for rule 5 to catch, and a 44-minute production stall on 11-22 reached no one
  (08-18's mute was a deploy, rule 5's class). Neither engine here witnesses that, and the VM's
  heartbeat ends at Amazon Q too, so it is left to task 0683.

---

## Open / Pending (gates proposed → accepted)

- [x] 0237's stellar-x402 task opened: the `host.ts` row, the `metrics-catalog` entry, the
      `unit_of()` case, and who runs the re-pin in what order; ADR 0011's sentence on its agent
      scraping ClickHouse left as it is (stellar-x402 task 0166, its PR #289, 2026-11-30).
- [x] 0237's owner for reboots and planned-reboot procedure written (task 0237's gate):
      stkrolikiewicz, and `infra-hetzner/README.md`, "Planned reboot" (2026-12-01).
- [x] 0488 step 4 reread under rule 1: its disk alarm already exists twice; its lag alarm is a
      Lambda measure, so CloudWatch (2026-12-04).
- [x] On acceptance, ADR 0054 (`0054_one-alarm-engine-and-three-rules-for-alarms.md`) gets a
      history note that 0062 amends its rule 1, and the "In force" lines of 0671–0674 cite both.

---

## Delivery Checklist (per ADR 0032)

- [ ] `docs/architecture/technical-design-general-overview.md`: N/A — no change to the system's
      design.
- [ ] `docs/architecture/database-schema/database-schema-overview.md`: N/A — no schema change.
- [ ] `docs/architecture/backend/backend-overview.md`: N/A — the API is unchanged.
- [ ] `docs/architecture/frontend/frontend-overview.md`: N/A — the frontend is unchanged.
- [ ] `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`: N/A — its alarms stay
      in CloudWatch.
- [x] `docs/architecture/infrastructure/infrastructure-overview.md`: updated — §8.2 says which
      engine watches what and links this ADR; §8.1 corrects ClickHouse's metrics endpoint.
- [ ] `docs/architecture/xdr-parsing/xdr-parsing-overview.md`: N/A — unrelated.

---

## References

- stellar-x402 `docs/adr/0011-facilitator-hosting.md`, "Logs, metrics and alerts" and
  "Alternatives considered"; its host probe `deploy/libexec/x402-host-probe` and rules
  `deploy/metrics/rules/x402-production.yml`
- soroban-infrastructure `monitoring/README.md` and `monitoring/ansible/roles/monitoring/files/alertmanager.yml`
- stellar-prices-api `packages/rollup-freshness-probe/` (`mv_drift.rs`, `refresh_waits.rs`)
- Karol's reviews on PR #762 (2026-11-26, 2026-11-30) and the reply (2026-11-27)
- [ADR 0054](./0054_one-alarm-engine-and-three-rules-for-alarms.md)
