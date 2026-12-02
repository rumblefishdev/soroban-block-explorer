# 0677 design decisions

## Design Decisions

### From Plan

Settled in grilling on 2026-11-19 (research: notes/).

1. **Gate and 15 min stay** — the x402 grant gates the explorer API.
2. **HttpOnly cookie set by the API** — one check serves every tab and reload.
3. **The SPA stays on CloudFront.**
4. **Build the cookie now**, not a `localStorage` JWT.
5. **A read goes out at once**; a 401 runs the check, mints and repeats it.
6. **One cut-over**: no JWT in the body, no `Bearer`.
7. **No lock between tabs.**
8. **Testnet is the first proof.**
9. **`__Host-session; Max-Age=900; Path=/; Secure; HttpOnly; SameSite=Strict`.**
10. **Authenticated Origin Pulls → task 0678.**
11. **No extra CSRF header** — the CORS list keeps other pages from reading.
12. **A read sent before the last mint is only repeated**, with no new check.
13. **Log lines** `session minted` / `session rejected` with `cookie_present`.
14. **A test cookie decides** after a second 401: refused → "This site needs
    cookies" panel; kept → "Try again" card (`navigator.cookieEnabled` stays
    true in Chromium with cookies blocked, measured).
15. **Own ~14 lines instead of `axum-extra`** — same behaviour, 2 crates and
    75 KiB less.

### Emerged

Confirmed by the owner in the PR #746 walkthrough.

16. **Cookie header parsed as bytes; any valid match wins** — a foreign
    non-ASCII cookie or a junk cookie of the same name would otherwise lock a
    visitor out (security review).
17. **A bad `x-api-key` falls through to the cookie check** and ends in the
    plain 401, as before.
18. **`session rejected` logs the path** (no query, no IP).
19. **One check per tab serves all its concurrent 401s.**
20. **Any 2xx from the mint counts as minted** (`res.ok`).
21. **The test cookie is written on the site host and removed at once**
    (same-site with the API).
22. **No check starts while the "Try again" card waits** for its click.
23. **A read the client did not record counts as sent now**, so it gets a
    fresh check.
24. **After "Try again" the loop checks and repeats again**, with no cap;
    each turn waits for a click.
25. **The repeat is a plain `fetch(request)`** (reads are GETs without a body).
26. **`credentials: 'include'` also without a site key.**

## Issues Encountered

- `options.fetch(request)` threw "Illegal invocation" in the browser; fixed
  by the plain `fetch`.
- A tracing-capture test was flaky in parallel runs; dropped, the log lines
  were checked in CloudWatch instead.
- A first blocked-cookie test used the Cloudflare always-pass sitekey and
  proved nothing; corrected.
