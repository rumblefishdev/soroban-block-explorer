---
title: 'Disk headroom, retention length, local S3 store for stage 2'
type: research
status: mature
spawns: []
tags: [galexie, hetzner, capacity, retention, s3]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: stkrolikiewicz
    note: 'Measured and tested 2026-12-04 (read-only on the box)'
---

# Disk headroom, retention length, local S3 store for stage 2

**Answer:** ch-prod-01 cannot get more disk (Server Auction), but stage 1 and a
14-day local file window both fit for about a year. For a stage-2 store on the
box, versitygw passed the conditional-PUT test; MinIO is out (archived).

## Disk growth (correction to `R-capacity-ch-prod-01.md`)

- `FilesystemMainPathUsedBytes`, daily mean (`system.asynchronous_metric_log`,
  2026-11-05..12-04): flat 11-05..11-11, a one-off drop of ~18 GB on
  11-12..11-14, then **+~1 GB a day** from 11-14 (1147.7 → 1167.6 GB in 20 days).
  "No growth trend over 30 days" comes from that drop.
- Same rate from the data: `default` grows 21–28 GiB per 500k-ledger partition
  (partitions 124–130, about one a month); `prices` 1.4–1.9 GiB a month lately
  (4–5.6 in June–September); `system` 57 GiB.
- So **~25–30 GB a month**, without Galexie.

## When `/` reaches 80%

The host's disk alert already exists: x402's `node-exporter` runs on ch-prod-01
and `x402-disk-root` (stellar-x402 `deploy/metrics/rules/x402-production.yml`)
fires above 80% of `/`. 80% of 1759 GB = 1407 GB; 999 GB used on 2026-12-04 →
408 GB headroom.

| Variant                                        | Taken at once | Left to 80% | Alert in      |
| ---------------------------------------------- | ------------- | ----------- | ------------- |
| No Galexie                                     | 0             | 408 GB      | 13–16 months  |
| Galexie, files in an object store (state only) | ~30 GB        | ~378 GB     | 12–15 months  |
| Galexie + 14 days of files on the box          | ~73 GB        | ~335 GB     | 11–13 months  |
| Galexie + 30 days of files on the box          | ~123 GB       | ~285 GB     | 9.5–11 months |
| Full copy of the bucket (615 GB, +90 GB/month) | —             | —           | does not fit  |

Files: ~187 KB a ledger, ~3.1 GB a day. Assumes the ClickHouse growth rate stays.

## No hardware add-ons

ch-prod-01 was bought on the Server Auction. Hetzner's Server Auction FAQ: "All
servers in the Server Marketplace come with set hardware. You can't add hardware
or other add-ons during or after the order, or move the server." The AX add-on
price list (2× NVMe DC from €200/month) does not apply. When space runs out:
shorter TTL on `system` (57 GiB) and drop `testnet` (9 GiB) first; then files or
cold partitions in an object store; then another server (a regular AX can take
drives; auction servers can usually be cancelled at once).

## Retention length (decision 2)

The 30 days in decision 2 cover a restore from the **oldest** of four weekly
backups. A restore from the newest backup (≤7 days old) plus detection time
needs ~14 days; `backfill-runner` from the public lake stays the documented
re-ingest path either way. On the box the difference is ~50 GB (≈1.5 months of
headroom). Since 2026-12-09 `prices` is in the same weekly backup (sbe #788,
prices 0359), so the same arithmetic covers a restore of both databases.

## Local S3 store for stage 2

Galexie needs `If-None-Match: *` on PUT (`R-galexie-storage-restart-resume.md`).
The Filesystem backend stays out: no rename or fsync, so readers can see a
half-written file and a killed process leaves a torn newest file that is never
rewritten.

