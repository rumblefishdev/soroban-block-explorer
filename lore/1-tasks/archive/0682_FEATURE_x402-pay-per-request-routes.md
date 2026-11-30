---
id: '0682'
title: 'Sell three data routes per request through x402 (testnet)'
type: FEATURE
status: completed
related_adr: ['0048']
related_tasks: ['0277', '0677']
tags: [effort-medium, priority-medium, layer-backend, layer-infra, x402]
links:
  - https://github.com/rumblefishdev/stellar-x402/blob/develop/lore/1-tasks/active/0041_FEATURE_example-integrations.md
  - https://github.com/rumblefishdev/stellar-x402/tree/develop/packages/sdk/rust
history:
  - date: 2026-11-30
    status: completed
    who: adamkoot
    note: "Merged as #765 (b2cd1b8f), not deployed; the live paid run is stellar-x402 0041's."
  - date: 2026-11-27
    status: active
    who: adamkoot
    note: >
      Created and started. One of the two example integrations of stellar-x402's task 0041: a
      caller with no key and no browser pays USDC for one request. Stage 1 is the testnet
      deployment, for testnet USDC; mainnet data for pubnet USDC is a later task.
---

# Sell three data routes per request through x402 (testnet)

## Summary

A script or an agent pays USDC for one request and gets the answer:
`transactions/{hash}`, `contracts/{contract_id}/events` and `contracts/{contract_id}/interface`
get paid twins under `/x402/v1/`, settled by the stellar-x402 facilitator and listed in its
catalog. The API issues no keys today and its free tier needs a browser (Turnstile), so this is
its first way in for a caller without one.

## Context

- stellar-x402 task 0041 (design and plan in its `notes/`): the RFP's two example integrations
  are this API and the Prices API. The seller side is the Rust crate `stellar-x402`
  (`packages/sdk/rust` there), pinned by `rev`.
- The three routes are what the explorer has and Horizon or Stellar RPC do not give: decoded
  operations, full event history, a contract's interface.
- The payment's network is the data's network: testnet data for testnet USDC, on the testnet
  deployment. Production sells nothing until the facilitator serves pubnet.
- A paid route must not charge for an answer with nothing in it, and a facilitator outage must
  not touch the rest of the API.

## Implementation Plan

- `crates/api/src/x402.rs`: settings from the environment, the payment gate (asked on the first
  paid request, never at cold start), the three routes over the keyed handlers.
- The routes skip the auth gate and stay behind the edge-secret lock.
- Gateway: `GET /x402/{proxy+}` with a request limit of its own; the Lambda's settings in
  `envs/testnet.json`.

## Acceptance Criteria

- [x] Without `X402_PAY_TO`, or with settings that name another network than the one indexed,
      the paid paths do not exist
- [x] An unpaid request to a paid route answers 402 with the terms and the catalog listing,
      with no key and no session, only through Cloudflare; every other route keeps its gate
- [x] An answer with nothing in it is an error that is not charged: 503 `heavy_unavailable`
      for a transaction whose archive part could not be read, 404 `no_data` for a
      `parse_error` transaction, an empty events page or a null interface
- [x] Testnet's gateway gives the prefix its own request limit; production maps nothing
- [x] **Docs updated** — `docs/architecture/backend/backend-overview.md` (§6.3, the gate's
      opt-outs) and `infrastructure/infrastructure-overview.md` (the method limit)
- [x] **API types regenerated** — N/A: the paid routes are not in the OpenAPI document, and
      the `API types freshness` check passes

## Implementation Notes

- `crates/api/src/x402.rs`: settings, the gate, the three routes. Each is the keyed handler
  itself behind `map_response(sold)` and the payment layer; there are no wrapper handlers. The
  crate `stellar-x402` is pinned to `ff5933c2` of its `develop`.
- The keyed handlers gained one thing each: a response extension (`x402::Nothing`) on a `200`
  with nothing in it. It is never sent, so the SPA's answers are the same bytes.
- `x402::mount` is called in `main.rs` after the auth gate's layer and before the edge lock's.
- Gateway: `GET /x402/{proxy+}`, 10 requests a second with a burst of 20, on testnet only.
- Tests: 4 in `src/x402/tests.rs`, 4 in `src/tests/main_tests.rs` (no ClickHouse, the
  facilitator on wiremock), 3 in `infra/src/__tests__/x402-paid-routes.test.ts`. One of the
  first four sends a paid request through `x402::sell` (the layers every route gets) to a
  handler that answers a marked `200` and to one that answers data: the first is a `404` and
  `/settle` is never asked, the second a `200` with `PAYMENT-RESPONSE` and one settlement.
