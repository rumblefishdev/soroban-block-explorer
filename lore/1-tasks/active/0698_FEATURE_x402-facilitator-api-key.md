---
id: '0698'
title: 'FEATURE: the paid routes send the x402 facilitator an API key'
type: FEATURE
status: active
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
---

# FEATURE: the paid routes send the x402 facilitator an API key

## Summary

The three paid routes of the testnet API (task 0682) settle payments through
the x402 facilitator. It will soon refuse a payment without an API key on
testnet. The API must send one before that day, or every payment fails.

## Current state

- Done: the API reads a key at cold start and sends it (#812).
- Next: review and merge, then a key and its secret.
- In force: no key is sent until the secret exists; each cold start without it
  logs one warning.

## Context

The facilitator takes no key on testnet today and ignores one it gets, so a key
sent early is harmless. It turns the requirement on only after this API and the
Prices API both send a key.

## Implementation Plan

1. The API Lambda reads the key at cold start from the secret
   `soroban/<env>/x402/api-key`, through the same extension as its mTLS bundle
   (#812). A local run takes `X402_API_KEY`.
2. Compute is deployed with #812, which grants the Lambda read access.
3. A person creates the secret `soroban/testnet/x402/api-key` with a testnet key
   as plain text. The next cold start picks it up; no deploy.

## Acceptance Criteria

- [ ] With a key, the facilitator gets it as `Authorization: Bearer`; without
      one the API behaves as before
- [ ] The key shows in no log, template or commit
- [ ] The testnet API sends a key, and a payment with it settles
- [ ] **Docs updated** — `docs/architecture/backend/backend-overview.md` and
      `docs/architecture/infrastructure/infrastructure-overview.md`, in #812
- [ ] **API types regenerated** — N/A, the paid routes are not in the OpenAPI
      document
