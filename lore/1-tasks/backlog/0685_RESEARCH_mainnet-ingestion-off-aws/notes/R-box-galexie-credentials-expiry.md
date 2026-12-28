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

## Expiration reported 5 min early

The SDK refreshes at expiry, not before it (the wrapper test above). An upload
signed in the last moment of a session and received after it would still get
`ExpiredToken`, and Galexie exits on it. So `credential_process` is a script
(`templates/galexie-credential-process.j2`, `/etc/galexie-box/credential-process`)
that runs the helper and moves `Expiration` back 300 s, taken from the session
itself, so a profile that caps the session shorter stays covered. Added before
the second deploy after Oskar's review of PR #789 (2026-12-11).

Tested on the box, in the Galexie image with the production mounts:

- the script's `Expiration` 2026-12-11T22:13:10Z, the helper's, called a second
  later, 22:18:11Z: 301 s apart;
- `detect-gaps` with the script as the only source read 30,001 of 30,001
  ledgers (65,900,000–65,930,000);
- without the key directory the helper fails and the script exits 1, printing
  nothing, so the SDK reports the error instead of a session.

Deployed 2026-12-11 10:32 UTC (commit `f1057da3`): Galexie read the bucket's
manifest through the script at 10:32:23 and uploaded 65,938,773 at 10:33:01;
the old unit and `/var/lib/galexie-box` are gone. The first refresh is due at
~22:27 UTC (12 h minus 5 min).

The SDK reads `aws-config` only at start, the script at every refresh: a change
to the script reaches the running container, a change to `aws-config` needs a
recreate.
