---
id: '0700'
title: 'Fix the CA and playbook tooling bugs the CA runbook works around'
type: BUG
status: backlog
related_adr: []
related_tasks: ['0666', '0687', '0692']
tags: [infra, mtls, ansible, priority-low, effort-small]
links: []
history:
  - date: '2026-12-18'
    status: backlog
    who: stkrolikiewicz
    note: >
      Spawned from 0666 future work: the runbook's "Known issues in the
      tooling" lists them, with the workaround for each.
---

# Fix the CA and playbook tooling bugs the CA runbook works around

## Summary

`docs/runbooks/internal-ca-and-certificates.md`, "Known issues in the
tooling", documents bugs that the runbook steps around. Fix them, then drop
each workaround and its bullet from the runbook.

## Current state

- Done: nothing; each bug is described in the runbook with its workaround.
- Next: pick the bugs that bite in routine work first (`caddy_reload`,
  `--tags galexie`).

## Context

Found while writing and rechecking the runbook (task 0666, 2026-11-06 and
2026-12-18).

## Implementation Plan

- `--tags caddy_reload` fails before it renders the map: "Record Caddyfile
  checksum" reads `caddyfile_stat`, set by a task tagged only `app`. Tag that
  task too, then fix `clickhouse-rbac.md` and `live-tail-cutover.md`, which
  still tell the operator to use it.
- `--tags galexie` installs the newest-named `.crt` in `out/` without
  checking its key or its end date against the box's; port role
  `ingestion`'s checks.
- `issue-client-cert.sh` takes `--force` only as the second argument
  (`--force <CN>` issues `CN=--force`); reject a CN that starts with `-`.
- `.trash` under `infra-hetzner/` is not excluded from the `--tags app`
  rsync; exclude it, and fix `live-tail-cutover.md`'s
  `mv out/test-rogue-cert .trash/`.
- No handler restarts Caddy when `ca.crt` changes.
- The description of the Secrets Manager secret
  `soroban/production/operator/env` still names `~/.config/soroban-prod.env`.
- stellar-x402's runbook says the CA holder "reissues the CN (`--force`)"
  from a CSR; it should say "signs the CSR" (x402's repo).

## Acceptance Criteria

- [ ] Each bug fixed, or kept in the runbook with a reason.
- [ ] Each fixed bug's bullet and workaround removed from the runbook.
- [ ] **Docs updated** — the runbook, `clickhouse-rbac.md`,
      `live-tail-cutover.md`.