| Candidate                          | `If-None-Match: *` on PUT                | Source                                                                               | Note                                                                                                   |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| **versitygw** v1.11.0 (Apache-2.0) | **yes, tested**                          | test below; `backend/posix/posix.go` `checkPutPreconditions` under the publish lock  | one process over a directory; objects are plain files; writes via a temp file, so a file appears whole |
| SeaweedFS 4.56 (Apache-2.0)        | yes                                      | official wiki "S3-Conditional-Operations"; `weed/s3api/s3api_object_handlers_put.go` | master + volume + filer + gateway                                                                      |
| RustFS 1.0.7 (Apache-2.0)          | yes for `*` (412); 501 for an ETag value | `scripts/s3-tests/patches/0006-conditional-write-wildcard-contract.patch`            | 1.0 is recent                                                                                          |
| Hetzner Object Storage             | not documented                           | docs list conditional PUT/DELETE as unsupported only on versioned buckets            | €6.49/month incl. 1 TB and 1 TB egress; no bucket notifications                                        |
| Garage                             | unknown                                  | nothing found                                                                        |                                                                                                        |
| MinIO CE                           | —                                        | repository archived 2026-02-13, no binaries or images since late 2025                | out                                                                                                    |

### versitygw test (2026-12-04)

Official image `versity/versitygw:v1.11.0`, `posix` backend on an ext4 volume
(Linux VM of Docker Desktop), default `--object-lock-mode=flock`, client
`aws s3api`:

| Step                                          | Expected           | Result                   |
| --------------------------------------------- | ------------------ | ------------------------ |
| PUT with `If-None-Match: *`, key absent       | 200                | 200                      |
| Same PUT again                                | 412                | 412 `PreconditionFailed` |
| Content after the second PUT                  | unchanged          | unchanged                |
| Control: PUT without the header               | overwrites         | overwrites               |
| 20 parallel PUTs with the header on a new key | exactly 1 succeeds | 1 × 200, 19 × 412        |

Server log: 5 × 200, 20 × 412. Not covered: Galexie itself (`PutFileIfNotExists`,
resume listing), `kill -9` during a write, sustained load. The 7-day trial
covers those. With versitygw, retention is `find -mtime +14 -delete` and
readers could read files straight from disk.

## Other findings

- **`galexie-protocol-watch`** reads the running image from the ECS service
  (`infra/lambdas/galexie-protocol-watch/index.mjs`, `runningImage()`). Before
  the ECS service goes: the box deploy writes the image digest to SSM and the
  Lambda reads it there; the stellar-xdr check stays as is. A timer on the box
  only once the indexer leaves AWS too.
- **Galexie's ClickHouse mTLS is dead weight:** the entrypoint writes
  `MTLS_*` and `CH_DOMAIN` to `/tmp` (since 0239), `stellar-galexie` never uses
  them, and the `galexie` ClickHouse user has empty `<grants/>` (0591). Drop on
  the move.
- **`START`** matters only with an empty datastore. For stage 2: copy
  `.config.json` and the newest file into the new store, or set `START` once to
  min(explorer `max(sequence)`, prices `ingest_cursor`) + 1. Reading it from
  ClickHouse at every start would reverse 0591 and make the exporter wait on
  its consumer.
- **Restart with the host:** unattended-upgrades installs packages daily but
  `Automatic-Reboot` is not set (uptime since 2026-05-15, `reboot-required`
  pending); reboots are planned (2026-12-07). Galexie needs a systemd unit or
  `restart: unless-stopped` (it exits on the first upload error), a 120 s stop
  grace, a persistent `/data`, and a no-new-files alarm (it also catches expired
  Roles Anywhere credentials).
- **`prices` database had no backup** (fixed 2026-12-09: sbe #788, prices 0359;
  first archive `prices-20261209T141116Z`, 115 GB): `/usr/local/bin/ch-backup`
  froze only `DB="default"` (656 GiB); `prices` (250 GiB) and `testnet` were not
  covered, while stellar-prices-api
  `docs/database-schema/database-schema-overview.md` states a daily Borg backup.
  Backups are weekly (Sunday 03:30 UTC, 4 kept).
