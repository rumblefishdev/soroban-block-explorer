---
id: '0522'
title: 'BUG: decompiling some contracts runs the API Lambda out of memory'
type: BUG
status: backlog
related_adr: []
related_tasks: ['0465', '0455']
tags: [api, contracts, decompile, lambda, oom]
links: []
history:
  - date: 2026-08-27
    status: backlog
    who: karolkow
    note: 'Task created from the 0455 mute investigation'
  - date: 2026-11-12
    status: backlog
    who: karolkow
    note: 'Second failure class measured: the Rust decompile runs the API Lambda out of memory (2026-11-11 alarm)'
  - date: 2026-11-30
    status: backlog
    who: karolkow
    note: 'Rewritten around the out-of-memory class; the timeout half was already handled by 0465'
---

# BUG: decompiling some contracts runs the API Lambda out of memory

## Summary

For a small set of contracts, `GET /v1/contracts/{contract_id}/decompiled`
makes the API Lambda (256 MB) run out of memory. AWS kills the process, API
Gateway answers 502 with no body, and the Code tab shows its error state,
although the WAT for the same contract takes milliseconds. On 2026-11-11 this
fired the `production-api-gateway-5xx` alarm seven times, all for contract
`CDLPZXMJUDMMMPRYMY5GVG5CQDE33KCM74WJKFDO2B7RFPSBFDO2QKVK`.

## Premise

Independent review, 2026-11-12: the premise holds with changes. The original
timeout-and-500 problem was already solved by 0465; the real defect is the
out-of-memory crash, and fixing the response status cannot fix it because the
process is gone. Its points are folded into Context and the criteria below.

## Context

**What already works (task 0465).** A decompile that overruns 10 s answers
500 with `code: decompile_failed` and a "retry with format=wat" hint
(`crates/api/src/contracts/handlers.rs`, `get_decompiled`); the Code tab then
fetches WAT on its own and shows a "WAT only" chip
(`web/src/pages/contracts/ContractCode.tsx`); the hook does not retry that
code (`web/src/api/hooks/useContractDecompiled.ts`). The original 2026-08-26
report of this task (a 10.2 s timeout answering 500) is this path.

**What fails** (measured 2026-11-12, details in
[notes/R-decompile-oom-2026-11-12.md](notes/R-decompile-oom-2026-11-12.md)):

- **The process dies before the timeout answers.** Seven
  `Runtime.OutOfMemory` REPORT lines on 2026-11-11, each after 4–12 s, all the
  same contract (X-Ray). No `level=ERROR` line exists for them, so the
  alarm's Logs Insights recipe finds nothing; the path that found them is the
  `AWS/Lambda Errors` metric, then the REPORT lines, then X-Ray for the URL.
  0 OOMs in the 30 days before.
- **A 502 never reaches the WAT fallback.** It carries no
  `decompile_failed` body, so the hook retries once and the tab shows an error.
- **The class is 13 of 3,326 hashes.** 0465's sweep
  (`benchmark/results.csv`) has 8 `timeout` rows and 5 `ok` rows above 10 s.
  Locally on `soroban-ret` 0.0.4, 7 of the 13 pass 256 MB: six within
  1–15 s (peaks 1.9–3.1 GB in 16 s, none finishes), one (`df06cfa8`) at 11 s,
  after the 10 s timeout has answered. The other 6 stay under 190 MB. Hashes
  uploaded after the sweep are not measured.
- **The growth is in function-body lifting.** `spec_only: true` (signatures,
  no bodies) finishes all 8 timeout hashes in 0.24–0.59 s at 5–7 MB;
  `mode: Generic` blows up the same way; `wasm_to_wat` takes 8 ms.
- **The timeout ends the wait, not the work.** `tokio::time::timeout` cannot
  stop `spawn_blocking` (`crates/api/src/runtime_enrichment/wasm_code.rs`,
  `DECOMPILE_SLOTS`). In Lambda the overrunning thread is frozen with the
  environment after the response and resumes in the next request that
  environment serves, which pays its memory. Read from the code, not
  reproduced; it is how a hash like `df06cfa8` can crash an unrelated request.
