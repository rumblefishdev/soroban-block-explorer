---
id: '0701'
title: 'FEATURE: sell mainnet data for mainnet USDC through x402'
type: FEATURE
status: active
related_adr: []
related_tasks: ['0682', '0698']
tags: [priority-high, effort-small, layer-backend, layer-infra]
links: []
history:
  - date: 2026-12-22
    status: active
    who: karolkow
    note: >
      Stage 2 of 0682: api.sorobanscan.com sells mainnet data for mainnet USDC.
      It starts without one deadline for the whole paid request, which 0682
      required first.
---

# FEATURE: sell mainnet data for mainnet USDC through x402

## Summary

The testnet API sells three routes through x402 (task 0682). The production API
sells none, because the config check refuses mainnet. This task lifts the check
and turns the same three routes on in production.

## Current state

- Done: the config check takes the network each environment indexes.
  `production.json` sells on mainnet, to the account testnet pays too: one key
  serves both networks.
- Done: that account exists on mainnet with a USDC trustline since 2026-12-22.
- In force: a release after the merge starts the sale, so this is merged only
  when the facilitator is ready for mainnet's sellers:
  - its alarms and channels are in place (stellar-x402 0191, 0194, 0195). With
    one channel payments wait in line, and a buyer at its end can pay and get
    no data;
  - mainnet's facilitator knows the API key the testnet API already sends, and
    its owner is on the `basic` plan there. On `free` the sales stop after 1,000 payments a month, which one buyer can use up for 1 USDC.

## Context

0682 made mainnet wait for one deadline for the whole paid request. Without it a
very slow settlement can pass API Gateway's 29 s: the buyer pays 0.001 USDC and
gets no data. That loss is accepted at the start; the deadline can follow in the
`stellar-x402` crate. Such a `504` pages through `production-api-gateway-5xx`
(`docs/runbooks/api-5xx.md`).

0682 also asked for monitoring that tells a facilitator outage from ours. It is
left for later: a refused key or a stopped facilitator answers `402`, which the
5xx alarm doesn't count, so until then only the log tells.

## Implementation Plan

1. `infra/src/lib/x402.ts`: `x402.network` must be the network the environment
   indexes. Mainnet data still never sells for testnet USDC.
2. `x402` in `infra/envs/production.json`: the account, `stellar:pubnet`,
   0.001 USD. The testnet settings stay as they are.
3. A person creates the secret `soroban/production/x402/api-key` with the key
   the testnet API uses, since one key serves both networks (stellar-x402
   0196), then deploys `ApiGateway` before `Compute`. The plain release tag deploys
   `Compute` alone: the routes would then sell without their own request limit
   and share the whole API's.
4. One paid request on each of the three routes of `api.sorobanscan.com`, right
   after the deploy, and one on `api-testnet.sorobanscan.com`, all checked on
   chain. It is the only proof of the key, and the catalog lists a route only
   after a payment.

## Acceptance Criteria

- [x] The config check refuses one network's data for the other's USDC, and
      takes mainnet in production
- [ ] `api.sorobanscan.com/x402/v1/...` answers `402` with `stellar:pubnet`
- [ ] One payment settles on mainnet and the buyer gets the data
- [ ] The testnet API still sells on testnet
- [x] **Docs updated** — `README.md`, `docs/architecture/backend/backend-overview.md`
      and `docs/architecture/infrastructure/infrastructure-overview.md`
- [ ] **API types regenerated** — N/A, the paid routes are not in the OpenAPI
      document
