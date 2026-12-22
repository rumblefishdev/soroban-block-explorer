# ClickHouse Auth and RBAC

Per-service users, profiles, and quotas on the Hetzner ClickHouse
deployment. Layer 3 of the defense-in-depth model (Layer 1 = TLS,
Layer 2 = mTLS + CN allowlist at Caddy, Layer 3 = ClickHouse-side
identity + privileges).

Source files:

- `crates/db-clickhouse/users.d/profiles.xml` — profile definitions
- `crates/db-clickhouse/users.d/quotas.xml` — quota definitions
- `crates/db-clickhouse/users.d/services.xml` — per-service users
- `infra-hetzner/Caddyfile` — proxy-trust + identity assertion
- `infra-hetzner/ansible/roles/app/templates/cn_user_map.snippet.j2`
  — CN → CH user mapping (Ansible-rendered from
  `CLICKHOUSE_CN_USER_MAP` env var)

## Auth model: two paths

External and host-side clients reach ClickHouse via different paths
with different credential models.

### External clients (Caddy proxy-trust)

Lambdas and dev laptops connect over the public internet
through Caddy at `:443`. Caddy:

1. Terminates TLS with a Let's Encrypt server certificate.
2. Verifies the client's mTLS cert chain against the team CA
   (`infra-hetzner/ca/ca.crt`).
3. Looks up the verified cert subject CN in the
   `CLICKHOUSE_CN_USER_MAP` → resolves a ClickHouse user name.
4. Rejects with 403 if the CN is not in the map.
5. Forwards the request to `clickhouse:8123` with
   `X-ClickHouse-User: <user>` set from the map. The `set`-mode
   `header_up` directive replaces any client-supplied header value,
   so spoofing `X-ClickHouse-User: dev_shared` from the client
   is overwritten before the request leaves Caddy.

ClickHouse-side, every proxy-trust user is `<no_password/>` with
`<networks>` restricted to:

- `127.0.0.1` / `::1` (loopback for `docker exec` from the host)
- `172.30.0.0/16` (the compose bridge subnet, pinned in
  `docker-compose.prod.yml` and `docker-compose.yml`)

Production Galexie runs on the same host but stays outside that range:
its own Compose project (`docker-compose.galexie.yml`) pins its network to
`172.31.201.0/28`, which has no route to ClickHouse, so it is never
trusted as a `<no_password/>` user.

The cert is the credential — Caddy verifies it, CH trusts the
forwarded user name on a `<no_password/>` user. No password lives
on disk or in environment for any proxy-trust user.

### Host-side clients (`default` with password)

The sidecar `db-clickhouse-init`, the backup script, and an
operator running `clickhouse-client` after `ssh deploy@box && sudo
-i` connect as `default`. `default` is image-entrypoint managed —
the entrypoint generates `users.d/default-user.xml` (loopback-only
`<networks>`) and sets `<password>` from the
`CLICKHOUSE_PASSWORD` env var (rendered by Ansible into
`/srv/app/.env` from operator-supplied `CLICKHOUSE_PASSWORD`).

We deliberately do NOT override `default` in `services.xml`. The
image entrypoint owns it; external clients cannot reach it because
(a) the Caddy CN map has no entry pointing to `default` and (b)
Caddy does not know the password to forge Basic Auth.

## Per-service user matrix

