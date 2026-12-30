---
id: '0704'
title: 'BUG: an account page misses contract transactions the account signed but another account sent'
type: BUG
status: backlog
related_adr: ['0059']
related_tasks: ['0359', '0383', '0421']
tags: [priority-medium, effort-medium, area-indexer, area-clickhouse, accounts]
links:
  - https://github.com/stellar/wallet-backend/pull/739
history:
  - date: '2026-12-30'
    status: backlog
    who: karolkow
    note: >
      Found by comparing an account page with Stellar Expert. Decided: new
      transactions first, together with 0421; the backfill is measured before
      anyone decides on it.
---

# BUG: an account page misses contract transactions the account only signed

## Summary

A contract call can be sent by one account and authorized by another: a relayer
sends it, the user signs a Soroban authorization entry. When no token of the
user moves, the transaction is missing from the user's page. Example: a user
signs an `approve` that lets an application spend their USDC, a relayer sends
it, and the user's page does not show it.

## Current state

- Next: the write path (step 1), planned together with 0421.
- In force: new transactions first; the backfill waits for a measured time.
- In force: read who authorized from the ledger changes, never from the
  declared authorization entries (Context).

## Context

**Cause.** `transaction_participants` is built in
`crates/db-clickhouse/src/persist/stage.rs` from the transaction source, the
fee payer, the operations' sources and counterparties, token and NFT events,
and the invocations' callers. Nothing adds the account that authorized a call.
0359 and 0383, which set this list, do not mention it.

**Measured on mainnet, 2026-12-30** (public RPC and Horizon against ClickHouse):

| Sample                    | Successful contract transactions | Missing for a signer |
| ------------------------- | -------------------------------- | -------------------- |
| 100 ledgers over 7 days   | 7,395                            | 310                  |
| 95 ledgers over 12 months | 10,193                           | 1,632                |

- 1,629 of the 1,632 are `plant`, `batch_plant` and `batch_work` of one
  application, sent in waves, so the monthly share runs from 2% to 45%.
- The rest matters more to users: `approve` on USDC (5 in both samples) and
  `charge_batch` (4).
- In the 7-day sample no account was missing for a trustline or an offer
  change. 12 of 44,970 account-entry changes were: accounts whose sponsored
  reserve was released. Out of scope.
- Contract pages are complete: 145 of 145 signatures by contract wallets are in
  `contract_activity`.

**Others.** Horizon misses them too (0 of 60 sampled were in the signer's
history). Stellar Expert shows them. SDF's `wallet-backend` fixed the same gap
in the linked PR.

**Do not trust the declared entries.** The sender writes the authorization
entries, and the host never checks an entry that no `require_auth` matched. Read
from there, anyone could put a transaction into any account's history. After it
verifies a signature the host creates a nonce entry: a `ContractData` entry
whose key is `ScVal::LedgerKeyNonce`, owned by the signer. Only the host can
write it. This rule finds all 15 testnet transactions that started this task
(for example `39122586dc717a0a14feab3543dd820816897c43677311fa46031421f8c90966`).

**Why together with 0421.** Every participant also gets an `accounts` row with
the current ledger as `first_seen_ledger`, and that row wins. More participants
before 0421 means more accounts with a wrong first appearance.

## Implementation Plan

1. For a successful transaction, add the owner of every nonce entry it created
   to its participants, when the owner is a `G…` account. The source account's
   own authorization creates no nonce entry and is already a participant.
2. Measure how long a backfill takes on a few ledger ranges, and report the
   time and the row count. Whether to run it is a separate decision.
3. Check whether `credentials_signer` (`crates/xdr-parser/src/op_source.rs`),
   which names a contract's deployer from the declared entries, can be made to
   name someone who did not sign. Not tested yet.

## Acceptance Criteria

- [ ] A contract transaction sent by B and authorized by A is on A's page, with
      a test on a real transaction
- [ ] An authorization entry that no `require_auth` used adds no participant,
      with a test
- [ ] A failed transaction adds no signer
- [ ] On a new sample of at least 100 mainnet ledgers, no account that owns a
      created nonce entry is missing
- [ ] The backfill's time is measured and the decision on it is recorded
- [ ] The deployer check of step 3 has an answer, with a test or a new task
- [ ] **Docs updated** — `docs/architecture/database-schema/database-schema-overview.md`
      and `docs/architecture/indexing-pipeline/indexing-pipeline-overview.md`
      (what makes an account a participant)
- [ ] **API types regenerated** — N/A: the response shape does not change
