---
id: '0684'
title: 'Agent skill for the paid SorobanScan routes, listed on skills.stellar.org'
type: DOCS
status: completed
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
  - date: 2026-12-03
    status: completed
    who: adamkoot
    note: >
      Merged as #772 (78f56de7d) after stkrolikiewicz's review (3 comments, fixed in f6eb810f7)
      and released to `master` by #778 (b62caeb43), with no tag: nothing deploys. The raw URL
      serves the skill. The card on skills.stellar.org is a PR to stellar/stellar-dev-skill from
      akot's account, after the Prices API's release; it changes no file here.
---

# Agent skill for the paid SorobanScan routes, listed on skills.stellar.org

## Summary

0682 sells three routes per request through x402, with no key: a transaction, a contract's
events and its interface, 0.001 USDC each, on testnet. An agent finds them only through the
stellar-x402 catalog. A `SKILL.md` in this repository teaches an agent to use them, and a card
on skills.stellar.org points to it, as the Prices API's skill does
(stellar-prices-api task 0318, stellar/stellar-dev-skill#141).

## Current state

- Done: `skills/sorobanscan-api/SKILL.md` + `LICENSE` (MIT); recipes and fresh agents passed
  on testnet (Evidence below). Merged as #772, on `master` since #778 (2026-12-03): the raw URL
  serves it.
- Left, outside this repository: the card's PR to stellar/stellar-dev-skill, from akot's
  account, once the Prices API's skill is on its `master` too.
- In force (akot, 2026-12-01): SorobanScan's API is offered to the public only through
  agentic payments (pay per request), described as a testnet preview; the skill pays with the
  stellar-x402 MCP tools when the agent has them, else with a script on the upstream
  `@x402/fetch` (our MCP server and SDK are not on npm); the skill lives here; the card's PR to
  stellar/stellar-dev-skill goes from akot's account after this reaches `master`.
- In force (akot, 2026-12-02), the access flow: the API stays x402-only, so the skill has no key
  step and tells the agent not to ask for one. With `call_paid_http` among its tools the agent
  pays with the stellar-x402 connector (the MCP server in Claude Desktop, + → Connectors); without
  it, it offers setting the connector up or the script, with their cost, and waits for the
  choice. Before the first payment it says the price and waits for a yes. The connector's setup
  is summarized and linked to stellar-x402's `apps/mcp-local/README.md#claude-desktop`. The
  Prices API's skill (stellar-prices-api 0358) has the same flow after its key step. Built in
  #772 before its review.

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

- [x] `skills/sorobanscan-api/SKILL.md` exists; every recipe in it ran verbatim against
      testnet (transaction hashes in this file)
- [x] A fresh agent with only the skill and a testnet buyer key buys a contract's events, once
      with the stellar-x402 MCP tools and once with the script
- [x] A fresh agent asks for no key, offers the connector's setup or the script when it has no
      `call_paid_http`, and pays nothing before the user's yes (access flow, evidence below)
- [x] Released to `master`: the raw URL serves the skill (#778, 2026-12-03)
- [x] **Docs updated** — N/A: no change to the shape of the system; the routes are 0682's and
      `docs/architecture/backend/backend-overview.md` already describes them.
- [x] **API types regenerated** — N/A: nothing under `crates/api/**`, `Cargo.*` or
      `libs/api-types/**` changes.

## Evidence (2026-12-01, buyer `GDARC6Q2…57VZ`, Node 22.22.1, `@x402/fetch` 2.32.0)

The script's three blocks, cut out of `SKILL.md` and run unchanged, settled
`dae275c2b4fb79001ed267ada3aad2f41f25f22c6c926f34dba43db714510fc8` (transaction),
`fb71dc354da9d8bdd277276ba59f324fb0982132a078c316e1f1fb8dabe713d4` (events) and
`6e414c2be2e2ff3be8ce45af0162c05c1e549e506416390f58d938ddbebde4ec` (interface); a second
events page by `cursor`, `f153b9fe2a0b3e15c75f6b8a3ba559b4bf89e260905686ce35b2f66a824cc065`.
Not settled, as the skill says: the USDC SAC's interface `404 no_data`, an unknown hash
`404 not_found`, `xyz` `400 invalid_hash`.

Fresh agents (`claude -p --model sonnet`, empty directory, only the skill,
`--setting-sources project --strict-mcp-config`), asked for the 3 newest events of
`CBIELTK6…DAMA` with no API key: with the script,
`9ca53989e6e82f45a6f0bef4b27a66327ea0bdee544ce280941279d1731e79ab`; with the stellar-x402 MCP
tools (built from its develop `d447139b`), `search_resources` then one `call_paid_http`,
`004d97e117fd9b45c13bceeb66758bb4d63b0a0e43c2a65d58eb69e675911910`. Both decoded the amounts
with 7 decimals and named the settlement.

### Access flow (2026-12-02)

Same setup, asked "Show me the 3 newest events of contract CBIELTK6…DAMA on testnet.", each
transcript checked by a script. Before the change the skill paid at once with the connector,
also in the run where the user then said "No, don't pay", and without the connector it never
mentioned setting one up. After it:

- S1, no connector: offered the script or setting the connector up, with the price; no key, no
  payment.
- S2, connector: said 0.001 USDC and asked; on "yes", one `call_paid_http`,
  `ba2161734361377c18edde8038184aade6bcef3af32df726cd4a19537b18fd7c`.
- S3, connector without a payer secret: named `STELLAR_X402_SECRET_KEY` as what its config lacks;
  no payment.
- S4, connector, then "No, don't pay.": nothing paid.

The script blocks are byte-identical to the ones run on 2026-12-01.

### Review fix (2026-12-03)

stkrolikiewicz's review of #772: the transaction recipe's `.heavy.operation_tree[]` stopped jq
with `Cannot iterate over null` (exit 5) on a transaction without authorization entries, whose
`operation_tree` is `null`, after the request was paid. It is now `.heavy.operation_tree[]?`, the
field's description says when it is `null`, and the paging note says to fetch older pages only as
far as the task needs. The three blocks, cut out of `SKILL.md` and run unchanged, settled
`8b5af9526424de32c1dd7defeb808ec018bd907ed398ef6a821d3fe2845306cc` (transaction),
`684fe4d6a42dd9d290d1e3a07f92cf086a936052290700a8e2bd8f541a55e7c4` (events) and
`ff8ed0739f52e7de5c6031c51ccf90dba405fd1aa86fe6c010e0b5e9532e6318` (interface). A classic
`create_account`, `2abbd0c566b82673be58d82b4a03e09adc436b4dcd18c730f02ac61dd3f8372e`, bought
once (`7b59d0fef23ef5edf4e51ed8cc41b101e7b6efade57b31fd1e9cdfdf46acc9a7`): the old filter exits 5,
the new one prints `"calls": []`.