| CH user            | Profile            | Quota           | Permitted operations                                                                                                                                                                                                                                                         | Consumer                                                                                                 |
| ------------------ | ------------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `default`          | `default`          | `default`       | Everything (admin, password from `CLICKHOUSE_PASSWORD` env)                                                                                                                                                                                                                  | `db-clickhouse-init` sidecar + backup script + SSH ops                                                   |
| `dev_shared`       | `admin`            | `unlimited`     | Everything (admin, `<no_password/>` + loopback/bridge networks)                                                                                                                                                                                                              | Dev laptops (one shared cert-gated user)                                                                 |
| `galexie`          | `write_no_ddl`     | `high_write`    | Nothing (empty `<grants/>`, task 0591): Galexie writes to S3 only and never queries ClickHouse                                                                                                                                                                               | ECS Galexie task definition only (service at 0 tasks); Galexie on `ch-prod-01` holds no CH cert          |
| `api_reader`       | `read_only`        | `unlimited`     | SELECT on `default.*` and `prices.*` (inline `<grants>`, task 0591)                                                                                                                                                                                                          | Lambda API (read-heavy)                                                                                  |
| `ingestion_writer` | `write_no_ddl`     | `high_write`    | SELECT, INSERT on `default.*` (inline `<grants>`, task 0591)                                                                                                                                                                                                                 | Lambda Ingestion or the indexer on `ch-prod-01` (task 0694); the enrichment worker Lambda                |
| `dev_read`         | `read_only`        | `dev_read`      | SELECT on `default.*`, `prices.*`, `testnet.*`, `system.*` (inline `<grants>`, tasks 0591, 0553)                                                                                                                                                                             | Teammate read-only mTLS cert                                                                             |
| `prices_writer`    | `prices_write_ddl` | `prices_write`  | SELECT, INSERT, OPTIMIZE + ALTER DELETE on `prices.*`; SELECT on `system.parts` / `system.mutations` / `system.view_refreshes` ; SELECT on `default.soroban_events` / `default.soroban_contracts` only (inline `<grants>`; 0314 + 0477 self-monitoring, 0569 coverage sweep) | prices-api ingestion (separate service, task 0063)                                                       |
| `prices_reader`    | `read_only`        | `prices_read`   | SELECT on `prices.*` only (inline `<grants>`)                                                                                                                                                                                                                                | prices-api / BE LP-analytics `price_usd_series` JOIN                                                     |
| `prices_admin`     | `prices_write_ddl` | `prices_write`  | SELECT, INSERT, ALTER, CREATE TABLE, DROP TABLE, TRUNCATE on `prices.*`; SELECT on `default.*`, `system.parts`, `system.mutations`, `system.columns`, `system.disks` (inline `<grants>`; tasks 0567 + 0568)                                                                  | prices-api operator campaigns (history re-ingest, partition repair) — operator-held cert, never a Lambda |
| `testnet_reader`   | `read_only`        | `testnet_read`  | SELECT on `testnet.*` and `prices.*` (task 0553)                                                                                                                                                                                                                             | Testnet Lambda API                                                                                       |
| `testnet_writer`   | `write_no_ddl`     | `testnet_write` | SELECT, INSERT on `testnet.*` only (task 0553)                                                                                                                                                                                                                               | Testnet Lambda Ingestion and enrichment worker                                                           |

> `migration_admin` + `partition_admin` were removed in task 0241 (from
> `crates/db-clickhouse/users.d/services.xml`) together with the PG-era
> migration + partition Lambdas — CH applies its schema box-side via the
> `db-clickhouse-init` sidecar and auto-creates partitions on insert.

### `prices` tenant (multi-tenant, task 0314)

`prices_writer` / `prices_reader` were added (task 0314) for **prices-api**, a
separate service that lands per-source OHLCV candles into a dedicated `prices`
database in this same cluster (their task 0063, their ADR 0007). This is the
second tenant alongside BE's `default` data.

- **Inline `<grants>`.** The prices users were the first to carry an inline
  `<grants>` block (`GRANT … ON prices.*`), which both scopes them to
  `prices.*` and flips them into explicit-grant mode, so `prices_writer` is
  denied `default.*` — bar SELECT on `soroban_events` / `soroban_contracts`
  (task 0569) — and cannot run DDL. Inline user-XML grants apply at startup
  (CH ≥ 21.4); SQL `GRANT` is refused for XML-defined users
  (`ACCESS_STORAGE_READONLY`), so every grant lives in the file. A user with
  no `<grants>` block holds `ALL ON *.*`, limited only by its profile. Since
  task 0591 every service user carries one; `dev_shared` (admin) is the only
  unscoped proxy-trust user left.
