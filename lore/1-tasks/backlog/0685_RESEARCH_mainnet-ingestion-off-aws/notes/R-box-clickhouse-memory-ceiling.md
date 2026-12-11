---
title: 'ClickHouse memory ceiling on ch-prod-01 with Galexie beside it (2026-12-09/10)'
tags: ['clickhouse', 'memory', 'galexie', 'trial']
---

# ClickHouse memory ceiling with Galexie on ch-prod-01

Moved from task 0687 (step 5), which keeps the decision and a pointer.

## The limits

`mem_limit: 108g` (ClickHouse's container) + Galexie 16 GiB + x402 3.6 GiB, plus
~2.5–3 GiB more with x402's mainnet (ADR 0016), exceed the host's 125.7 GiB, with
no swap. ClickHouse's own ceiling, `max_server_memory_usage` (100 GiB in
`config.d/memory.xml`), binds first, and it is used far below that.

Container limits on the box, 2026-12-11 (`docker inspect`): ClickHouse 108,
Galexie 16, x402's 8 containers 3.2 (facilitator 0.5, search model 0.75,
Postgres 1.0, portal, metrics agent, node exporter, cloudflared, OpenBao), Caddy
0.25: 127.4 GiB of limits on 125.7 GiB.

## Measured (2026-12-09)

Resident 2.0 GiB at the time, p99 5.6 GiB, max 9.4 GiB over 29 days; one query
at most 2.6 GiB in 7 days.

## Change

For the trial, the ceiling went to ~85 GiB with a config reload, no container
recreate; `mem_limit` follows in the cutover's restart window.

Checked first (2026-12-09): the setting is `changeable_without_restart`,
`memory.xml` keeps its inode under the `--inplace` sync, and a local 6 → 4 GiB
edit was enforced within ~2 s.

Deployed 2026-12-10 with `--tags ch_config`: `system.server_settings` shows
85 GiB, ClickHouse uptime unbroken.

Open (Oskar's review of PR #789, 2026-12-11): the cgroup limits still add up
past the host, so the acceptance criterion "limits fit" holds only through the
internal ceiling until `mem_limit` comes down.
