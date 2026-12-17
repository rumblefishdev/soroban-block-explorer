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
---

# FEATURE: the paid routes send the x402 facilitator an API key

## Summary

The three paid routes of the testnet API (task 0682) settle payments through
the x402 facilitator. It will soon refuse a payment without an API key on
testnet. The API must send one before that day, or every payment fails.

## Current state

- Done: the API can send a key, and the infra can pass it one (#812).
- Next: review and merge, then a key, its secret and the config field.
- In force: no key is sent until the config names a secret.

## Context

The facilitator takes no key on testnet today and ignores one it gets, so a key
sent early is harmless. It turns the requirement on only after this API and the
Prices API both send a key.

## Implementation Plan

1. `X402_API_KEY` becomes an optional setting of the paid routes (#812).
2. A person creates a Secrets Manager secret with a testnet key as plain text.
3. `x402.apiKeySecretName` in `infra/envs/testnet.json` names that secret, and
   Compute is deployed.

## Acceptance Criteria

- [ ] With a key, the facilitator gets it as `Authorization: Bearer`; without
      one the API behaves as before
- [ ] The key shows in no log, template or commit
- [ ] The testnet API sends a key, and a payment with it settles
- [ ] **Docs updated** — `docs/architecture/backend/backend-overview.md` and
      `docs/architecture/infrastructure/infrastructure-overview.md`, in #812
- [ ] **API types regenerated** — N/A, the paid routes are not in the OpenAPI
      document