- **What BE users reach in `prices.*`.** The prices certs are confined to
  `prices.*`, bar the `default.*` reads in the matrix. In the other
  direction, since task 0591: `api_reader` and `dev_read` (and, since task
  0553, `testnet_reader`) read `prices.*`
  (the API's LP USD analytics and chart read `prices.price_usd_series` and
  `prices.price_usd_series_1h`); `ingestion_writer` and `galexie` cannot
  reach it; only `dev_shared` and `default` can write to it.

The `prices` database and its schema are created and owned by prices-api over
loopback admin (`db-clickhouse-init` on their side), **not** in this repo. This
repo provides only the access-control config those certs map onto.

### `testnet` tenant (task 0553, ADR 0052)

The testnet explorer keeps its data in a `testnet` database on this same
server — the third tenant, after `default` and `prices`. Same pattern as
`prices`: inline `<grants>` confine each testnet user to `testnet.*` (plus
`prices.*` for the reader), so a testnet cert can neither read nor write
mainnet data.

- **`testnet_reader` reads `prices.*`**, like `api_reader`. prices-api has
  no testnet counterpart, so the testnet explorer shows mainnet USD prices.
  They match mainly native XLM; testnet tokens have other issuers and
  contracts, so most get no price.
- **Same shape as `prices`.** The reader and writer reuse the
  `read_only` and `write_no_ddl` profiles; the quotas `testnet_read` /
  `testnet_write` are copies of `prices_read` / `prices_write`, each under
  its own name so testnet never spends a mainnet user's budget.
- **No testnet admin user.** Operator work on testnet runs as it does on
  mainnet: the `db-clickhouse-init` sidecar creates the database and applies
  `init.sql` to it as `default` on every `docker compose up`; the reset's
  `DROP DATABASE` runs box-side as `default`; `backfill-runner` with the operator
  write cert (`dev_shared`) and `CLICKHOUSE_DATABASE=testnet`. A backfill
  that forgets the variable lands in `default`, but cannot overwrite
  mainnet: testnet ledgers sit far below mainnet's first stored ledger
  (50,457,424), so every such row is removable by that bound.
- **Readers from the BE side.** `dev_read` and `dev_shared` read `testnet.*`;
  `api_reader`, `ingestion_writer` and the prices users cannot reach it.

Verified 2026-09-29 on a local ClickHouse 26.3 with these files: every
cross-database read and write above refused with Code 497, DDL refused to
`testnet_writer`, and `dev_read` / `dev_shared` read `testnet`.

## Caddy CN → CH user mapping

The map is rendered by Ansible from the `CLICKHOUSE_CN_USER_MAP`
env var. Each entry is `<cn>:<ch_user>`; the operator maintains
the full list. Convention:

| Caddy CN (verified by mTLS)       | Mapped CH user     |
| --------------------------------- | ------------------ |
| `galexie-<environment>`           | `galexie`          |
| `lambda-api-<environment>`        | `api_reader`       |
| `lambda-ingestion-<environment>`  | `ingestion_writer` |
| `lambda-enrichment-<environment>` | `ingestion_writer` |
| `prices-ingestion`                | `prices_writer`    |
| `prices-api`                      | `prices_reader`    |
| `prices-admin-<environment>`      | `prices_admin`     |
| `lambda-api-testnet`              | `testnet_reader`   |
| `lambda-ingestion-testnet`        | `testnet_writer`   |
| `lambda-enrichment-testnet`       | `testnet_writer`   |
| `<firstname>-laptop`              | `dev_shared`       |

`<environment>` in the `api_reader` / `ingestion_writer` / `galexie` rows is
`production`. A testnet Lambda's cert must map to a `testnet_*` user — mapped
by the production convention, it would read and write mainnet data.

