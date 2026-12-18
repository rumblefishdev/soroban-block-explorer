---
id: '0699'
title: "FEATURE: an alarm before the box identities' certificates expire"
type: FEATURE
status: backlog
related_adr: []
related_tasks: ['0692', '0687', '0253']
tags: [priority-medium, effort-small, layer-infra, ingestion, mtls]
links: []
history:
  - date: '2026-12-18'
    status: backlog
    who: stkrolikiewicz
    note: 'Spawned from 0692 future work, after the box test.'
---

# FEATURE: an alarm before the box identities' certificates expire

## Summary

Galexie and the indexer on ch-prod-01 sign every AWS session with a
certificate from the internal CA (IAM Roles Anywhere). When one expires,
`credential_process` fails and that service stops writing ledgers or
publishing metrics. Nothing warns before that day.

## Current state

- Next: pick where the check runs, then the alarm.
- In force: the certificates end **2027-12-10 14:18 UTC**
  (`galexie-box-production`) and **2027-12-18 08:51 UTC**
  (`indexer-box-production`), read on the box 2026-12-18.

## Context

The `ingestion` role (0692) warns 30 days before the end date, but only when
someone runs it; Galexie's role does not warn at all (review of #817). The
indexer's stall alarm would fire only after ingestion stopped. Task 0253 covers
the mTLS bundles in Secrets Manager that AWS workloads present to ClickHouse,
not these keys, which are made on the box and never leave it.

## Implementation Plan

1. Measure: a node-exporter textfile metric (seconds until `notAfter`) for
   each `/etc/*-box/*.crt`, or the CloudWatch agent / a cron that puts the
   same number to CloudWatch with the box's own role.
2. Alarm 30 days before, routed where the stall alarm goes.
3. The renewal itself stays the CA runbook's "Signing a CSR made on the
   box"; link it from the alarm's description.

## Acceptance Criteria

- [ ] Each box identity's days-to-expiry is a metric
- [ ] An alarm fires 30 days before the earliest end date, tested with a
      lowered threshold
- [ ] The alarm names the runbook step that renews the certificate
- [ ] **Docs updated** — `docs/architecture/infrastructure/infrastructure-overview.md`
      (monitoring), the CA runbook
