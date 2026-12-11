---
title: 'Galexie on ch-prod-01: the 12 h session expired in the first night (2026-12-11)'
tags: ['galexie', 'credentials', 'roles-anywhere', 'incident', 'trial']
---

# Galexie on ch-prod-01: the 12 h session expired in the first night

Task 0687, first night of the box writing the production bucket alone.

## What happened (UTC)

| Time             | Event                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| 2026-12-10 14:20 | Unit `galexie-box-credentials` (`aws_signing_helper update`) takes a 12 h session                   |
| 2026-12-10 15:14 | Galexie starts and reads `/run/aws/credentials` (`AWS_SHARED_CREDENTIALS_FILE`)                     |
| 2026-12-11 02:15 | The unit rewrites the file with a new session (next refresh 14:10)                                  |
| 02:20:38         | `PutObject` → `400 ExpiredToken`; Galexie exits on the first upload error                           |
| 02:20:42         | Docker restarts it (`RestartCount=1`); `append` resumes at 65932874                                 |
| 02:20–02:36      | Captive core waits for checkpoint 65932927 (`Missing HAS` in every archive until published)         |
| 02:36:13         | First upload after the restart                                                                      |
| 02:29 / 02:41    | `production-ingestion-stall` ALARM / OK; `IngestionLagSeconds` max 940 s, no datapoints 02:21–02:35 |

No ledger lost: `default.ledgers` 65924290–65937085 holds 12 796 of 12 796, and
`detect-gaps` over 65932800–65933000 found 201 of 201 files.

## Why

The AWS SDK treats a shared credentials file as static credentials: read once,
no expiry, never re-read. The file being rewritten 5 min before the session
ended changed nothing for the running process. Every restart re-reads it, so
without a fix the stall repeats ~12 h after each start.

## Fix

`AWS_CONFIG_FILE` with `credential_process = aws_signing_helper credential-process …`
(role `galexie`, `templates/galexie-aws-config.j2`). The helper's JSON carries
`Expiration`; the SDK's credential cache asks again once it passes. The host
binary, the cert, the key and `aws-config` are mounted read-only; the container
runs as root, so it reads the 0600 key. The old unit and `/var/lib/galexie-box`
are removed by the role.

Tested on the box before the deploy, without touching the running container:

- the helper runs in the Galexie image (Ubuntu 24.04, `--read-only`) and returns
  a session with `Expiration` 12 h out;
- `stellar-galexie detect-gaps` with only `credential_process` as the source read
  the production bucket (201 of 201);
- the refresh inside one live process: a wrapper logged each call and reported
  `Expiration` 5 s out (the real session 900 s). One 20 s `detect-gaps` run
  over 62,528,000–65,930,000 called it 5 times, every 5.0 s, each right at
  the reported expiry, with no error.

## Ceiling

The SDK refreshes at expiry, not before it (the wrapper test above). An upload signed in the last
moment of a session and received after it can still get `ExpiredToken`; the
window is one request's latency every 12 h, against a certain stall before.
If it ever fires, the stall alarm shows it; the upgrade path is a wrapper
around the helper that reports `Expiration` a few minutes early.
