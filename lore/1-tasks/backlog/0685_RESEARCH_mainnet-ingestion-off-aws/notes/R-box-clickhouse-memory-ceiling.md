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

## `mem_limit` (2026-12-15)

`mem_limit` 108g → 92g: the 85 GiB ceiling plus 7 GiB for memory ClickHouse does
not track (8 GiB at 100/108). Container limits then sum to ~114.7 GiB with x402's
mainnet: ClickHouse 92, Galexie 16, x402 ~3.4 (9 containers, plus ~3 for its
mainnet), Caddy 0.25. That leaves ~11 GiB for the host, which used ~3 GiB outside
containers (`free` used minus the containers' anonymous memory).

Measured before (2026-12-15): ClickHouse's cgroup at ~97 GiB of 108, of which
anonymous 2.7 GiB and page cache ~92 GiB (inactive ~49). At 92g the kernel
reclaims that cache; nothing else changes.

Apply: `docker update --memory 92g app-clickhouse-1` sets it live, without a
restart; the next `--tags app` run recreates the container from the compose file
anyway (~30 s ClickHouse restart), so that run belongs in a quiet hour.
