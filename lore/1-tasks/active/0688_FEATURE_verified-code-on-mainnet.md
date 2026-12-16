---
id: '0688'
title: 'FEATURE: Verified Code tab on mainnet — production verifier service, source archives of any published size'
type: FEATURE
status: active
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
---

# FEATURE: Verified Code tab on mainnet

## Summary

The Verified Code tab (task 0639) runs on testnet only, against the verifier
service's staging host. The service now has a production host,
`https://sv.blocksmith.co/api/query/v1`. Both networks move to it, and the tab
learns to show source archives larger than today's limits allow.

## Current state

- Done: production API and archives measured (below).
- In force: both networks read the production service; a failed lookup stays a
  500 (no tab, no chip), as in 0639.
- In force: the browser downloads the archive, checks its sha256 and unpacks
  it, with no size cap and no time limit. The API only names the archive.
- Three PRs: the browser module (#795), the tab reads through it and the API
  stops serving files, then the production address on both networks.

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
3. The tab's "BlockSmith" link points to the production docs page.

## Acceptance Criteria

- [ ] `CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ` and
      `CAA266MW2W4X2UOJRQFLJXEWC5TAZEGD42X4RXDOUAUYDJE4M7ZI6FYN` show the chip
      and their source on mainnet, with no error in the tab
- [ ] No reference to the staging host is left in code or configuration
- [ ] An archive that does not match `source_sha256` is an error, never shown
- [ ] **Docs updated** — `docs/architecture/backend/backend-overview.md` and
      `docs/architecture/frontend/frontend-overview.md`
- [ ] **API types regenerated** — if the API surface changes

## Out of scope

- A separate API status for an outage of the verifier service: 0 failed
  lookups in 30 days of testnet logs.
- Storing verification results or archives on our side.
