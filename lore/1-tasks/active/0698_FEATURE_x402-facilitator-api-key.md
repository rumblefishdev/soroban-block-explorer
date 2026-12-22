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
---

# FEATURE: the paid routes send the x402 facilitator an API key

## Summary

The three paid routes of the testnet API (task 0682) settle payments through
the x402 facilitator. It will soon refuse a payment without an API key on
testnet. The API must send one before that day, or every payment fails.

## Current state

- Done: the API reads a key at cold start and sends it (#812).
- Next: review and merge, then the deploy, a key and its secret. The test
  payment comes right after the facilitator starts to require a key: before
  that, a payment settles with a wrong key too, so it proves nothing.
- In force: without the secret the Lambda starts and logs an error, and payments
  go without a key.

## Context

The facilitator takes no key on testnet today and ignores one it gets, so a key
sent early is harmless. It turns the requirement on only after this API and the
Prices API both send a key.

## Implementation Plan

1. The API Lambda reads the key at cold start from the secret
   `soroban/<env>/x402/api-key`, through the same extension as its mTLS bundle
   (#812). A local run takes `X402_API_KEY`.
2. A person creates the secret `soroban/testnet/x402/api-key` with an API key as
   plain text.
3. Compute is deployed with #812, which grants the Lambda read access. A new
   value takes effect at the next cold start.

## Acceptance Criteria

- [ ] With a key, the facilitator gets it as `Authorization: Bearer`; without
      one the API still starts
- [ ] The key shows in no log, template or commit
- [ ] The testnet API sends a key, and a payment settles once the facilitator
      requires a key
- [ ] **Docs updated** — `docs/architecture/backend/backend-overview.md` and
      `docs/architecture/infrastructure/infrastructure-overview.md`, in #812
- [ ] **API types regenerated** — N/A, the paid routes are not in the OpenAPI
      document