The same CA also signs `galexie-box-production`, the certificate production
Galexie on `ch-prod-01` presents to IAM Roles Anywhere for its S3 credentials
(its key is generated on the box and never leaves it), and
`indexer-box-production`, the indexer's on the same box (task 0692), and
`enrichment-box-production`, the enrichment worker's (task 0695). All three are
AWS identities, not ClickHouse ones, and need no entry in the map.

**The indexer and the enrichment worker on the box reach ClickHouse without
Caddy** (tasks 0694, 0695). Their containers are on the Compose network
`app_default` and call
`http://clickhouse:8123` as `ingestion_writer`. That user has
`<no_password/>` and is admitted from `172.30.0.0/16`, which is that network:
the same rule Caddy's forwarded requests pass. ClickHouse therefore accepts
any password; `serve` refuses an empty one, so the compose file sets a
placeholder. The rule admits every proxy-trust user from there, `dev_shared`
(admin) included, so a container on that network can be anyone: only our own
code that serves nobody belongs on it (Galexie and stellar-x402 are kept off).
stellar-prices-api's ledger processor, where it runs on the box
(`docker-compose.prices.yml`, task 0694), joins the same network and calls as
`prices_writer`, with a placeholder password too. It is admitted as such code:
it listens on no port and reads only the box store, the public lake and one
Soroban RPC.

> `lambda-partition-<env>` and `lambda-migration-<env>` were retired in task
> 0241: the partition + migration Lambdas were removed, and their CH users
> (`partition_admin` / `migration_admin`) were dropped from
> `crates/db-clickhouse/users.d/` (takes effect on the next CH config
> re-deploy).

Service certs (issued via `infra-hetzner/ca/issue-client-cert.sh`)
get a CN matching their AWS role; dev certs get the operator's
firstname laptop CN. The map IS the allowlist: any unmapped CN
yields empty `{ch_user}` in Caddy, which the `@no_user` matcher
returns as 403 before any backend hop.

## Profiles and quotas

### Profiles

- `admin` — `readonly=0`, `allow_ddl=1`, large memory + execution
  limits.
- `read_only` — `readonly=1`, 4 GiB memory cap, 30 s execution.
- `write_no_ddl` — `readonly=0`, `allow_ddl=0`, INSERT-tuned block
  sizes, 8 GiB memory cap.

### Quotas

- `unlimited` — sidecar + dev laptops + emergency.
- `api_throttle` — 10000 queries / hour, 50B read_rows, 1 TiB
  read_bytes, 1000 s execution_time.
- `dev_read` — human ad-hoc reads: 200B read_rows, 4 TiB read_bytes,
  queries and execution_time unlimited (task 0575 doubled both caps
  for the staging-fill gates). Kept apart from `api_throttle` so a
  teammate's query can never spend the API's budget.
- `high_write` — unbounded queries / read, 1 PB written_bytes
  ceiling (sanity cap, not a real throttle).
- `prices_write` — caps copied verbatim from `high_write`; a dedicated
  name so prices ingestion never draws down a BE service's budget.
- `prices_read` — `api_throttle`'s byte/row guards (50B read_rows,
  1 TiB read_bytes, 10B result_rows) with queries and execution_time
  unlimited (task 0561: the 10000/h query cap blacked out prices-api
  for 26 min on 2026-09-03). Dedicated name for the same isolation
  reason; deliberately not `unlimited` so the prices tenant cannot
  drain the shared box.
- `testnet_read` / `testnet_write` — copies of `prices_read` /
  `prices_write`, for the same isolation reason.

## Known limitations

### Rate limiting on proxy-trust path

CH-side quotas in `quotas.xml` are enforced on the Caddy-proxied
path too: the proxy asserts the CH user, and quotas are per user.
Measured twice — `prices_reader` got Code 201 through the proxy on
2026-09-03 (task 0561), and `dev_read` via `chq` on 2026-09-23
(task 0575). This supersedes the 2026-05 probe in task 0250, which
saw the counter stay at 0 for `X-ClickHouse-User` header auth — the
header path Caddy still uses. Caddy adds no rate limit of its own; beyond the quotas,
the guards are the AWS API Gateway throttle, profile
`max_execution_time` / `max_memory_usage`, and Caddy's request body
cap.

