---
id: '0698'
title: 'FEATURE: the paid routes send the x402 facilitator an API key'
type: FEATURE
status: completed
related_adr: []
related_tasks: ['0682']
tags: [priority-medium, effort-small, layer-backend, layer-infra]
links: ['https://github.com/rumblefishdev/soroban-block-explorer/pull/812']
history:
  - date: 2026-12-17
    status: active
    who: karolkow
    note: >
      The x402 facilitator will require an API key on testnet, as it does on
      mainnet. Reverses decision 11 of 0682, which left the key out.
  - date: 2026-12-21
    status: active
    who: karolkow
    note: >
      The Lambda reads the key at cold start from a fixed secret name, as it
      reads its mTLS bundle and as the Prices API reads its key; no config
      field and no deploy-time reference.
  - date: 2026-12-21
    status: active
    who: karolkow
    note: >
      A failed read of the key stops the Lambda's start, as with its mTLS
      bundle. The secret therefore comes before the deploy.
  - date: 2026-12-22
    status: active
    who: karolkow
    note: >
      Reversed: the Lambda starts without the key and logs an error, so the
      rest of the API never depends on it.
  - date: 2026-12-23
    status: completed
    who: karolkow
    note: >
      The facilitator requires a key on testnet since 2026-12-23, and payments
      through the testnet API settle with ours.
---

# FEATURE: the paid routes send the x402 facilitator an API key

## Summary

The three paid routes of the testnet API (task 0682) settle payments through
the x402 facilitator, which refuses a payment without an API key on testnet
since 2026-12-23. The API sends one since #812.

## Current state

- Done: the testnet API reads its key at cold start and sends it (#812,
  deployed), and payments settle with the key required.
- In force: without the secret the Lambda starts and logs an error, and payments
  go without a key.

## Context

The facilitator ignored a key on testnet until 2026-12-23, so one sent early was
harmless. It turned the requirement on only after this API and the Prices API
both sent a key.

## Implementation Plan

1. The API Lambda reads the key at cold start from the secret
   `soroban/<env>/x402/api-key`, through the same extension as its mTLS bundle
   (#812). A local run takes `X402_API_KEY`.
2. A person creates the secret `soroban/testnet/x402/api-key` with an API key as
   plain text.
3. Compute is deployed with #812, which grants the Lambda read access. A new
   value takes effect at the next cold start.

## Acceptance Criteria

- [x] With a key, the facilitator gets it as `Authorization: Bearer`; without
      one the API still starts
- [x] The key shows in no log, template or commit
- [x] The testnet API sends a key, and a payment settles once the facilitator
      requires a key
- [x] **Docs updated** — `docs/architecture/backend/backend-overview.md` and
      `docs/architecture/infrastructure/infrastructure-overview.md`, in #812
- [x] **API types regenerated** — N/A, the paid routes are not in the OpenAPI
      document

## Implementation Notes

Two payments through the testnet API settled on 2026-12-23, after the
facilitator began to require a key:

- `5e980e7747d87c223bb50bde11e7208407d826208eaac6afb57ba77186aee4dc`, a call by
  hand;
- `280a9b9ba6d2d6043a3652a5dac1e2e610a316aac542949731c9977285255566`, the MCP
  end-to-end test of stellar-x402.

## Design Decisions

### Emerged

1. **The API sends a key**: reverses decision 11 of 0682, because the
   facilitator now requires one on testnet too.
2. **A key that cannot be read does not stop the Lambda**: it logs an error and
   the paid routes send no key, so the rest of the API never depends on it.
