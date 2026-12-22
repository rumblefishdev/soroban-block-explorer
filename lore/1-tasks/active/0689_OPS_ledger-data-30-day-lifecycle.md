---
id: '0689'
title: 'OPS: 30-day lifecycle on production-stellar-ledger-data; ADR 0006 amended'
type: OPS
status: active
assignee: stkrolikiewicz
related_adr: ['0006']
related_tasks: ['0685', '0696']
tags: [priority-high, effort-small, layer-infra, ingestion, cost]
links: []
history:
  - date: '2026-12-16'
    status: backlog
    who: stkrolikiewicz
    note: 'Filed from 0685 stage 2 build plan, task 0.'
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: 'stellar-prices-api 0366 is on production. Rule, test, ADR and docs in a PR; not deployed.'
---

# OPS: 30-day lifecycle on production-stellar-ledger-data

## Summary

Apply 0685's decision 2 in S3: raw ledger files expire after 30 days. Until
the deploy nothing is deleted (ADR 0006): 616 GiB, +~85 GiB a month.

## Current state

- Done: the rule, its test, ADR 0006 and the docs. Not deployed.
- Next: merge only when deploying, in one sitting: once the rule is on
  `develop`, any `production-…-all` tag ships it too, at a time nobody picked.
  Right before the deploy, check that every file in the partitions that cross
  30 days by then is in the lake (empty output = all there; covers a deploy
  until ~2026-12-29):
  `for p in FC17FFFF--65536000-65599999 FC1705FF--65600000-65663999 FC160BFF--65664000-65727999; do comm -23 <(aws s3 ls s3://production-stellar-ledger-data/$p/ | awk '$3>0{print $4}' | sort) <(aws s3 ls --no-sign-request --region us-east-2 s3://aws-public-blockchain/v1.1/stellar/ledgers/pubnet/$p/ | awk '$3>0{print $4}' | sort); done`.
  Then deploy by hand from `develop`, after
  `make -C infra build`, in `infra/`:
  `AWS_PROFILE=soroban-admin pnpm exec cdk --app "node dist/bin/production.js" deploy Explorer-production-LedgerBucket --exclusively --require-approval broadening`.
  It does not stop to ask: the change touches no IAM. With `--exclusively`
  CDK also skips building the Rust Lambdas, which the `make` target does.
- **The first run deletes about 3.0 million files, 531 of 616 GiB, and cannot
  be undone**: versioning is off. Removing the rule only stops further
  deletions.
- In force: 30 days in S3 until stage 2; 14 days on the box after it (0690).

## Context

30 days covers the oldest of four weekly ClickHouse backups by ~2 days.
stellar-prices-api needed 35 days only until its 0366; since 2026-12-17 its
processor reads a missing file from the public lake.

## Checked on production, 2026-12-18 (read only)

**stellar-prices-api 0366 is live.** `prices-production-ledger-processor`
(updated 2026-12-17 13:27:21 UTC by the deploy of #462): the zip Lambda serves
has the function's own `CodeSha256`, and its binary holds the lake's bucket,
its prefix and both lake metrics. 19,030 runs since, 0 errors, at the tip. The
lake has not been needed in production yet: `LakeFallbackReads` was never
emitted.

**The whole bucket, listed** (15:40 UTC, every key compared with the lake):

|                                                 |     Files |    GiB |
| ----------------------------------------------- | --------: | -----: |
| All ledger files, 62,528,000–66,063,410, no gap | 3,535,411 | 616.22 |
| Older than 30 days (up to ledger 65,546,072)    | 3,018,073 | 531.43 |
| Left                                            |   517,338 |  84.79 |

- All 3,018,073 files to be deleted are in the public lake under the same key,
  none empty there. This compares keys and sizes above zero, not contents;
  that the lake gives equal rows was measured on 80,000 ledgers (0685).
- The only other object is Galexie's `.config.json` (155 bytes). It expires
  too, see Design Decisions.

**No reader needs a file older than 30 days.**

- Who may read: no bucket policy, and all IAM roles and users of the account
  listed. Five service roles have the bucket: the indexer's Lambda and box
  roles, the prices processor, Galexie on the box and on ECS.
- The indexer reads forward from `max(sequence) + 1` (2–5 s behind the tip),
  the processor from its cursor (at the tip), Galexie lists the newest key.
- `backfill-runner`, the API's transaction details, `docs/backfills.md` and
  the restore in `docs/backups.md` read `aws-public-blockchain` only.
- Not seen: past reads by people with admin or read-only access. The bucket
  has no access log, and the account no CloudTrail trail.

## Cost

S3 Standard in eu-central-1 is $0.0245 per GiB a month.

- Today $15.1 a month, growing by ~$2.1 every month (85 GiB a month).
- With the rule ~$2.1 a month, flat: **~$13 a month less from the start**,
  ~$38 a month less by December 2027 than a bucket that kept growing.
- The rule costs nothing: S3 charges neither for expiration nor for deletes,
  and stops charging for a file once it is due, even if it is removed later.

## Implementation Plan

1. Check 0366 is live: the processor's lake fallback is on production.
2. `infra/src/lib/stacks/ledger-bucket-stack.ts`: an `expiration` of 30 days
   on the bucket; its first run also removes the files already older.
3. Amend ADR 0006 (no lifecycle → 30 days, with the reason and the restore
   arithmetic); link 0685.
4. `cdk diff` shows only the lifecycle rule; deploy by hand (`docs/deployment.md`).

## Acceptance Criteria

- [x] stellar-prices-api 0366 is on production before the rule is deployed
- [ ] The bucket expires files after 30 days; the oldest object is ≤ 31 days
      old two days after the deploy (S3 promises no time for the removal, so
      the first run may take longer)
- [x] ADR 0006 amended
- [x] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (retention of raw files) and
      `docs/architecture/technical-design-general-overview.md` (it said
      "indefinitely")
- [x] **API types regenerated** — N/A — nothing under `crates/api/**`,
      `Cargo.{toml,lock}` or `libs/api-types/**`.

## Design Decisions

### Emerged

1. **The rule covers the whole bucket, `.config.json` included.** The box
   store's cleanup keeps that file (0690). Here it may go: Galexie v30.0.1
   reads it only at start and, when it is missing, writes it again from its own
   config (`PublishConfig` and `LoadSchema`, go-stellar-sdk v0.9.0; both
   Galexie configs set the schema). Keeping it would need a key-prefix filter,
   and the bucket would never empty for 0696.
