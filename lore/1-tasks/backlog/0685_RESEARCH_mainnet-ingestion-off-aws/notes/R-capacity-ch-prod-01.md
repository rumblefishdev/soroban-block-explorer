---
title: 'Can ch-prod-01 carry Galexie'
type: research
status: mature
spawns: []
tags: [galexie, hetzner, capacity]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: karolkow
    note: 'Measured 2026-12-03 (read-only)'
---

# Can ch-prod-01 carry Galexie

**Answer for mainnet: yes on RAM, CPU, disk space and disk throughput.** A live
trial still has to show fsync latency and behaviour inside the few saturated
seconds. Testnet core was not measured.

## Sources

- Host: `system.asynchronous_metric_log`, 2026-11-04..12-03 (1 s samples,
  ~2.55 M per metric; disk metrics over the last 7 days, 670,414 samples).
- Galexie: CloudWatch `ECS/ContainerInsights`, service `production-galexie-live`,
  1-min over 13 days (n = 18,569) and 5-min over 60 days (n = 17,214). Container
  Insights was switched off on 2026-12-03 (0673), so this is the last such
  series. Storage counters are cumulative; rates are differences, 6 restarts
  excluded.

## RAM

- Host 125.7 GiB. `OSMemoryAvailable` min 113.0 GiB, p50 120 GiB over 30 days.
- ClickHouse resident p50 2.8, max 9.4 GiB (engine cap 100 GiB, container
  `mem_limit: 108g`). Page cache p50 91 GiB.
- Galexie mainnet: p50 9.2 GB, 60-day max 11.2 GB; the daily peak reached 85–97%
  of its 13 GiB in July–October (0674).
- **Limits add up above physical RAM once Galexie joins:** 108 + 16 + x402 3.6 =
  127.6 GiB > 125.7, no swap; even at 13 GiB only ~1 GiB is left for Caddy, the
  OS and page cache. The ClickHouse limit must be lowered: config only, but it
  recreates the container.

## CPU

- Host per minute: p50 1.8, p95 3.1, p99 8.5, max 21.0 of 24 threads. Per second
  4.6% of seconds above 80%, 1.4% above 95% (refreshable views every 2 min,
  5–6 s each).
- Galexie: mean 0.23 vCPU; above 0.8 vCPU in 1.9% of minutes, mostly in the
  hours after a restart (~1.3 vCPU for ~5 h, capped at 2 vCPU on Fargate).
- The three indexers together ~0.14 vCPU and ~0.5 GB RAM (upper bound).

## Disk

- Space: 674 GiB free of 1.72 TiB, no growth trend over 30 days. Galexie's
  working disk 28–33 GB.
- Galexie IO: writes mean 0.57 MB/s (p99 2.4, highest minute 39), reads mean
  0.32 MB/s (p99 4.3, highest minute 82). The highest minutes are the ~30 min
  after a restart.
- Host IO today: writes 8.4 MB/s mean per NVMe, highest minute 137 MB/s. The
  busier NVMe was >50% busy in 210 of 670,435 s (0.03%), >80% in 21 s. 135 ops/s
  mean, p99 2,292. IO wait ~0.
- So Galexie adds ~7% to the host's writes.
- Not shown: fsync count and latency (Container Insights reports bytes only).

## Raw files if stored on the box

- ~3.1 GB a day measured in S3 (575.2 GB on 11-19 → 615.0 GB on 12-02): 7 days
  ~22 GB, 30 days ~92 GB.

## Reference

SDF's Galexie prerequisites: 16 GB RAM, 4 vCPU, 100 GB disk, 5K IOPS (network
not stated).
