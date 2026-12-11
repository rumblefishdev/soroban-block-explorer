---
title: 'Galexie on ch-prod-01: cold start, restart, overlap (2026-12-10)'
tags: ['galexie', 'restart', 'trial']
---

# Galexie on ch-prod-01: cold start, restart, overlap

Measured 2026-12-10 (task 0687), image `stellar/stellar-galexie@sha256:4c75a89b…`,
`append`, 16 GiB cap, CPU weight 256, `/data` on a Docker volume.

## Cold start (empty volume, scratch bucket)

| Step                                       | UTC              | Took         |
| ------------------------------------------ | ---------------- | ------------ |
| Start at ledger 65,924,290                 | 14:25:41         |              |
| Waiting for checkpoint 65,924,351's HAS    | → ~14:31         | ~6 min       |
| Download + verify 40 buckets               | → 14:45:09       | ~14 min      |
| Apply buckets (14.9 GB, 166.6 M entries)   | → ~14:51         | ~6 min       |
| First file; caught up with Horizon (lag 0) | 14:51 / 14:52:57 | 27 min total |

Peak while catching up: ~3 GiB memory, ~1 core. Volume 16 GB.

## Restart with the volume kept (`docker restart`)

| Step                                    | UTC               | Took          |
| --------------------------------------- | ----------------- | ------------- |
| Restart; resumes at newest file + 1     | 14:53:08–14:53:22 | 14 s          |
| Waiting for checkpoint 65,924,671's HAS | → 15:00:00        | ~6.5 min      |
| Download + verify 41 buckets            | → ~15:06:45       | ~6.5 min      |
| Apply buckets, replay buffered ledgers  | → 15:13:59        | ~7 min        |
| **Total**                               |                   | **20 m 51 s** |

Captive core keeps no ledger state across runs: every start catches up from the
next checkpoint (every 64 ledgers, ~6 min, plus the archives' publish delay) and
applies the whole bucket list again. The kept volume only shortens the download.
A restart therefore costs ~10–20 min depending on where in the checkpoint cycle
it falls. ECS: 25–62 min (empty disk). Not always: the recreate below resumed
from the volume's own state in 39 s.

The README's fail criterion "a restart takes ≥10 min" is not met; it has no
recorded source. Proposed instead: shorter than ECS's, and no gap in the files
(Galexie resumes at newest + 1 and back-fills from the archives). For Karol.

Every restart also fires `production-ingestion-stall` (newest indexed ledger
over 60 s old for 3 min), on ECS as on the box.

## Overlap on the production bucket

From 15:14 UTC the box writes `production-stellar-ledger-data` next to the ECS
task, replacing the 7-day scratch trial. `.config.json` of both is identical
(pubnet, zstd, 1 ledger a file, 64,000 a partition). `append` PUTs with
`If-None-Match: *`: whichever writer is second gets 412, no object and no S3
event, so the indexer and prices see each ledger once.

First hour: the box caught up at 15:34 UTC (~20 min after the switch, a second
restart with the volume). Its first 230 ledgers were `Skipped … (already
exists)`, ECS's; at the tip it then wrote 47 of 49 ledgers in 4 minutes, so it
uploads before the ECS task. `production-ingestion-stall` stayed OK; no alarm
changed state.

ECS `production-galexie-live` to `desiredCount 0` at 15:52 UTC (CDK diff: that
field only). From 15:52:30 to 15:56:49 the box uploaded 52 ledgers,
65,925,338–65,925,389, no gap, none skipped, last one equal to Horizon's;
`production-ingestion-stall` OK.

## Recreate after a clean stop (2026-12-11)

The credentials deploy (`ansible-playbook site.yml --tags galexie`) recreated the
container: Docker stopped the old one and started the new one at 10:32:22 UTC,
volume kept, same image.

| Step                                                          | UTC      | Took     |
| ------------------------------------------------------------- | -------- | -------- |
| Start; bucket's newest file 65,938,772, resumes at 65,938,773 | 10:32:22 |          |
| Core: "Assumed bucket-state for LCL 65,938,772" from disk     | 10:32:27 | 5 s      |
| Soroban state into memory                                     | 10:32:57 | 29.5 s   |
| Peers; consensus on 65,938,770–772 skipped, 773 applied       | 10:33:01 | 4 s      |
| **First file (65,938,773)**                                   | 10:33:01 | **39 s** |

No catchup from a checkpoint and no bucket download: the core's last closed
ledger on the volume was exactly the ledger before Galexie's resume point, so it
joined the network from there. The ingestion lag peaked at 45 s (10:33), under
the stall alarm's 60 s; the alarm did not change state. Files 65,920,000 to
65,938,788 complete, none skipped.

Why the 12-10 restart caught up from a checkpoint instead is not established.
A guess, untested: there the core's ledger and the bucket's newest file did not
line up (`docker restart` after the core had closed ledgers not yet uploaded).
One sample: it shows that a restart can take under a minute, not that it will.
