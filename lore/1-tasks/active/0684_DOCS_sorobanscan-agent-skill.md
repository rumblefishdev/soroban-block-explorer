---
id: '0684'
title: 'Agent skill for the paid SorobanScan routes, listed on skills.stellar.org'
type: DOCS
status: active
related_adr: []
related_tasks: ['0682']
tags: [effort-small, priority-medium, x402, agents, docs]
links:
  - https://skills.stellar.org
  - https://github.com/stellar/stellar-dev-skill/blob/main/site/src/data/skills.ts
  - https://github.com/rumblefishdev/stellar-prices-api/blob/develop/skills/stellar-prices-api/SKILL.md
history:
  - date: 2026-12-01
    status: active
    who: adamkoot
    note: >
      Created and started. Item 5 of the M1/M2 polish list: a skill that teaches an agent to
      buy SorobanScan data per request (0682's routes), listed on skills.stellar.org like the
      Prices API's.
---

# Agent skill for the paid SorobanScan routes, listed on skills.stellar.org

## Summary

0682 sells three routes per request through x402, with no key: a transaction, a contract's
events and its interface, 0.001 USDC each, on testnet. An agent finds them only through the
stellar-x402 catalog. A `SKILL.md` in this repository teaches an agent to use them, and a card
on skills.stellar.org points to it, as the Prices API's skill does
(stellar-prices-api task 0318, stellar/stellar-dev-skill#141).

## Stan teraz

- Done: task created.
- Next: `skills/sorobanscan-api/SKILL.md` + `LICENSE`, recipes run on testnet, fresh agents.
- In force (akot, 2026-12-01): SorobanScan's API is offered to the public only through
  agentic payments (pay per request), described as a testnet preview; the skill pays with the
  stellar-x402 MCP tools when the agent has them, else with a script on the upstream
  `@x402/fetch` (our MCP server and SDK are not on npm); the skill lives here; the card's PR to
  stellar/stellar-dev-skill goes from akot's account after this reaches `master`.

## Context

- Routes (0682, `crates/api/src/x402.rs`): `GET https://api-testnet.sorobanscan.com/x402/v1/`
  `transactions/{hash}`, `contracts/{contract_id}/events` (`limit`, `cursor`) and
  `contracts/{contract_id}/interface`. Testnet data, paid in testnet USDC.
- A refused request is not settled: `400`, `404` (`no_data` when the answer would be empty),
  `503 heavy_unavailable`.
- The skill on skills.stellar.org is served raw from GitHub, so it reaches agents from `master`
  (with the next release).
- The Prices API's skill gets the same pay-per-request section in stellar-prices-api 0358
  (spike there: the upstream `@x402/fetch` 2.32 paid SorobanScan's `events`, testnet
  `dda9f6b2d9e91a15b6649809d69e3060c7e60eaa286efa3ca79abf777218710f`).

## Implementation Plan

1. `skills/sorobanscan-api/SKILL.md` (MIT, its own `LICENSE`): when to use it, the three
   routes, the MCP tools, the script, refusals, the fields of each answer.
2. Run every recipe verbatim against `api-testnet.sorobanscan.com`; a fresh agent with the
   skill, once with the MCP tools and once without.

## Acceptance Criteria

- [ ] `skills/sorobanscan-api/SKILL.md` exists; every recipe in it ran verbatim against
      testnet (transaction hashes in this file)
- [ ] A fresh agent with only the skill and a testnet buyer key buys a contract's events, once
      with the stellar-x402 MCP tools and once with the script
- [ ] Released to `master`: the raw URL serves the skill
- [ ] **Docs updated** — N/A: no change to the shape of the system; the routes are 0682's and
      `docs/architecture/backend/backend-overview.md` already describes them.
- [ ] **API types regenerated** — N/A: nothing under `crates/api/**`, `Cargo.*` or
      `libs/api-types/**` changes.