- Run locally 2026-11-30 on real testnet rows, facilitator mocked: data → `200`, one settle;
  no events, a SAC's null interface, a missing archive part, a `parse_error` row (set by hand,
  restored) → `404`/`503`, no settle. The live paid run is stellar-x402 0041's.

## Design Decisions

### From Plan

1. **The payment's network is the data's network.** `X402_NETWORK` must be the network of
   `STELLAR_NETWORK_PASSPHRASE`, checked in the Lambda and at synth.
2. **No data, no charge.** `503 heavy_unavailable`, `404 no_data` (events), `404 no_data`
   (interface).
3. **A request limit of the prefix's own** on the gateway.

### Emerged

4. **The routes are added after the auth gate's layer; `auth::is_exempt` is untouched.** The
   plan had an exemption there. Adding them with `Router::route` outside that layer needs
   none, and only these three paths are keyless, not the prefix.
5. **A response extension marks an empty answer**, since the handlers return a built
   `Response`; `handlers` became `pub(crate)` in `transactions` and `contracts`.
6. **A paid answer is `Cache-Control: no-store`.** The keyed answer says `public`.
7. **`new apigateway.Resource`, not `api.root.addResource`.** A proxying `LambdaRestApi`
   refuses the latter; `ANY /{proxy+}` stays as it is.
8. **The paid routes are not in the OpenAPI document.** A buyer reads the terms from the
   `402` and from the catalog.
9. **A malformed setting leaves the API running without paid routes**, logged as an error:
   an address, a price or a URL that does not parse, or another network than the one
   indexed. A well-formed wrong value (a mistyped facilitator host) leaves the routes in
   place, and each request to them is a `5xx`.
10. **Six stale infra tests had to be fixed first** (`test(lore-0680)`, its own pull request):
    they failed on `develop` since 2026-11-23 and the hooks run them for every commit here.
11. **No facilitator API key setting** (the plan's `X402_FACILITATOR_API_KEY`). Our
    facilitator asks for one on pubnet only, and this deployment sells testnet.
12. **The 5xx alarm counts the paid routes** (stellar-x402 0041's decision 11 asked it not
    to). The gateway's metric has no per-path dimension and the stage has no access log. It
    sees a facilitator a cold instance cannot read, an archive read that failed (logged at
    `error` with the path), and a gateway `504`. A warm instance answers an outage with `402`
    (`x402.rs`'s module doc); the facilitator's own alarms watch it. A `parse_error`
    transaction answers `404 no_data`, not `503`: it never gets its archive part, and a `503`
    there would let any caller fire the alarm at will. Other rows come from the same ledger
    objects the archive serves, so a part that can never be read is a data defect the alarm
    should report.
13. **The 25 s timeout is per call to the facilitator, not per request** (stellar-x402 0041's
    decision 14, accepted for testnet). `/supported` (5 s, once), verify, the handler, settle
    and a second settle after `settlement_pending` together can pass the gateway's 29 s: the
    buyer then gets `504` while the Lambda (30 s) keeps settling, the payment can land, and the
    same `PAYMENT-SIGNATURE` cannot fetch the answer again. A settlement still pending after
    the second settle logs an `error`. Synth refuses `stellar:pubnet` until stage 2.
14. **The x402 settings and their validation are in `infra/src/lib/x402.ts`**, since
    `types.ts` is past the size limit. Synth checks `payTo` as the Lambda does (strkey
    version and checksum) and compares the passphrase exactly.

## Future Work

- Stage 2, mainnet data for pubnet USDC on `api.sorobanscan.com`, once the stellar-x402
  facilitator serves pubnet (stellar-x402 0126). Synth refuses `stellar:pubnet` until then.
  It needs one deadline for the whole paid request in the stellar-x402 crate (settle gets
  what is left, a paid answer is never lost; decision 13), the facilitator's API key and URL
  as settings, and monitoring that tells a facilitator outage from ours (decision 12).
- For the stellar-x402 crate: a cold instance that cannot read `/supported` answers
  `500`/`502` with no `Retry-After` (`503` with one would say "down for now"); `lazy` keeps
  the first successful `/supported` even when it does not list the network; a `/settle` that
  fails in transport after the facilitator received it answers `402 settlement_failed` while
  the transfer may land.
- `contracts/{contract_id}/decompiled` as a premium route.
