---
title: 'Galexie: storage backends, restart, resume, protocol votes'
type: research
status: mature
spawns: []
tags: [galexie]
links: []
history:
  - date: '2026-12-04'
    status: mature
    who: karolkow
    note: 'Collected 2026-12-03'
---

# Galexie: storage backends, restart, resume, protocol votes

## Storage backends

- S3 (optional `endpoint_url`, path-style forced), GCS and Filesystem
  (go-stellar-sdk `support/datastore`, v0.9.0, pinned by galexie-v30.0.1).
- Filesystem: "not recommended for production use ... development and testing
  purposes only". It writes straight to the final path, no rename or fsync, so
  a killed process can leave a torn file that is never rewritten (derived, not
  reproduced).
- In `append` mode Galexie writes with `PutFileIfNotExists`, which sends
  `If-None-Match: *` and treats `PreconditionFailed` as "already exists"
  (`internal/uploader.go`, `support/datastore/s3.go`). Any S3-compatible store
  must support it. Two exporters on one bucket therefore do not overwrite each
  other, which the cutover can use.
- Set credentials explicitly: without them the S3 client does not fail, it
  uses anonymous access (`support/datastore/s3.go`, v0.9.0, lines 43-53).
- Hetzner Object Storage: conditional PUT on unversioned buckets and plain
  `Expiration` lifecycle rules are not confirmed by its docs. MinIO, SeaweedFS,
  Garage: not researched.

## Resume

- `internal/resume.go` `findResumeLedger` → `datastore.FindLatestLedgerSequence`
  lists keys; keys sort newest-first, so the first valid key is the latest.
  Galexie resumes at latest + 1; with no files at all it resumes at `START`
  (63,230,777 in `ingestion-stack.ts`).
- Deleting old files is safe for resume; deleting the newest, or all, is not.
- The binary search (`FindOldestLedgerSequence`) is used by stellar-etl and
  stellar-rpc backfill, not by Galexie; an age-based expiry keeps a contiguous
  suffix, which it handles.

## Restart

- Replacing the ECS task costs 25–62 min without export (0560; 40 min on
  2026-11-22 22:35–23:15 UTC). ECS starts with an empty disk; a host volume on
  the box may shorten it, not proven.
- Galexie exits on the first upload error and does not retry
  (stellar-galexie@1cb6f2a5 `app.go:355-358`), so it needs a restart policy.

## Protocol votes since June

- P27 stalled ~16 h, P28 none, P29 stalled ~14 h, P30 none (12 files a minute
  every minute on 2026-11-23 15–21 UTC). Both stalls happened when the image was
  not bumped before the vote.
- After both stalls Galexie caught up by itself (0367, 0605).
- `galexie-protocol-watch` reads the ECS service, so it must move before Galexie.

## Consumers

Both readers pull the next ledger from their own cursor and ignore the doorbell
body: explorer `crates/indexer/src/handler/mod.rs`, prices
`packages/prices-ledger-processor/src/main.rs`. stellar-prices-api already has a
`LocalDiskFetcher` (`object_fetcher/local_disk.rs`).