- **Nothing in the library bounds it.** `DecompileOptions` in 0.0.4 has
  `spec_only`, `pre_optimize`, `mode`, `hints` and no time, memory or fuel
  limit; no open upstream issue covers it. On stable Rust a failed allocation
  aborts the process, so an in-process allocator budget cannot turn it into
  an error. More Lambda memory does not help: one hash ran 180 s at up to
  1.5 GB without a result.

## Not yet decided — where the Rust decompile runs

Each option ends in the same user-visible result: every contract shows Rust
or WAT, never an error page.

- **A — decompile once per new `wasm_hash` outside the API and store the
  result** (or a "too heavy" marker). The API only reads. Needs a table or
  column next to `wasm_programs`, an ingestion step with its own function, and
  a backfill of ~3,300 hashes. Removes the timeout, the slots and the
  per-request work. Estimate: 3–5 days; schema, infra and a backfill.
  Who does it: no peer source found.
- **B — a separate decompile Lambda the API invokes synchronously**, with its
  own memory and timeout. Its OOM or timeout comes back as an invoke error,
  which the API maps to `decompile_failed`. New CDK function and IAM; the
  runaway-thread problem goes with the separate environment. Estimate:
  10–16 h; adds a cold start. Who does it: the Rust Playground runs untrusted
  work in a container with memory and time limits
  ([README](https://github.com/rust-lang/rust-playground), "Resource Limits");
  no peer found that bounds it inside the serving process.
- **C — a child process in the API Lambda** with `RLIMIT_AS` and a kill at
  the deadline. Whether `setrlimit` works on Lambda is unverified (Lambda
  documents child processes, nothing on rlimits); adds a spawn per request
  and packaging of a second binary. Estimate: 8–12 h plus a canary.
  Who does it: no peer source found.
- **D — a deny-list of the 13 known hashes served WAT directly, plus the
  frontend treating a 502 on this route as `decompile_failed`.** Cheapest
  (2–3 h); misses every heavy hash uploaded later, and the list needs a
  re-sweep after each `soroban-ret` bump. Who does it: no peer source found.
- **Upstream:** a time or memory budget in `DecompileOptions` would make the
  in-process call safe; no such option or open issue exists in
  `Inferara/soroban-ret` (open issues read 2026-11-12).

**Leaning, 2026-11-12: B.** It gives the user and the API the same result as
A without a schema change or a backfill (about 2 days instead of 4), and
A stays open later because the output is fixed per `wasm_hash`. Not decided.

The frontend change in D (502 → WAT) is small and useful under any option.

## Implementation Plan

1. Settle where the decompile runs (above).
2. Build it, so no request for any of the 13 hashes runs the API Lambda out
   of memory or leaves work running in its environment.
3. Make the Code tab fall back to WAT on a 502 from this route.
4. Count failures from the Lambda's own logs. Stage metrics are not an
   option: they were tried and reverted on 2026-08-27 because the `{proxy+}`
   API collapses every route into one series
   (`infra/src/lib/stacks/api-gateway-stack.ts`).
5. Add the crash path (Lambda `Errors` metric → REPORT lines → X-Ray) to
   `docs/runbooks/api-5xx.md`; it has only the `level=ERROR` recipe today.

## Acceptance Criteria

- [ ] None of the 13 known hashes runs the API Lambda out of memory; each
      request for them returns Rust or WAT (checked by requesting each one)
- [ ] A decompile that overruns its budget does not keep running in the API
      Lambda's environment
- [ ] A heavy hash uploaded after the 0465 sweep is handled the same way,
      without a list to maintain (or the reason it is not is written down)
- [ ] A 502 from the route still ends in WAT in the Code tab, not an error state
- [ ] Decompile failures are countable from the Lambda's logs
- [ ] **Docs updated** — `docs/runbooks/api-5xx.md` gains the crash path;
      architecture docs if the decompile moves to another function or table
- [ ] **API types regenerated** — required if the response shape changes;
      `N/A` with a reason otherwise
