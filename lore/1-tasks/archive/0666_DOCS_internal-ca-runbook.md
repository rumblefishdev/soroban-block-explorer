---
id: '0666'
title: 'Runbook: the internal CA, client certificates and mTLS on ch-prod-01'
type: DOCS
status: completed
related_adr: []
related_tasks: ['0227', '0239', '0253', '0661', '0687', '0692', '0700']
tags: [infra, mtls, security, docs, priority-medium, effort-small]
links: []
history:
  - date: '2026-11-06'
    status: active
    who: stkrolikiewicz
    note: >
      Created after signing x402's CloudWatch agent CSR (2026-11-05) showed the
      CA docs are out of date: the key is in AWS Secrets Manager, not where they
      said, and no procedure covers signing a CSR made elsewhere.
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: >
      Moved onto develop and rechecked: the box's Roles Anywhere identities
      (0687, 0692), x402's metrics agent and monitoring VM, the renamed CH
      domain. The 0692 playbook run failed on a README that sent the operator
      to a shared-vault entry that does not exist, so every such reference in
      the repo is fixed too.
  - date: '2026-12-18'
    status: completed
    who: stkrolikiewicz
    note: >
      Two stacked PRs: the runbook (1 new file, ~1080 lines) and the
      references (15 files: 2 READMEs, 5 docs, 4 Ansible files, 2 CA
      scripts, 2 lore tasks). Tooling bugs spawned as 0700.
---

# Runbook: the internal CA, client certificates and mTLS on ch-prod-01

## Summary

One operator runbook for `soroban-internal-ca-2026` and every certificate it
signs: a developer's or service's ClickHouse access, a CSR made elsewhere (the
box's identities, x402's agents and monitoring VM), renewal, revocation, CA
rotation and troubleshooting. It also tells these certificates apart from the
server's other certificates and keys. No doc, script message or Ansible
comment sends anyone to a shared vault any more: the team has none, and
every secret is in AWS Secrets Manager.

## Stan teraz

- Done: the runbook (PR 1) and the references (PR 2, on top of PR 1).
  Facts checked against develop on 2026-12-18, the box, Roles Anywhere,
  stellar-x402 and soroban-infrastructure; `site.yml --syntax-check` passes.
- Next: nothing here; docs only, no deploy. The tooling bugs are 0700.
- In force: the operator env is `soroban/production/operator/env`, sourced
  fresh for every run; the CA key `soroban/production/ca/key`; the deploy
  SSH key `soroban/production/ops/deploy-ssh-key` (eu-central-1, account
  `750702271865`). `BORG_PASSPHRASE` lives in the env secret and on the box.

## Context

On 2026-11-05 x402 asked for its CloudWatch agent's CSR to be signed
(`CN=x402-cloudwatch-agent-production`, its key made on the server).
`issue-client-cert.sh` can't sign a CSR, the README sends the operator to a
shared-vault entry that doesn't exist, and `/dev/shm` doesn't exist on macOS.
The only other write-up was a scratch runbook from granting `dev_read` to two
developers.

On 2026-12-18 the 0692 playbook run stopped at the pre-flight: the README
named an `ansible-env` vault entry, which does not exist. The env and the CA
key were fetched from Secrets Manager instead, and the run passed. The CA
now signs five certificates that never reach ClickHouse: four IAM Roles
Anywhere identities (`galexie-box-production`, `indexer-box-production`,
`x402-cloudwatch-agent-production`, `x402-monitoring-vm-production`) and
`x402-metrics-agent-production`.

## Implementation Plan

### Step 1: The runbook (PR 1)

`docs/runbooks/internal-ca-and-certificates.md`: where everything lives, the CA
key on Linux and macOS, one section per use case, troubleshooting, and an
inventory of the server's other certificates and keys.

### Step 2: The references (PR 2)

`infra-hetzner/ca/README.md` on develop's version (it keeps "Signing a CSR
made on the box" and "Per-client rotation", which the roles' messages name),
`infra-hetzner/README.md`, the Ansible comments and pre-flight message, both
CA scripts' messages, `docs/deployment.md`, `docs/backups.md`,
`clickhouse-rbac.md`, `infrastructure-overview.md`, `live-tail-cutover.md` and
backlog task 0253. Every `source` of a saved env file becomes a fresh
fetch from Secrets Manager.

## Acceptance Criteria

- [x] Every use case has its commands, checked against `issue-client-cert.sh`,
      the Caddyfile, the playbook, the roles `galexie` and `ingestion` and
      the RBAC users.
- [x] A `git grep` for the old vault, its products and its entry names finds
      nothing outside `lore/1-tasks/archive`.
- [x] No doc tells the operator to source a saved env file.
- [x] **Docs updated** — `infrastructure-overview.md`, `clickhouse-rbac.md`:
      where the CA key and the operator env live; the system's shape is
      unchanged.
- [x] **API types regenerated** — N/A — no `crates/api/**` change.

## Design Decisions

### From Plan

1. **The runbook is the procedure; READMEs point to it.** The CA README
   keeps its overview and the sections the Ansible roles' messages name.

### Emerged

2. **Two stacked PRs** (runbook, then references) to keep each reviewable.
3. **No saved env file.** Every run sources the secret fresh; an edit goes
   through a `mktemp` file, written back only if the secret's version is
   unchanged, then shredded.
4. **Three more CA consumers documented**: the box's two Roles Anywhere
   identities and x402's metrics agent and monitoring VM (found in Roles
   Anywhere and soroban-infrastructure); a CA rotation now lists every copy
   of `ca.crt`.
5. **"Adding/Removing a developer" in `infra-hetzner/README.md` became
   pointers** to the runbook: their steps defaulted to `dev_shared` and
   handed keys over.
6. **`--tags caddy_reload` left in `clickhouse-rbac.md` and the live-tail
   runbook**: a tooling bug, out of scope (0700).
7. **No dated state in the runbook.** The repo is public: end dates, issue
   dates and gaps went, since the runbook's commands read them live, and
   tables became lists.

## Issues Encountered

- `source <(…)` loads nothing in macOS `/bin/bash` 3.2 (zsh works), so
  every doc loads the env with `eval "$(…)"`.
- The first draft said x402's certificate alarm was not deployed;
  `x402-production-certificate` exists. Removed.
- This task file matched its own grep criterion; reworded to name no vault.

## Future Work

- 0700: the tooling bugs in the runbook's "Known issues".
