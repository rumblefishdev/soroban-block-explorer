---
id: '0683'
title: 'OPS: external witness for the CloudWatch → Amazon Q → Slack path'
type: OPS
status: completed
related_adr: ['0054', '0062']
related_tasks: ['0671']
tags: [priority-high, effort-small, monitoring, layer-infrastructure]
links: []
history:
  - date: '2026-11-30'
    status: backlog
    who: stkrolikiewicz
    note: >
      Spawned from Karol's second review of ADR 0062 (PR #762), which replayed 13 incidents
      since June: the one class neither engine witnesses is CloudWatch's delivery path going
      silent without a deploy. ADR 0054's return condition for an external dead-man's switch,
      "a break that a deploy-time check cannot see", was met on 2026-11-20..25.
  - date: '2026-11-30'
    status: backlog
    who: stkrolikiewicz
    note: >
      Priority raised to high on Karol's approval of #762: the gap has already let one
      production stall through. His notes added: the witness lives in us-east-1, and one can
      cover prices and x402 too. Step 1 (`ERROR` logging) is PR #766.
  - date: '2026-11-30'
    status: backlog
    who: stkrolikiewicz
    note: >
      Step 1 done: #766 merged and deployed with `--exclusively` to both CloudWatch stacks
      (testnet 18:52, production 18:53 CET; the diff was `LoggingLevel` only). Verified by rule 5:
      `*-api-gateway-5xx` set to ALARM by hand, the post seen in each channel, both back to OK.
      Stays in backlog until the witness is chosen.
  - date: '2026-12-01'
    status: completed
    who: stkrolikiewicz
    note: >
      Closed by decision: no external witness for now. Amazon Q's ERROR logs (step 1) record a
      delivery Slack refuses, and the operator reads them with the alarms in a manual triage.
      What that leaves uncovered, and when to come back, is in "Decision" below and in ADR
      0054's Negative consequences. AC 3 (drill) N/A: nothing was built to drill.
---

# OPS: external witness for the CloudWatch → Amazon Q → Slack path

## Summary

Every explorer alarm reaches people through one chain, CloudWatch → SNS → Amazon Q → Slack, and
nothing pages when the chain itself breaks. ADR 0054 accepted that and named when to revisit it.
That has now happened: decide what witnesses the chain, and wire the cheapest witness that would
have caught the last break.

## Context

- **2026-11-20..25, no deploy involved.** The AWS app was removed from Slack during a cleanup of
  Slack apps. Amazon Q got `account_inactive` (prices' log from 11-20 15:14 UTC, x402's from
  11-23) until the workspace was re-authorized on 11-25 at 13:53 UTC (CloudTrail
  `RedeemSlackOauthCode`). Inside that window production ingestion stopped for 44 minutes,
  11-22 22:32–23:16 UTC; `production-galexie-ingestion-lag` went to ALARM at 22:40 and SNS
  delivered, but `#soroban-block-explorer-bot` has no post that day.
- **The explorer's configurations log at `NONE`** (`production-soroban-explorer-alarms`,
  `testnet-soroban-explorer-alarms`), so their log groups showed nothing; prices' and x402's log
  at `ERROR`.
- **2026-08-18 was a different class:** a deploy revoked CloudWatch's right to publish (ADR 0054,
  rule 5's reason). Rule 5 binds verification to deploys; it can't see a break made in Slack.
- **The monitoring VM doesn't help:** its Watchdog alarm and its failed-send route end at Amazon Q
  too (ADR 0062, Negative consequences).

## Implementation

1. **Logging first (small, now).** `loggingLevel: chatbot.LoggingLevel.ERROR` on the
   `SlackChannelConfiguration` in `infra/src/lib/stacks/cloudwatch-stack.ts`, deployed to both
   environments, verified by rule 5 (PR #766).
2. **Decide what the witness observes**, against the two breaks on record. Whatever reads Amazon
   Q's logs lives in **us-east-1**, where Amazon Q writes them: a metric filter belongs to its log
   group's region, and an alarm watches only its own region's metrics and notifies only its own
   region's topics. So it is a small stack of its own, not part of the explorer's eu-central-1
   stacks. The Slack app is one per workspace (its removal silenced the explorer, prices and
   x402 at once), so one witness can cover all three projects' log groups.
   - Amazon Q's own errors: a metric filter on `/aws/chatbot/*-soroban-explorer-alarms`
     (`account_inactive` and other delivery errors) with an alarm whose action does **not** go
     through Amazon Q (an email subscription on a separate topic). Cheap; catches 11-20, not a
     topic that never publishes (08-18).
   - A heartbeat outside AWS and Hetzner: a scheduled publish to the alarm topic that an external
     dead-man's switch expects, paging by a second channel when it stops. Catches the SNS side,
     still not a message lost between Amazon Q and Slack.
   - The message in the channel: a bot that reads the channel for the scheduled heartbeat. The
     only one that sees Slack itself; needs a Slack read token.
3. Record the choice in ADR 0054's "Considered and withdrawn" entry for the dead-man's switch (or
   amend it), with the costs measured.

## Acceptance Criteria

- [x] Both explorer Amazon Q configurations log at `ERROR`, deployed and verified by one message
      seen in each channel (2026-11-30, #766).
- [x] The witness is chosen, with what it catches and misses written down, and ADR 0054 updated
      (2026-12-01: no external witness; see "Decision").
- [ ] ~~The chosen witness drilled once~~ N/A: no witness was built.
- [ ] **API types regenerated** — N/A — no `crates/api/**`, `Cargo.{toml,lock}` or
      `libs/api-types/**` change.
- [ ] ~~**Docs updated** — `docs/runbooks/health.md`~~ N/A: no witness, so no page to explain.

## Decision (2026-12-01)

No external witness for now. Step 1 stays as the only change.

- **What covers the 11-20..25 class:** since 2026-11-30 both explorer configurations log at
  `ERROR`, so a delivery Slack refuses (`account_inactive`, `channel_not_found`) leaves a line in
  `/aws/chatbot/*-soroban-explorer-alarms` (us-east-1), as prices' and x402's already did. The
  operator (stkrolikiewicz) reads those log groups together with every alarm in ALARM in a manual
  triage. Checked on 2026-12-01: no delivery error in any of the three projects' log groups
  since 2026-11-25.
- **What nobody is paged for:**
  - a delivery that fails between two triages is found at the next one, not when it happens;
  - the 08-18 class (SNS never publishes) leaves no Amazon Q log line at all. Rule 5 still
    catches it when a deploy is the cause; a break made outside a deploy above Amazon Q stays
    invisible.
- **Why:** the three witness options each add a stack in us-east-1, a second paging channel or a
  Slack read token, for a break seen twice in four months. The `ERROR` log makes the second
  break visible after the fact, which is what was missing on 11-22.
- **Return condition:** another break that reaches no one, or the explorer taking on on-call
  paging (mainnet operations with a rota). Then step 2's options are the starting point.
