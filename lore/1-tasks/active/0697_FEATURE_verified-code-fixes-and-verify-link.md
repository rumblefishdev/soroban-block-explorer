---
id: '0697'
title: 'FEATURE: Verified Code tab — three page fixes and a link to the verifier'
type: FEATURE
status: active
related_adr: []
related_tasks: ['0639', '0688']
tags: [priority-medium, effort-small, layer-frontend]
links: []
history:
  - date: 2026-12-17
    status: active
    who: karolkow
    note: >
      A review of the finished 0688 as a whole found three page defects that
      the reviews of its single PRs missed. The verifier asked for a link to
      its submission page.
---

# FEATURE: Verified Code tab — three page fixes and a link to the verifier

## Summary

The Verified Code tab is live on both networks (task 0688). Three defects show
only when its parts are read together. Contract pages without a verified source
also get a link to the verifier's submission page, so that an author knows
where to send the source.

## Current state

- Next: the three fixes, then the link.
- In force: every change is in the web app only; the API does not change.

## Context

Reproduced 2026-12-17 on `develop` at 7f6d25ee0:

- **Stale verified claim.** The page is open, the contract is upgraded, and the
  lookup for the new code fails or still comes from the cache. The page shows
  the new WASM hash beside the "Verified source" chip of the old one. Nothing
  compares the two hashes.
- **The tab disappears during a repeated lookup.** After a failed lookup the
  tab stays, with the error inside (task 0688). When the reader returns to the
  window the lookup runs again, and the tab is gone until it ends.
- **Phone: a picked file opens past its start.** The page scrolls while the
  file tree still folds, and the sticky header is not counted. At 375 px
  `Cargo.toml` opens at line 18 (4 of 4 runs).

Mainnet holds 173,895 contracts with their own code; 146 have a verified source.

## Implementation Plan

### Step 1: the three fixes

One PR, one commit per fix, each with its test.

### Step 2: the link

`https://sv.blocksmith.co/verify` on the page of a contract whose verification
status is `none`. The place on the page is an open design choice.

## Acceptance Criteria

- [ ] "Verified source" shows only when the verification is about the WASM hash
      on the page
- [ ] After a failed lookup the tab stays also while the lookup is repeated
- [ ] On a phone a picked file is shown from its first line
- [ ] A contract with its own code and status `none` links to the verifier;
      built-in asset contracts and verified contracts do not
- [ ] **Docs updated** — `docs/architecture/frontend/frontend-overview.md`
- [ ] **API types regenerated** — N/A, the API does not change
