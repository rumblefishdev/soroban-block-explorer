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
- Next: that account created on mainnet with a USDC trustline, then the
  facilitator's mainnet key in its secret.
- In force: this is merged only when both exist. A release after that merge
  starts the sale.

## Context

0682 made mainnet wait for one deadline for the whole paid request. Without it a
very slow settlement can pass API Gateway's 29 s: the buyer pays 0.001 USDC and
gets no data. That loss is accepted at the start; the deadline can follow in the
`stellar-x402` crate.

## Implementation Plan

1. `infra/src/lib/x402.ts`: `x402.network` must be the network the environment
   indexes. Mainnet data still never sells for testnet USDC.
2. `x402` in `infra/envs/production.json`: the account, `stellar:pubnet`,
   0.001 USD. The testnet settings stay as they are.
3. A person creates the secret `soroban/production/x402/api-key` with a mainnet
   key, then deploys.
4. One paid request on `api.sorobanscan.com` and one on
   `api-testnet.sorobanscan.com`, both checked on chain.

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
