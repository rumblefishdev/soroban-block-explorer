---
id: '0700'
title: 'Fix the CA and playbook tooling bugs the CA runbook works around'
type: BUG
status: active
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
  - date: '2026-12-18'
    status: active
    who: stkrolikiewicz
    note: >
      Activated for the small part: `--tags caddy_reload`, the CN check in
      `issue-client-cert.sh`, the AWS secret's description and x402's wording.
      Role `galexie`'s certificate checks follow in their own PR.
---

# Fix the CA and playbook tooling bugs the CA runbook works around

## Summary

`docs/runbooks/internal-ca-and-certificates.md`, "Known issues in the
tooling", documents bugs that the runbook steps around. Fix them, then drop
each workaround and its bullet from the runbook.

## Current state

- Done: `.trash` excluded from the `infra-hetzner/` rsync, and the live-tail
  runbook's D-8 shreds its throwaway key (#829).
- Done: the small part, ticked in the plan below. `caddy_reload` was checked
  on the box with `--check --diff` only.
- Next: role `galexie`'s certificate checks, in their own PR. The workaround is
  in the runbook's "Known issues" until then.

## Context

Found while writing and rechecking the runbook (task 0666, 2026-11-06 and
2026-12-18).

## Implementation Plan

- [x] `--tags caddy_reload` failed before it rendered the map: "Record
      Caddyfile checksum" read `caddyfile_stat`, set by a task without the tag.
      The tag is on that task too, and the runbook uses it for a map change.
- [x] `issue-client-cert.sh --force <CN>` issued `CN=--force`; a first
      argument that starts with `-` now prints the usage.
- [x] stellar-x402's runbook said the CA holder "reissues the CN (`--force`)"
      from a CSR (x402's repo, its own PR).
- [x] The description of the Secrets Manager secret
      `soroban/production/operator/env` named `~/.config/soroban-prod.env`.
- [ ] `--tags galexie` installs the newest-named `.crt` in `out/` without
      checking its key or its end date against the box's; port role
      `ingestion`'s checks.

Not fixed: no handler restarts Caddy when `ca.crt` changes. Only a CA rotation
needs it, and the runbook's rotation restarts Caddy by hand.

## Acceptance Criteria

- [ ] Each bug fixed, or kept in the runbook with a reason.
- [ ] Each fixed bug's bullet and workaround removed from the runbook.
- [ ] **Docs updated** — the runbook, `clickhouse-rbac.md`,
      `live-tail-cutover.md`.
