---
title: 'Step 3 without a sidecar: Container Insights off, no Galexie disk alarm'
type: synthesis
status: mature
spawned_from: README.md
spawns: []
tags: ['monitoring', 'cloudwatch', 'galexie', 'cost']
links:
  - notes/R-sidecar-2026-12-02.md
history:
  - date: '2026-12-03'
    status: mature
    who: stkrolikiewicz
    note: Decided before the review of #777; the code changed in the same PR.
---

# Step 3 without a sidecar: Container Insights off, no Galexie disk alarm

The 2026-12-02 plan fed the disk alarm from a sidecar. Dropped before review,
because:

- a full disk stops the export, and `production-ingestion-stall` pages on
  that (rule 3), the same reasoning 0674 used for Galexie's memory;
- the disk sat at 28–31 GB of 100 GiB, flat, over 30 days of Container
  Insights (read 2026-12-03 before it goes; 26.5–30.5% over 57 days in
  `health.md`);
- Galexie may move to the Hetzner box, where the host disk already has
  an alert (stellar-x402 `x402-disk-root`), and the sidecar would be
  thrown away;
- no task-definition change, so the deploy does not restart Galexie.

Lost: the early warning before the disk is full. A full disk now shows as
a stall; the fix is a larger `galexieEphemeralStorage` and a deploy, and
the indexer catches up from its cursor.
