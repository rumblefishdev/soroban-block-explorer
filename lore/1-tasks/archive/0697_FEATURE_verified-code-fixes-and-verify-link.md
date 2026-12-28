---
id: '0697'
title: 'FEATURE: Verified Code tab — three page fixes and a link to the verifier'
type: FEATURE
status: completed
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
  - date: 2026-12-17
    status: completed
    who: karolkow
    note: >
      Live on mainnet with production-2026.12.17-1-web (PRs 813, 815, 816,
      819). Three page fixes, the link in the page header and colours for the
      other languages in the archives. 717 web tests pass.
---

# FEATURE: Verified Code tab — three page fixes and a link to the verifier

## Summary

The Verified Code tab is live on both networks (task 0688). Three defects show
only when its parts are read together. Contract pages without a verified source
also get a link to the verifier's submission page, so that an author knows
where to send the source.

## Current state

- Done: live on testnet and mainnet since 2026-12-17.
- In force: a verification counts only for the WASM hash on the page; the link
  shows on every contract that runs a WASM and has status `none`.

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

- [x] "Verified source" shows only when the verification is about the WASM hash
      on the page
- [x] After a failed lookup the tab stays also while the lookup is repeated
- [x] On a phone a picked file is shown from its first line
- [x] A contract with its own code and status `none` links to the verifier;
      built-in asset contracts and verified contracts do not (a contract that
      runs another contract's code links too)
- [x] **Docs updated** — `docs/architecture/frontend/frontend-overview.md`
- [x] **API types regenerated** — N/A, the API does not change

## Implementation Notes

- `ContractDetailPage.tsx`: one comparison of the two WASM hashes, one
  condition that keeps the tab during a repeated lookup, and the link.
- `VerifySourceLink.tsx`: the link, after the contract id.
- `SourceBrowser.tsx`: on a phone the page scrolls to the "Files" row, which
  does not move while the tree folds.
- `CodeHighlight.tsx`: Go, TypeScript, JavaScript, YAML, SQL, Python, Solidity,
  SVG, HTML, XML, CSS and Dockerfiles. Coloured files in the 46 published
  archives: 53 % before, 91 % after; the text of the files does not change.

Checked after the release: the page served on mainnet is byte for byte the
build of the tagged commit. Before it, in Chrome at 1280 and 390 px against
production data: an unverified contract has the link and no tab, a verified one
the chip and the tab and no link. Not checked: a real phone, Safari, Firefox.

Measured for the first fix: 38 upgrades to or from verified code in about 30
days, of 1,325 upgrades in all.

## Issues Encountered

- **The first fix grew with rare cases**: an answer per WASM hash and a second
  guard were added, then removed. One comparison prevents the false claim.
- **Known limit**: after an upgrade the tab can be missing until the page is
  reloaded, or asks again when the reader returns to it after 5 minutes.
- **Known limits of Prism**: mixed colours after a blank line in a YAML block
  (43 of 260 files); code and strings swapped in 3 Go and TypeScript files.

**Modified tests:** `SourceBrowser.test.tsx` and `CodeHighlight.test.tsx` got new
cases; no existing expectation changed.

## Design Decisions

### From Plan

1. **A verification about other code counts as no answer**: a missing claim is
   better than a false one.
2. **After a failed lookup the tab stays** while the lookup is repeated.

### Emerged

3. **The link stands in the page header**, as plain text after the contract id.
   A chip reads as a property of the contract; a button is too strong.
4. **Contracts whose code another contract sets have the link too**: they also
   get the tab once that code is verified.
5. **Shell files stay without colours**: Prism misreads nested quotes, which 54
   of 122 scripts use.
