---
id: '0237'
title: 'FEATURE: reboot-required alert for ch-prod-01'
type: FEATURE
status: backlog
related_adr: ['0062']
related_tasks: ['0227']
tags:
  [
    priority-medium,
    effort-small,
    layer-infrastructure,
    ansible,
    monitoring,
    uptime,
  ]
links: []
history:
  - date: '2026-05-20'
    status: backlog
    who: fmazur
    note: 'Spawned from 0227 — `roles/security` was changed to `Unattended-Upgrade::Automatic-Reboot "false"` after operator preference for planned maintenance windows over surprise 03:00 UTC reboots. Without an automatic reboot, the box now silently accumulates `/var/run/reboot-required` markers between operator visits. This task adds a notification cron so the operator learns about a pending reboot the same day, not at next SSH login.'
  - date: '2026-11-26'
    status: backlog
    who: stkrolikiewicz
    note: >
      Redesigned under ADR 0062 (proposed, PR #762): the reboot flag becomes a check in x402's
      host probe and a rule beside `x402-disk-root` on the monitoring VM, instead of a cron with
      its own Slack webhook or mail relay and a cooldown file. Title changed from "notification
      (Slack / email)". The context from 0227 is unchanged. (The first draft of #763 put it on
      an explorer textfile exporter, in commit `cf2d207b`, dropped with the ADR's slimming.)
  - date: '2026-11-30'
    status: backlog
    who: stkrolikiewicz
    note: >
      After Karol's review on PR #763. An owner for reboots and a written planned-reboot
      procedure come first, as a gate. The flag goes to a dashboard panel, and the one rule
      fires on a missed reboot slot, not on the flag: Noble's security kernels bring the flag
      back about every 15 days, so a 24-hour warning would post 7–30 times a month. The x402
      side is a row in `host.ts`, a metrics-catalog entry and a `unit_of()` case (the rule file
      is generated), in a task of its own in stellar-x402. The explorer side checks that the
      hook exists.
  - date: '2026-12-07'
    status: backlog
    who: stkrolikiewicz
    note: >
      First planned reboot by the procedure, 12:00–12:19 CET: kernel 6.8.0-151, after 206 days up;
      also x402's 0115 and 0674's pause. Nothing needed a hand on the box. The procedure's consumer
      loop failed in zsh and is an array now. The weekly slot is still not agreed.
---

# FEATURE: reboot-required alert for ch-prod-01

## Summary

Make a pending reboot on ch-prod-01 visible, and page only when a planned reboot slot was missed.
`/var/run/reboot-required` means installed security updates need a kernel, libc or systemd
restart. This closes the visibility gap created by disabling `unattended-upgrades`' automatic
reboot in 0227's `security` role. Under ADR 0062 the flag is a fact about the shared host, so
x402's host probe reads it and x402's rules alarm on it, beside `x402-disk-root` and
`x402-memory`.

## Context

Task 0227 wired `unattended-upgrades` to install security patches automatically but **not**
reboot the box (`Automatic-Reboot "false"`, the operator's preference for planned maintenance
windows). update-notifier-common's hook (`/usr/share/update-notifier/notify-reboot-required`,
run from package postinsts and `/etc/kernel/postinst.d/update-notifier`) still creates
`/var/run/reboot-required`, and appends to its `.pkgs` companion, whenever an installed update
needs a restart to take effect.

Without an alert:

- Pending kernel, libc and openssl fixes sit unapplied between operator SSH sessions.
- The MOTD banner (`*** System restart required ***`) only surfaces at interactive login, easy to
  miss in remote-only workflows.
- Security patches lose half their value if the live process keeps running the old binary for
  weeks.

## Implementation

### Gate: an owner and a procedure, before any rule

- **Owner of reboots and patching on ch-prod-01: stkrolikiewicz**, the explorer's admin.
- **A planned-reboot procedure** in `infra-hetzner/README.md`, next to the unplanned one: a weekly
  slot, who is told before it, the stack's stop and start, the checks after (ClickHouse, the
  indexer catching up, x402's facilitator).
