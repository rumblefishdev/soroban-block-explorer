---
title: 'versitygw on ch-prod-01: deploy and tests'
type: research
status: mature
spawns: []
tags: [versitygw, galexie, infra-hetzner]
links: []
history:
  - date: '2026-12-16'
    status: mature
    who: stkrolikiewicz
    note: 'Deploy; restart, recreate, kill -9, If-None-Match; a day of files in one burst and the cleanup on it.'
---

# versitygw on ch-prod-01: deploy and tests

## Deploy, 2026-12-16 11:11 UTC

`ansible-playbook -i inventory.ini site.yml --tags versitygw`: ok=14,
changed=8, failed=0. The `--check --diff` run before it: failed=0.

Read back from the box:

- container `versitygw-versitygw-1` healthy; user `10001:10001`, read-only
  root, memory 1 GiB, `unless-stopped`, IP 172.31.201.18 on `versitygw`
- port 7070 on `127.0.0.1` only; an unsigned request gets 403
- `/etc/versitygw` 700 root, `root.env` 600 root (keys of 20 and 40 chars);
  `/var/lib/versitygw` 750 10001; bucket `stellar-ledger-data` made through
  the API, empty. versitygw keeps its locks in `/var/lib/versitygw/.vgwlocks`,
  beside the bucket, out of the cleanup's reach.
- `/etc/cron.d/versitygw-cleanup` at 05:10 (host time, Etc/UTC); a run by
  hand wrote `no ledger files, nothing to remove`
- every other container on the box kept its uptime (ClickHouse 9 days,
  Galexie 5 days, x402 unchanged)

## Tests, 2026-12-16 11:12 UTC

In a test bucket `test-0690`, removed through the API afterwards. Files of
190,000 bytes (a Galexie file) and one of 200 MiB.

| Test                                                                 | Result                                                                                                                                                                       |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PUT with `If-None-Match: *`, then again                              | 200, then 412; GET returns the same bytes                                                                                                                                    |
| `docker restart`                                                     | serving again at once; PUT on an existing key 412, the object unchanged, a new key 200                                                                                       |
| `docker compose up -d --force-recreate`                              | serving at once; 412 on both existing keys, objects unchanged                                                                                                                |
| `kill -9` of the versitygw process 5 s into a 200 MiB PUT at 20 MB/s | curl: connection reset; Docker restarted the container (RestartCount 1) within 1 s; HEAD 404, no file and nothing left in `.sgwtmp`; the same PUT again 200, the bytes equal |

Memory peak of the container during the 200 MiB PUT: 114 MiB of 1 GiB.

## A day of files in one burst, 2026-12-16 11:16 UTC

In place of a day at Galexie's rate (a shorter test, decided 2026-12-16): the
day's 17,280 files of 190,000 bytes, ledgers 63,990,000–64,007,279 (two
partitions), with Galexie's keys and `If-None-Match: *`, from one writer as
fast as it goes, as Galexie catching up after a stall would. Test bucket
`load-0690`, removed through the API afterwards.

- 17,280 PUTs in 31 s (558 a second; Galexie writes one every ~5 s), every
  one 200; 3.2 GB on disk; a PUT on an existing key 412 afterwards.
- ListObjectsV2 with `max-keys=1`, the read Galexie resumes from, returned
  the highest ledger, `FC2F6FFF--64000000-64063999/FC2F5390--64007279.xdr.zst`.
- The container's memory reached its 1 GiB limit: page cache of the written
  files, charged to its cgroup and reclaimed at the limit (`memory.events`:
  max 37,772, oom 0, oom_kill 0). Its own memory (`anon`) stayed at ~23 MiB;
  no restart, healthy throughout. At Galexie's rate the cache fills the
  limit in hours and is reclaimed the same way.
- The cleanup on this tree, `/usr/local/bin/versitygw-cleanup` as cron runs
  it: with the lowest 12,000 files aged to 20 days, it removed 12,000 in
  0.5 s and the emptied partition with them; with every file aged (a stalled
  writer), it removed 5,279 and kept the highest ledger, which ListObjectsV2
  then listed as the bucket's one key.

## Not run

- **Docker daemon restart.** The daemon runs with `live-restore`, so a
  restart leaves every container running: it would not restart versitygw,
  and on this box it touches ClickHouse and x402. What it stands for, a
  container that dies and comes back, is the `kill -9` row: Docker's restart
  policy brought it back by itself.
- **A day at Galexie's rate**: replaced by the burst above.