### Box-level admin access

The Hetzner box's admin posture is governed by the host's SSH
access controls (deploy user + sudo + docker group). See
`infra-hetzner/README.md` and the `security`/`users` Ansible
roles for the host hardening details.

## Rotation procedures

### `CLICKHOUSE_PASSWORD` (default user)

1. Put the new value (random 32-byte base64) in `CLICKHOUSE_PASSWORD`
   in the Secrets Manager secret `soroban/production/operator/env`, as in
   the runbook's
   ["Change the CN map"](../../runbooks/internal-ca-and-certificates.md#change-the-cn-map)
   steps 1–3.
2. Source the secret fresh before the run (`infra-hetzner/README.md`,
   "Prerequisites").
3. `ansible-playbook ... --tags app` re-renders `/srv/app/.env`,
   `/etc/clickhouse-backup/client.xml`, and recreates the CH
   container so the new password takes effect at the engine level.

### Cert revocation (any user)

1. Edit `CLICKHOUSE_CN_USER_MAP` in `soroban/production/operator/env` —
   remove the line whose CN is being revoked
   ([runbook](../../runbooks/internal-ca-and-certificates.md#revoke-a-developer-or-a-service)).
2. `ansible-playbook ... --tags caddy_reload` re-renders the
   Caddy `cn_user_map.snippet` and reloads Caddy. The revoked CN
   resolves to empty `{ch_user}` → 403 at the Caddy layer; the
   request never reaches CH.

This is the proactive equivalent of the CRL/OCSP path documented
in `infra-hetzner/ca/README.md`. Losing a laptop or rotating a
service cert is a 1-line edit + a playbook re-run, not a CA
rotation.

### Adding a new service / dev cert

1. If the chosen `<ch_user>` does not exist yet (a new service class), add
   it to `crates/db-clickhouse/users.d/services.xml` first, so the map never
   points at a missing user. Give it a `<grants>` block: without one it gets
   `ALL ON *.*`. Deploy that file alone, in place:
   `git show origin/develop:crates/db-clickhouse/users.d/services.xml | ssh <box> 'cat > /srv/app/crates/db-clickhouse/users.d/services.xml'`.
   The `cat >` must be the only command reading stdin. ClickHouse reloads
   `users.d` by itself, with no restart. Check the result with
   `SHOW GRANTS FOR <ch_user>`.
2. Issue the cert with `infra-hetzner/ca/issue-client-cert.sh <cn>`. For an
   AWS service, upload it to Secrets Manager as
   `infra-hetzner/ca/README.md` describes.
3. Append `<cn>:<ch_user>` to `CLICKHOUSE_CN_USER_MAP` in
   `soroban/production/operator/env`
   ([runbook](../../runbooks/internal-ca-and-certificates.md#change-the-cn-map)).
4. `ansible-playbook ... --tags caddy_reload` to render and reload.

Do not ship a `users.d` change with `--tags app`. It runs the whole app
role: it re-renders `.env` from the operator's environment, and any
difference restarts the compose stack. Its `users.d` sync also deletes
every file on the box that the repo does not have.

## Audit trail

Every request leaves two correlated entries:

- Caddy access log (stdout, JSON via the redact filter — see
  `infra-hetzner/Caddyfile`) records `X-Client-Subject` (full DN
  including CN) and `X-Client-Cert-Fingerprint`.
- ClickHouse `system.query_log` records `user` (which equals the
  CH user the request authenticated as).

Joining the two on timestamp + request URI answers "which cert
holder ran which query". Per-dev attribution for `dev_shared`
users requires this join (since CH sees them all as `dev_shared`);
service certs are 1:1 mapped to a CH user, so CH log alone
suffices.