- **Its first use: x402's reboot test (its task 0115)**, done 2026-12-07.

### The writer (here)

- The `security` role installs `update-notifier-common` (a no-op where the image has it): no role
  does today.
- The role checks that the hook (`/etc/kernel/postinst.d/update-notifier`) exists and fails the
  play if it doesn't: without it the probe writes a fresh 0 forever and `x402-textfile-stale`
  stays quiet.

### The fact and the rule (stellar-x402, its [task 0166](https://github.com/rumblefishdev/stellar-x402/blob/develop/lore/1-tasks/backlog/0166_FEATURE_reboot-required-on-ch-prod-01.md))

- A row in `infra/src/lib/alarms/host.ts`, a `packages/metrics-catalog` entry and a `unit_of()`
  case in `deploy/libexec/x402-host-probe`, whose `emit()` refuses an unknown name. It writes
  `reboot_required` (1 when `/var/run/reboot-required` exists, 0 otherwise) to the textfile and an
  EMF line, so it is a CloudWatch metric as well. The package names stay on the box
  (`/var/run/reboot-required.pkgs`), not in a label.
- `deploy/metrics/rules/x402-production.yml` is generated ("Don't edit", checked in CI), so the
  rule comes from the same source:
  - expression `reboot_required == 1 and on() time() - node_boot_time_seconds > 10*86400`: the
    flag set and no reboot for 10 days, i.e. a weekly slot missed;
  - labels `check="reboot-missed"`, `severity="warning"`, `shape="level"`; re-arm answer: the
    reboot clears it;
  - the description says the box is shared with the explorer and ClickHouse, names
    `cat /var/run/reboot-required.pkgs` and the planned-reboot procedure.
- A Grafana panel shows `reboot_required` and the days since boot.
- The re-pin in soroban-infrastructure (`x402_rules_commit`, `x402_rules_sha256`) restarts the
  whole VM stack; that task names who runs it and the order (stellar-x402 merge, pin, playbook).

### Why not alarm on the flag itself

Noble shipped 6 security kernels in 3 months, so the flag returns about every 15 days. A `level`
warning repeats every 24 hours on the shared route: about 7 posts a month with a weekly reboot,
up to 30 without one, and it would fire on day one. ADR 0054's rule 2 sends a standing condition
to a dashboard unless policy forces it to zero; the weekly slot is that policy, so the rule pages
on the slot missed, not on the flag.

**Silence.** If the probe stops, `x402-textfile-stale` fires, so a stale 0 can't read as "no
reboot needed".

## Acceptance Criteria

- [x] The owner is recorded and the planned-reboot procedure is in `infra-hetzner/README.md`
      (both done 2026-12-01), used once (x402's 0115 reboot, 2026-12-07) before the rule is pinned.
- [ ] The stellar-x402 task is done: probe, catalog, `host.ts` row, the probe's test covering both
      values of `reboot_required`, the panel, and the re-pin in the order it names.
- [ ] The rule fired once into `#stellar-x402-bot` from a drill series and resolved (ADR 0062,
      rule 5).
- [ ] `update-notifier-common` is installed by the `security` role, and the play fails when the
      hook is missing.
- [ ] Re-running the playbook with no change is a no-op.
- [ ] **API types regenerated** — N/A — this task does not touch `crates/api/**`,
      `Cargo.{toml,lock}`, or `libs/api-types/**`.
- [ ] **Docs updated** — `infra-hetzner/README.md`: the planned-reboot procedure and what the
      alert means; stellar-x402 `docs/monitoring.md` gets the rule's section.

## Out of Scope

- Automatically performing the reboot from the alert path: the whole point of 0227's
  manual-reboot stance is an operator in the loop.
- A webhook, mail relay or cron of its own: ADR 0062 replaces them with the probe metric and the
  rule.
- An alarm on the flag itself (above).
