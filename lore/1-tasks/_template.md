---
id: 'NNNN'
title: '[Title]'
type: FEATURE # BUG | FEATURE | RESEARCH | REFACTOR | DOCS
status: active # active | blocked | completed | backlog
related_adr: []
related_tasks: []
tags: []
links: [] # spawned from a GitHub issue? put its URL here (one task may list several)
history:
  - date: YYYY-MM-DD
    status: active
    who: your-id
    note: 'Task created'
---

# [Title]

## Summary

One paragraph describing what this task accomplishes and why it matters.

## Current state

Current state in 3–6 bullets, rewritten in place (never appended); history
goes to `notes/`.

- Done: [what is finished]
- Next: [the next step]
- In force: [decisions that still hold]

## Context

What problem are we solving? Why is this task needed?

## Implementation Plan

### Step 1: [Name]

Description of what to do.

### Step 2: [Name]

...

## Acceptance Criteria

- [ ] Criterion 1
- [ ] Criterion 2
- [ ] **Docs updated** — if this task implements or follows an ADR, the relevant
      files under `docs/architecture/**` are updated in the same PR per
      [ADR 0032](../2-adrs/0032_docs-architecture-evergreen-maintenance.md).
      Mark `N/A — reason` if the task does not change the shape of the system.
- [ ] **API types regenerated** — if this task changes anything under
      `crates/api/**`, `Cargo.{toml,lock}`, or `libs/api-types/**`, run
      `pnpm nx run @rumblefish/api-types:generate` and commit the resulting
      `libs/api-types/src/{openapi.json,generated/}` diff in the same PR.
      Mark `N/A — reason` otherwise. CI gate: `API types freshness`.

## Notes

Any additional context, links, or considerations.
