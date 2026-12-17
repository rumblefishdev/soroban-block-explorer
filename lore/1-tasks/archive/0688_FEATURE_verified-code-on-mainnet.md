---
id: '0688'
title: 'FEATURE: Verified Code tab on mainnet — production verifier service, source archives of any published size'
type: FEATURE
status: completed
related_adr: ['0052']
related_tasks: ['0639']
tags: [priority-medium, effort-small, layer-api, layer-frontend, layer-infra]
links:
  - https://sv.blocksmith.co/api/query/v1/docs
  - https://sv.blocksmith.co/api/query/v1/openapi.json
history:
  - date: 2026-12-16
    status: active
    who: karolkow
    note: >
      The verifier service used by 0639 now runs on a production host, the
      condition 0639 set for mainnet. Production API and all published
      archives measured before any code.
  - date: 2026-12-16
    status: completed
    who: karolkow
    note: >
      Live on mainnet with production-2026.12.16-1 (PRs 795, 796, 798, 800,
      801, 804-808, 810). Both contracts show their source; all 84 verified
      programs that run on mainnet match the verifier's data.
---

# FEATURE: Verified Code tab on mainnet

## Summary

The Verified Code tab (task 0639) runs on testnet only, against the verifier
service's staging host. The service now has a production host,
`https://sv.blocksmith.co/api/query/v1`. Both networks move to it, and the tab
learns to show source archives larger than today's limits allow.

## Current state

- Done: live on testnet and mainnet since 2026-12-16.
- In force: both networks read the production service; after a failed lookup
  the tab stays, with the error and "Try again" inside.
- In force: the browser downloads the archive, checks its sha256 and unpacks
  it, with no size cap and no time limit. The API only names the archive.

## Context

Measured 2026-12-16, read-only:

- The production OpenAPI document equals staging's. `/wasms/{hash}` answered
  200 for 124 of 124 hashes, median 0.55 s, at most 0.76 s.
- Production holds one verifier and 124 verified programs, all with published
  source: 46 archives, every one matching its `source_sha256`.
- On mainnet 84 of these programs run in 145 contracts.
- **The address alone is not enough.** Archives are now whole repositories
  (audits, images, front-end code). 20 of 46 exceed the limits `archive.rs` had then
  (10 MiB packed, 4 MiB unpacked, set by AWS Lambda's 6 MB response): 54 of
  the 145 contracts would show the "Verified source" chip and an error in the
  tab. Largest archive: 51.9 MB packed, 66.3 MB unpacked, 1,363 files.
- Every archive allows cross-origin reads (`access-control-allow-origin: *`).
- Staging: most archives on `results.dev.sv.blocksmith.co` answer 404, so the
  testnet tab shows errors today.
- Testnet on the production service: 70 verified programs instead of 183.
  2,809 contracts keep the chip instead of 288,528; 284,727 of those are
  copies of one program.

## Implementation Plan

1. The browser reads the archive, so the Lambda response limit no longer
   applies. `GET /contracts/{id}/verified-source` is removed.
2. `sourceVerificationApiUrl` = the production host in `testnet.json` and
   `production.json`; the infra test that forbids it on production changes.
3. The tab's "BlockSmith" link points to the production home page.

## Acceptance Criteria

- [x] `CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ` and
      `CAA266MW2W4X2UOJRQFLJXEWC5TAZEGD42X4RXDOUAUYDJE4M7ZI6FYN` show the chip
      and their source on mainnet, with no error in the tab
- [x] No reference to the staging host is left in code or configuration
      (the only one left is in this file's Context)
- [x] An archive that does not match `source_sha256` is an error, never shown
- [x] **Docs updated** — `docs/architecture/backend/backend-overview.md` and
      `docs/architecture/frontend/frontend-overview.md`
- [x] **API types regenerated** — `/verified-source` and `format` removed

## Out of scope

- A separate API status for an outage of the verifier service: 0 failed
  lookups in 30 days of testnet logs.
- Storing verification results or archives on our side.

## Implementation Notes

- `sourceArchive.ts` downloads, checks the sha256 and unpacks (`modern-tar`,
  `fflate`); the format is read from the first bytes.
- `builtPackage.ts` finds the package that the recipe names and opens its
  library file; when the archive does not settle it, the tab says so.
- `hiddenCharacters.ts` writes out every character that shows nothing.

Measured after the release, released code in Chrome:

- 46 of 46 archives, 13,629 files: 12,763 text files equal to an independent
  reading of the archive, 866 binary files named as such. Each of 2,579,069
  non-empty lines stands on the row of its own number.
- API against the verifier's data: 146 contracts, 876 fields, 0 differences.
- Empty lines in the Go files are in the source (12.8 % of the lines in the
  Chainlink archive).

## Issues Encountered

- **Local Lambda build**: Rust 1.98 and later pass a linker flag that
  cargo-zigbuild's zig refuses. The build needs 1.97.1, the version CI pins.
- **A pull request merged into another feature branch** instead of `develop`;
  its commits went in again as PR 810.

## Design Decisions

### From Plan

1. **The browser reads the archive**: the Lambda response limit no longer
   applies, and `/verified-source` is gone.
2. **Both networks read the production service**; staging is not used.

### Emerged

3. **The built package opens first**: 84 of 124 programs opened another
   package with the old rule.
4. **A failed lookup keeps the tab**: a missing tab reads as "not verified".
5. **No new checks on the verifier's data**: the sha256 comparison and the
   archive host check stay, nothing is added.
6. **No size cap and no time limit** on the download; a bar shows progress.

## Future Work

- Syntax colours for the other languages in the archives. No task yet.
