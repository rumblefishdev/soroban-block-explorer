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
  - date: '2026-12-03'
    status: mature
    who: stkrolikiewicz
    note: After Karol's review of #777, how a full disk differs from an OOM.
---

# Step 3 without a sidecar: Container Insights off, no Galexie disk alarm

The 2026-12-02 plan fed the disk alarm from a sidecar. Dropped before review,
because:

- a full disk stops the export, and `production-ingestion-stall` pages on
  that (rule 3);
- the disk sat at 28–31 GB of 100 GiB, flat, over 30 days of Container
  Insights (read 2026-12-03 before it goes; 26.5–30.5% over 57 days in
  `health.md`);
- Galexie may move to the Hetzner box, where the host disk already has
  an alert (stellar-x402 `x402-disk-root`), and the sidecar would be
  thrown away;
- no task-definition change, so the deploy does not restart Galexie.

Not the same as memory in 0674. After an OOM ECS replaces the task and the
export resumes by itself. A full disk does not end the task: in 2026-07 the
`pgrep` health check stayed healthy and the export stayed stopped until the
disk was raised (tasks 0286, 0342). The stall alarm pages either way; only
the memory case recovers alone.

Lost: the early warning before the disk is full. A full disk now shows as
a stall that stays; the fix is a larger `galexieEphemeralStorage` and a
deploy, and the indexer catches up from its cursor (`health.md`, "doorbells
are at 0"). The stall alarm becomes the disk's only witness, so the
`-CloudWatch` deploy waits for it to page and recover once (0674's planned
pause).
