---
id: '0703'
title: 'BUG: a testnet write to ClickHouse sometimes gets a 502 from Caddy'
type: BUG
status: backlog
related_adr: []
related_tasks: ['0241']
tags: [priority-low, effort-small, layer-infra, clickhouse, caddy]
links: []
history:
  - date: '2026-12-28'
    status: backlog
    who: karolkow
    note: 'Raised from a review of the alarms and logs of 2026-12-24 to 2026-12-28.'
---

# BUG: a testnet write to ClickHouse sometimes gets a 502 from Caddy

## Summary

From 2026-12-24 to 2026-12-28 testnet's writes to ClickHouse got a 502 from
Caddy 18 times. Every one succeeded on a retry, so no data is missing. If all
the attempts of one ledger failed, the ledger would go to the error queue.

## Current state

- Next: confirm the cause, then change one setting.
- In force: nothing is lost today.

## Context

**Hypothesis, not confirmed:** Caddy reuses a connection that ClickHouse has
already closed. The `transport http` block in `infra-hetzner/Caddyfile` sets no
`keepalive`, so Caddy keeps an idle connection for its default 2 minutes, while
ClickHouse closes one after its `keep_alive_timeout` (10 seconds).

## Implementation Plan

1. Read Caddy's log on ch-prod-01 for the times of the 502 answers: the
   hypothesis predicts a closed or reset connection. Check ClickHouse's
   `keep_alive_timeout` in force.
2. If confirmed, set Caddy's `keepalive` below ClickHouse's, for example `8s`.

## Acceptance Criteria

- [ ] The cause is confirmed in Caddy's log, or the hypothesis is dropped here
- [ ] A week after the change, the count of 502 answers is recorded here
- [ ] **Docs updated** — N/A unless the fix is more than this one setting
