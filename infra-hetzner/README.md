# Hetzner production deployment — `infra-hetzner/`

Infrastructure-as-code for the production ClickHouse deployment
on the Hetzner-hosted `ch-prod-01` dedicated server. Decisions
behind this layout are recorded in [task 0216](../lore/1-tasks/active/0216_RESEARCH_hetzner-clickhouse-deploy/README.md);
this directory delivers the runnable artefacts.

## Directory map

```
infra-hetzner/
├── README.md                ← this file
├── installimage.conf        ← Hetzner installimage template (reproducibility/DR)
├── Caddyfile                ← TLS + mTLS reverse proxy config
├── ansible/                 ← Idempotent provisioning playbook
└── ca/                      ← Self-signed mTLS Certificate Authority tooling

(at repo root)
docker-compose.prod.yml      ← Production overlay over the dev compose file
docker-compose.galexie.yml   ← Galexie, the live ledger writer, a project of its own
docker-compose.versitygw.yml ← The box store for ledger files, a project of its own
docker-compose.ingestion.yml ← The explorer's indexer and enrichment worker, a project of their own
docker-compose.*.box-store.yml ← What Galexie and the indexer add to use the box store (task 0691)
docker-compose.prices.yml    ← stellar-prices-api's ledger processor, a project of its own

(in crates/db-clickhouse/)
config.d/memory.xml          ← Production memory tuning
config.d/prometheus.xml      ← Native metrics endpoint, Compose network only
config.d/system-logs.xml     ← Server log retention and levels (task 0563)
```

## Operating model

- **Deploy** runs from a developer laptop. The Ansible playbook
  picks up from "fresh Ubuntu 24.04 with SSH reachable as root"
  and takes the box to "production stack running, mTLS-protected,
  backups configured".
- **No git on the box.** The `app` role rsyncs the operator's
  LOCAL repo checkout into `/srv/app`. The box never reaches
  github.com for code; the operator's working tree is the single
  source of truth for the deployed state. A `DEPLOYED_INFO` file
  inside `/srv/app/` records the local SHA, branch, dirty status,
  and operator identity at deploy time.
- **Clean tree enforced** by default — the play refuses to sync
  if `git status --porcelain` returns anything. Override with
  `-e force_dirty=true` for an ad-hoc smoke deploy (the
  `dirty: true` flag will land in `DEPLOYED_INFO` for the audit
  trail).
- **CI-driven deploy** is deliberately not yet wired — local-only
  iteration first, automation once the procedure has been
  validated several times by hand. Future work: a GitHub Actions
  workflow that runs `actions/checkout` and then the same
  `ansible-playbook` invocation, with secrets sourced from GH
  Secrets instead of the local shell environment. The sync model
  carries over unchanged — the workflow's checkout becomes the
  rsync source.
- **Idempotent**: the playbook is safe to re-run. State-based
  modules detect drift; re-runs without configuration changes are
  no-ops aside from a small Compose health check.

## Prerequisites

On the deploy operator's laptop:

| Tool           | Why                                                         | Floor  |
| -------------- | ----------------------------------------------------------- | ------ |
| `ansible-core` | playbook runner                                             | 2.16+  |
| `openssl`      | CA bootstrap + client cert issuance                         | 1.1.1+ |
| `git`, `ssh`   | repo + box reachability                                     | recent |
| Python 3       | json bundle assembly for AWS SM                             | 3.10+  |
| `aws` CLI      | upload AWS service certs to SM                              | v2     |
| `hcloud` (pip) | `hetzner.hcloud` Storage Box modules (`pip install hcloud`) | recent |

In AWS Secrets Manager (account `750702271865`, eu-central-1). The team
has no shared password store.

| Secret                                   | Contents                                    |
| ---------------------------------------- | ------------------------------------------- |
| `soroban/production/operator/env`        | The operator env: a block of `export` lines |
| `soroban/production/ca/key`              | The CA private key (PEM)                    |
| `soroban/production/ops/deploy-ssh-key`  | The private SSH key for `deploy@ch-prod-01` |
| `soroban/{production,testnet}/mtls/<CN>` | The AWS services' mTLS bundles              |

Your own mTLS cert and key stay on your laptop (`~/.certs/`), with no
backup: a lost key is revoked and a new cert issued
([`docs/runbooks/internal-ca-and-certificates.md`](../docs/runbooks/internal-ca-and-certificates.md)).

The operator env secret holds a shell block of the form:

```bash
# Source this before running ansible-playbook.

# --- Required ---
export HCLOUD_ROBOT_USER="..."          # Hetzner Robot webservice user (#ws+...)
export HCLOUD_ROBOT_PASSWORD="..."      # Robot webservice password
export HCLOUD_TOKEN="..."               # Hetzner Cloud API token (Console → Security → API tokens, read+write) — manages the Borg Storage Box subaccount
export STORAGEBOX_ID="..."              # Numeric Cloud ID of the BX21 Storage Box (Console → Storage Boxes)
export STORAGEBOX_SUBACCOUNT_PASSWORD="..."  # Random 32-byte base64 — password set on the Borg subaccount (used for the SFTP key-install login, not by the cron)
export CLICKHOUSE_PASSWORD="..."        # CH `default` user password
export BORG_PASSPHRASE="..."            # Borg repokey-blake2 passphrase
export CH_DOMAIN="..."                  # Caddy site address (e.g. ch.sorobanscan.com — matches `chDomainName` in the CDK env config)
export CH_DOMAIN_ALIASES=""            # Optional: extra names Caddy also serves, space-separated — only while a rename is in flight (task 0665)
export ACME_EMAIL="..."                 # Let's Encrypt account email
export CLICKHOUSE_CN_USER_MAP="..."     # Comma-separated `<cn>:<ch_user>` pairs — Caddy uses both as the mTLS allowlist AND as the identity it forwards to CH (e.g. `<firstname>-laptop:dev_shared,galexie-production:galexie,...`). See docs/architecture/security/clickhouse-rbac.md.

# OPERATOR_SSH_PUBKEYS — multi-line. One OpenSSH public key per
# line. The `users` role writes this verbatim to the deploy
# user's authorized_keys. Onboarding a new operator = append
# their pubkey here + re-run playbook.
export OPERATOR_SSH_PUBKEYS="$(cat <<'PUBKEYS'
ssh-ed25519 ...your-laptop-pubkey...
PUBKEYS
)"

# --- Optional overrides (sensible defaults applied if unset) ---
# STORAGEBOX_SSH_USER / STORAGEBOX_SSH_HOST are DISCOVERED from the
# Cloud API by the `storagebox` play and need not be set. Pin them
# only to override, or to enable a `--tags backup`-only re-run that
# skips discovery (use the u…-subN user / host the role printed).
# export STORAGEBOX_SSH_USER="u123456-sub1"
# export STORAGEBOX_SSH_HOST="u123456-sub1.your-storagebox.de"
# export STORAGEBOX_SUBACCOUNT_NAME="borg-backup-ch-prod-01"
# export STORAGEBOX_SUBACCOUNT_HOME="borg-ch-prod-01-repo"
# export STORAGEBOX_RUN_BACKUP_VALIDATION="true"  # set false to skip the first-run full backup
# export STORAGEBOX_SSH_PORT="23"
# export BORG_REPO_PATH="./backups/clickhouse"
# Backup cadence + retention (task 0236): WEEKLY backups, keep 4.
# Defaults below; override only for a different cadence/retention.
# export BORG_KEEP_DAILY="0"
# export BORG_KEEP_WEEKLY="4"
# export BORG_KEEP_MONTHLY="0"
# export BORG_CRON_HOUR="3"
# export BORG_CRON_MINUTE="30"
# export BORG_CRON_WEEKDAY="0"   # 0 = Sunday; set "*" to back up daily
# export HOST_TIMEZONE="Etc/UTC"
# export HETZNER_SERVER_NAME="ch-prod-01"
```

Load it fresh before every `ansible-playbook` run, straight from
Secrets Manager (`soroban-admin` is an SSO profile for account
`750702271865`; use your own profile's name):

```bash
eval "$(aws secretsmanager get-secret-value --profile soroban-admin --region eu-central-1 \
  --secret-id soroban/production/operator/env --query SecretString --output text)"
```

Never run from a saved copy: it goes stale, and a run from it reverts
every change made to the secret since (a stale `CLICKHOUSE_CN_USER_MAP`
silently revokes the certs granted since). To change a value, use
the runbook's ["Change the CN map"](../docs/runbooks/internal-ca-and-certificates.md#change-the-cn-map)
steps 1–3 (they work for any value in the secret).

In the Hetzner Robot UI:

- The dedicated server `ch-prod-01` already ordered and online.
- The operator's personal SSH public key registered in the Robot
  UI for the rescue-system fallback.

In the Hetzner Cloud Console (Storage Boxes moved here from Robot
in 2025):

- A `BX21` Storage Box ordered in the same data centre. Note its
  numeric ID → `STORAGEBOX_ID`.
- A read+write API token (Security → API tokens) → `HCLOUD_TOKEN`.
- The Borg backup **subaccount is created by the playbook** (the
  `storagebox` play) — no manual subaccount or SSH-key step.

## First-time setup (per environment)

These run exactly once per environment (`production`). Subsequent
operators inherit the artefacts via AWS Secrets Manager and git
history.

### 1. Bootstrap the mTLS CA

```bash
cd infra-hetzner/ca/
./generate-ca.sh
# Follow the on-screen instructions:
#   - Store /dev/shm/soroban-ca/ca.key in AWS Secrets Manager as
#     soroban/production/ca/key (see infra-hetzner/ca/README.md).
#   - shred the tmpfs copy.
#   - Commit infra-hetzner/ca/ca.crt.
```

### 2. Issue your first developer cert

```bash
# Fetch the CA private key from AWS Secrets Manager into tmpfs.
mkdir -p /dev/shm/soroban-ca && chmod 0700 /dev/shm/soroban-ca
(umask 077; aws secretsmanager get-secret-value --region eu-central-1 \
  --secret-id soroban/production/ca/key --query SecretString --output text \
  > /dev/shm/soroban-ca/ca.key)
chmod 0600 /dev/shm/soroban-ca/ca.key

cd infra-hetzner/ca/
./issue-client-cert.sh <your-firstname>-laptop

# Move the result somewhere safe and remove from out/.
mkdir -p ~/.certs
cp out/<your-firstname>-laptop/*.crt ~/.certs/
cp out/<your-firstname>-laptop/*.key ~/.certs/
chmod 600 ~/.certs/*.key

# Shred the CA key from tmpfs.
shred -u /dev/shm/soroban-ca/ca.key && rmdir /dev/shm/soroban-ca
```

### 3. Prepare the Ansible inventory

```bash
cd infra-hetzner/ansible/
cp inventory.ini.example inventory.ini
# Edit inventory.ini: replace REPLACE_WITH_SERVER_IP with the IP
# from Hetzner Robot.

# Install the Ansible collections the playbook depends on.
ansible-galaxy collection install -r requirements.yml
```

### 4. Configure the storage box and domain values

These are NOT edited in `group_vars/all.yml` — `all.yml` reads
them via `lookup('env', '...')`. Set them in the operator env
secret, `soroban/production/operator/env` (the template is in the
"Prerequisites" section above), with the runbook's ["Change the CN map"](../docs/runbooks/internal-ca-and-certificates.md#change-the-cn-map)
steps 1–3 (they work for any value in the secret):

- `CH_DOMAIN` → real DNS name pointed at the server IP (matches
  `chDomainName` in the CDK env config; the record is in
  soroban-infrastructure `cloudflare/clickhouse.tf`)
- `ACME_EMAIL` → real operator email (LE expiry warnings)
- `STORAGEBOX_ID` → numeric Cloud ID of the BX21 Storage Box
  (Console → Storage Boxes). `HCLOUD_TOKEN` →
  read+write Cloud API token. `STORAGEBOX_SUBACCOUNT_PASSWORD` →
  random 32-byte base64. The `storagebox` play creates/reconciles
  the Borg subaccount and discovers its `STORAGEBOX_SSH_USER` /
  `STORAGEBOX_SSH_HOST` automatically — you do **not** set those.
- `OPERATOR_SSH_PUBKEYS` → multi-line block of OpenSSH public
  keys; one per operator authorised to SSH the box

Source the secret fresh (see "Prerequisites") before each
`ansible-playbook` run. Adding a new operator = append their pubkey
to `OPERATOR_SSH_PUBKEYS` in the secret, then `--tags users`.

### 5. Smoke-test SSH connectivity

```bash
eval "$(aws secretsmanager get-secret-value --profile soroban-admin --region eu-central-1 \
  --secret-id soroban/production/operator/env --query SecretString --output text)"
cd infra-hetzner/ansible/
ansible -i inventory.ini all -m ping
# Expected: ch-prod-01 | SUCCESS => { "ping": "pong" }
```

## Routine deploy

Every change to anything under `infra-hetzner/` or to
`docker-compose.prod.yml` lands via this flow:

```bash
eval "$(aws secretsmanager get-secret-value --profile soroban-admin --region eu-central-1 \
  --secret-id soroban/production/operator/env --query SecretString --output text)"
cd infra-hetzner/ansible/
AWS_PROFILE=soroban-admin ansible-playbook -i inventory.ini site.yml
```

With `indexer_box_running=true` in the inventory, the run first asks AWS
whether the indexer Lambda is off, hence `AWS_PROFILE`. Without an answer it
stops before it changes the box.

`--check --diff` is supported for a dry run; `--tags` scopes a
re-run to a subset of roles. Common targeted commands:

```bash
# Re-render /srv/app/.env, reload Caddy, recreate containers
# whose env changed.
ansible-playbook ... --tags app

# Apply only OS-hardening changes (sshd, ufw, fail2ban).
ansible-playbook ... --tags security

# Apply only Hetzner Robot side-channel changes (firewall, rDNS).
ansible-playbook ... --tags hetzner

# Reconcile the Borg Storage Box subaccount + authorised_keys via
# the Cloud API, then run a one-off validation backup. Skip the
# validation backup with -e storagebox_run_backup_validation=false.
ansible-playbook ... --tags storagebox
```

> **Docker log rotation — one-time container recreate.** The CH log cap
> (`logging: json-file max-size=100m max-file=5` in `docker-compose.prod.yml`)
> only applies to containers **created after** it lands. A `--tags app` run
> recreates the `clickhouse` service when its compose definition changed, so
> the cap takes effect then. If you deployed the backup change via a narrower
> tag set, force it once explicitly (the running container keeps its old,
> unbounded log driver because `daemon.json` has `live-restore: true`):
>
> ```bash
> docker compose -f /srv/app/docker-compose.yml \
>                -f /srv/app/docker-compose.prod.yml up -d --force-recreate clickhouse
> # verify the cap is live:
> docker inspect -f '{{.HostConfig.LogConfig}}' clickhouse   # → max-size:100m max-file:5
> ```

> **Single-file bind mounts pin the inode — an edit can reach the box and
> still not reach the process.** Thirteen files are mounted into a container
> individually rather than as a directory: `Caddyfile` and `ca/ca.crt` into
> `app-caddy-1`, and eleven `config.d/*.xml` + `users.d/*.xml` into
> `app-clickhouse-1`. A single-file bind mount follows the **inode**, not the
> path, and rsync's default temp-file + rename hands every sync a new one — so
> the container goes on reading the pre-sync file no matter how correct the
> deploy looked.
>
> Both sync tasks now pass `--inplace`, which writes into the existing file and
> keeps the inode. This is not theoretical on either side: the 2026-07-06
> `prices_writer` grant needed a `--force-recreate clickhouse` before the XML
> took effect, and from that same deploy until task 0513 found it, Caddy served
> a Caddyfile that no longer existed at that path — where neither the
> `Reload caddy` handler (a per-service **restart**) nor a manual
> `caddy reload` would have helped: both re-read the same orphan. Repo green,
> box green, handler green, nothing changed. The `Restart compose stack`
> handler's own comment already describes this trap; the Caddyfile checksum
> task just notifies the other one.
>
> A container already pinned to an orphan needs one recreate to re-anchor:
>
> ```bash
> docker compose -f /srv/app/docker-compose.yml \
>                -f /srv/app/docker-compose.prod.yml up -d --force-recreate caddy
> # the two must agree afterwards (same check works for clickhouse):
> stat -c %i /srv/app/infra-hetzner/Caddyfile
> docker exec app-caddy-1 stat -c %i /etc/caddy/Caddyfile
> ```

## Post-deploy verification

After the first deploy and after any potentially disruptive
re-run:

```bash
ssh deploy@<ch-prod-01-ip>

# All three services should report healthy.
docker compose -f /srv/app/docker-compose.yml \
               -f /srv/app/docker-compose.prod.yml ps

# CH responds intra-host.
docker exec clickhouse clickhouse-client -q 'SELECT version()'

# Caddy enforces what the Caddyfile says. Read it back from the RUNNING
# process — the file on disk has already been the wrong answer once (see
# the inode gotcha above). All four values should read 7200 s except
# dial_timeout at 10 s.
docker exec app-caddy-1 wget -qO- http://127.0.0.1:2019/config/ \
  | tr '{,}' '\n' | grep -i timeout

# CH responds via Caddy with a valid client cert.
exit
clickhouse-client --secure \
  -h "$CH_DOMAIN" \
  --user default --password "$CLICKHOUSE_PASSWORD" \
  --config-file ~/.clickhouse-client/config.xml \
  -q 'SELECT version()'

# Synthetic negative: connection without cert is rejected at TLS layer.
curl -sSI "https://${CH_DOMAIN}/ping"
#   → "alert handshake failure" (TLS abort), NOT 200.

# Synthetic negative: connection with a valid CA-signed cert
# whose CN is NOT in `CLICKHOUSE_CN_USER_MAP` gets 403 at the HTTP
# layer (the Caddy `map` IS the allowlist — unmapped CN yields an
# empty `{ch_user}` and the @no_user matcher returns 403 before
# any backend hop). Issue a throwaway cert for this test, then
# leave its CN out of the map — confirm that absence denies traffic.
```

## Adding a developer

Two values in the operator env secret drive this (no group_vars
edit, no commit): `CLICKHOUSE_CN_USER_MAP` for ClickHouse and,
only for people who operate the box, `OPERATOR_SSH_PUBKEYS` for SSH.
Follow the runbook
[`docs/runbooks/internal-ca-and-certificates.md`](../docs/runbooks/internal-ca-and-certificates.md):
["Developer read-only (dev_read)"](../docs/runbooks/internal-ca-and-certificates.md#developer-read-only-dev_read),
the default, or
["Developer admin (dev_shared) and SSH"](../docs/runbooks/internal-ca-and-certificates.md#developer-admin-dev_shared-and-ssh)
by team decision. The developer makes their key and sends a CSR;
the key never leaves their laptop.

## Removing a developer

Remove their pair from `CLICKHOUSE_CN_USER_MAP` and their key from
`OPERATOR_SSH_PUBKEYS`, then apply both, as in the runbook's
["Revoke a developer or a service"](../docs/runbooks/internal-ca-and-certificates.md#revoke-a-developer-or-a-service).
The `users` role rebuilds `authorized_keys` from scratch each run, so
removing the line evicts SSH access; the Caddy `map` snippet is
re-rendered from `CLICKHOUSE_CN_USER_MAP`, so removing the CN evicts
mTLS access.

If the offboarding is hostile (laptop unreturned), the CN
removal is the immediate access cut — no CA rotation needed, no
CRL/OCSP infrastructure required.

## Planned reboot (task 0237)

**Owner of reboots and patching on ch-prod-01: stkrolikiewicz.** The
`security` role installs security updates every day but never reboots
(`Automatic-Reboot "false"`, task 0227). An update to the kernel, libc or
systemd leaves `/var/run/reboot-required` and keeps running the old code
until a reboot; on Ubuntu 24.04 that flag comes back about every 15 days.

**Slot:** weekly, at a time agreed with the teams that run on this box
(the explorer, stellar-prices-api, stellar-x402). Not agreed yet: until it
is, each reboot is agreed ahead. The first reboot by this procedure was on
2026-12-07, so stellar-x402's rule for a missed slot (its task 0166) can be
pinned.

Everything on the box stops for the reboot: ClickHouse (the explorer's API,
indexer and enrichment, and stellar-prices-api), Caddy, and x402's
facilitator with its OpenBao and Postgres.

### Before

1. **Is one due?** No file means no reboot this week:

   ```bash
   ssh deploy@<ch-prod-01-ip> 'test -f /var/run/reboot-required && cat /var/run/reboot-required.pkgs; uptime'
   ```

2. **Tell the three teams** the day before and again when you start:
   `#soroban-block-explorer-bot`, `#stellar-x402-bot` and the
   stellar-prices-api team.
3. **Nothing else running:** no deploy, no backfill, and none of the box's
   scheduled backups: x402's pgBackRest backup (daily 02:30 UTC,
   `x402-backup-testnet@production.timer`), the OpenBao snapshot (daily
   03:15 UTC, `x402-openbao-snapshot.timer`) and Borg (Sunday 03:30 UTC,
   `BORG_CRON_*`). In practice: not between 02:30 and 04:00 UTC, and on
   Sunday only once Borg is done:
   `sudo flock -n /run/lock/ch-backup.lock echo idle` prints `idle`.
4. **Pause every consumer that writes to this ClickHouse:** the explorer's
   indexer and enrichment worker in both environments, and
   stellar-prices-api's ledger processor. Disabling an event-source mapping
   loses nothing: the messages wait in their queues (the quick lever in
   [`docs/deployment.md`](../docs/deployment.md); for prices, its own
   `docs/runbooks/0139-asset-id-migration.md`, W3). Never set a function's
   concurrency to 0 instead: throttled receives count toward
   `maxReceiveCount` and push messages to the DLQ.

   ```bash
   export AWS_REGION=eu-central-1 AWS_PROFILE=<your admin profile>
   CONSUMERS=(production-soroban-explorer-indexer production-soroban-explorer-enrichment-worker
              testnet-soroban-explorer-indexer testnet-soroban-explorer-enrichment-worker
              prices-production-ledger-processor)
   for f in "${CONSUMERS[@]}"; do
     for u in $(aws lambda list-event-source-mappings --function-name "$f" --query 'EventSourceMappings[].UUID' --output text); do
       echo "$f $(aws lambda update-event-source-mapping --uuid "$u" --no-enabled --query State --output text)"
     done
   done
   ```

   While production's indexer runs on the box (`indexerBox.live` in
   `infra/envs/production.json`), take `production-soroban-explorer-indexer`
   out of the list: resuming it would start a second indexer. Once the
   enrichment worker runs on the box and its Lambda's mapping is off, take
   `production-soroban-explorer-enrichment-worker` out too, and
   `prices-production-ledger-processor` once prices' processor runs on the box:
   resuming it would start a second one. Leave the containers running. The indexer retries until ClickHouse is back. The worker
   gets a message three times, 3 minutes apart: if ClickHouse is away for more
   than about 6 minutes, the few that were still queued land in
   `production-enrichment-dlq`, so redrive them
   ([`docs/runbooks/dlq.md`](../docs/runbooks/dlq.md)).

   This is for noise, not for data: the indexers resume from their cursors
   and prices from its ClickHouse cursor. Without the pause every doorbell
   fails while ClickHouse is down, `*-indexer-failures` and
   `*-ledger-processor-dlq-depth` page, and the DLQs need a purge afterwards.

5. **Note x402's state:** `systemctl list-units 'x402*'` and the
   `/supported` check (stellar-x402 `docs/runbook.md`, "Reboots and Docker
   upgrades": nothing else to do for x402 beforehand).

### Reboot

```bash
ssh deploy@<ch-prod-01-ip> 'sudo systemctl reboot'
```

The pages that follow are expected, one each (ADR 0054 rule 4): the
explorer's `production-ingestion-stall`, `testnet-ingestion-stall` and
`api-gateway-5xx`, stellar-prices-api's ClickHouse-side alarms (among them
`prices-production-ledger-processor-lag`, whose queue ages while its
consumer is paused), x402's uptime probe and the monitoring VM's target
rules. Each one recovers when its side is back. The two stall pages come about
10 minutes after the pause (measured 2026-12-07); don't hold the reboot for them.

### After

1. **ClickHouse and Caddy** come back through `soroban-stack.service`, not
   through their restart policy: its `ExecStop` ran `compose down` at
   shutdown, and at boot `ExecStart` runs `up -d` within 300 s. Run
   [Post-deploy verification](#post-deploy-verification). If the stack is
   not up:

   ```bash
   systemctl status soroban-stack
   journalctl -u soroban-stack -b
   cd /srv/app && sudo docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
   sudo systemctl restart soroban-stack   # once the cause is clear
   ```

   A cause in an image or config is fixed through [Routine deploy](#routine-deploy),
   never by an edit on the box.

2. **x402** came back by itself: `systemctl list-units 'x402*'` all
   active, `/supported` answers 200, and OpenBao says `Sealed false`
   (stellar-x402 `docs/runbook.md`, "Reboots and Docker upgrades"):

   ```bash
   cd /srv/x402/openbao && sudo docker compose exec -T openbao bao status
   ```

3. **The new kernel runs.** The missing flag proves nothing: `/run` is
   cleared by any boot, even one into the old kernel. Compare the running
   kernel with the newest one installed:

   ```bash
   ssh deploy@<ch-prod-01-ip> 'uname -r; ls /boot/vmlinuz-* | sort -V | tail -1; uptime'
   ```

   Done when `uname -r` matches the newest `vmlinuz-*`. A reboot restarts
   every process, so the libraries need no check of their own.

4. **Resume** the consumers: the same list, the loop from Before step 4 with
   `--enabled`. The indexer, the enrichment worker and prices' processor,
   where they run on the box, came back by themselves (`docker ps`). If one did
   not, in `/srv/app`:
   `docker compose -f docker-compose.ingestion.yml up -d --force-recreate <indexer|enrichment>`,
   or `sudo docker compose -f docker-compose.prices.yml up -d --force-recreate`.
   With `galexie_box_store=true` the indexer needs the box store's file too, or
   it comes back reading S3: the command is at the top of
   `docker-compose.ingestion.box-store.yml`.
   Then watch `production-ingestion-stall`, `testnet-ingestion-stall` and
   `prices-production-ledger-processor-lag` go back to OK, check that
   `prices-ingest-dlq-production` and the explorer's DLQs are empty, and run
   the continuity query in [`docs/runbooks/health.md`](../docs/runbooks/health.md).
5. **Tell the teams** it is done, and record the date and anything that
   needed a hand in task 0237.

If the box does not come back, [Box is unreachable](#box-is-unreachable-kernel-panic--hardware-fault).
If an x402 unit stays down: its `journalctl -u`, and a fix by pull request
in stellar-x402, never an edit on the server.

## Disaster recovery

### Box is unreachable (kernel panic / hardware fault)

1. From Hetzner Robot UI, reboot via management console. Wait
   for the box to come back; if it returns, `--tags app` to
   re-establish containers.
2. If a clean reboot fails: boot the rescue system from Robot UI.
   The box is on `mdadm` RAID 1 → either disk surviving is enough
   to mount and inspect.
3. If the data array is intact: replace the failed disk
   (Hetzner can do this; raise a support ticket), re-add the
   replacement to the array, let it rebuild.
4. If the data array is gone: see "Total loss" below.

### Total loss

> **Active-compromise variant**: if the box loss is the result
> of an active compromise (rooted, ransomware, suspected
> data-exfiltration), the FIRST step is to evict the dead box's
> Borg SSH public key from the Storage Box BEFORE provisioning
> the new box. Otherwise the attacker — who still has the dead
> box's `/root/.ssh/borg_ed25519` — can `borg delete` every
> archive while you set up the replacement. The dead key lives in
> the subaccount's `authorized_keys`, which is reachable over SSH
> only from inside Hetzner (`reachable_externally: false`) — you
> cannot reach it from your laptop. Cut access via the **Cloud
> API**, which needs no connection to the Storage Box: disable SSH
> on the Borg subaccount, or delete it. In the Hetzner Console:
> Storage Boxes → the box → Sub-accounts → turn SSH off (or delete
> the subaccount). Equivalently, with `HCLOUD_TOKEN`/`STORAGEBOX_ID`
> set, run `hetzner.hcloud.storage_box_subaccount` with
> `access_settings.ssh_enabled=false` (or `state: absent`). This
> instantly revokes the attacker's key-based access. Only then
> proceed with step 1; the full playbook run in step 4 recreates /
> re-enables the subaccount with only the new box's key authorised.

1. Order a new dedicated server in Hetzner Robot UI.
2. Apply `installimage.conf` from this directory via the Hetzner
   installimage tool. Reboots into fresh Ubuntu 24.04 on RAID 1.
3. Update `inventory.ini` with the new IP.
4. Run the full playbook, skipping the first-run validation backup
   (you are about to restore, not back up), and Galexie and the ingestion
   services, which step 8 starts on the restored data:

   ```bash
   ansible-playbook -i inventory.ini site.yml \
       -e storagebox_run_backup_validation=false \
       --skip-tags galexie,ingestion
   ```

   This brings the stack up empty, generates a new Borg SSH keypair
   on the box, and — via the `storagebox` play — reconciles the
   Storage Box subaccount and **authorises the new box's pubkey on
   it automatically** (overwriting `authorized_keys`, which also
   revokes the dead box's key). No manual Robot UI / Console step.

5. Restore from the most recent Borg snapshot (FREEZE-based — task 0236).

   Each database has its own archives: the explorer's `default` in
   `ch-<stamp>`, `prices` in `prices-<stamp>`. Run the block below once for
   each, starting with `default`.

   > **If the prices Lambdas can reach this ClickHouse** (a restore in place, not
   > a new box), stop the prices ledger processor before the `prices` pass and
   > start it cold after step e2. It keeps its list of pools in memory: running
   > through the restore it would skip their trades, and never write back the
   > pools it learned since the backup. Stop the prices cleanup worker too, until
   > the coarse candles are rolled
   > ([`docs/backups.md`](../docs/backups.md#after-a-restore--re-ingest-the-gap)):
   > it deletes the 1-minute candles they are rolled from.

   The archive contains: immutable MergeTree **parts**, the **live schema**
   (`_schema.sql` — `SHOW CREATE` of every table+dictionary), the **views**
   (`_views.sql`; an archive from before task 0686 has none, so there re-run
   the `db-clickhouse-init` sidecar in place of step e2), and a
   **uuid↔name map** (`_table_uuids.tsv`). You re-create the EXACT schema
   from `_schema.sql` (NOT `init.sql` — which can drift from prod via online
   ALTERs), then re-attach the parts. There is no SQL `RESTORE`.

   > Drill-tested locally end-to-end (mixed partitioned/plain/RMT schema,
   > full FREEZE→borg→extract→ATTACH roundtrip, fingerprints matched). A real
   > BX21 restore is still the operator's first LIVE exercise — rehearse it
   > once on a throwaway box.

   ```bash
   ssh deploy@<new-box-ip>
   sudo -i   # the extracted parts are not readable by `deploy`
   DB=default   # second time: DB=prices
   SB="ssh://<sb-user>@<sb-host>:23/./backups/clickhouse"   # from `borg list`
   export BORG_PASSCOMMAND="cat /etc/soroban-backup/borg.passphrase"
   export BORG_RSH="ssh -i /root/.ssh/borg_ed25519"          # cron key; root has no default identity

   # a) pick the archive (prefer the most recent that did NOT end with
   #    warnings in `borg list`, if a clean later one exists)
   sudo -E borg list "$SB"

   # b) extract. The archive stores paths RELATIVE to the freeze root
   #    (`store/<uuid>/…`, `_schema.sql`, `_table_uuids.tsv`), so they land
   #    directly in the directory you extract from (Borg has no --target).
   SHADOW=/tmp/borg-restore-$DB
   mkdir -p "$SHADOW"
   ( cd "$SHADOW" && borg extract "$SB::<archive>" )   # ch-<stamp> or prices-<stamp>

   CB="sudo docker compose -f /srv/app/docker-compose.yml -f /srv/app/docker-compose.prod.yml exec -T clickhouse"
   chq() { $CB clickhouse-client --config-file=/etc/clickhouse-backup/client.xml "$@" </dev/null; }

   # c) recreate the EXACT snapshot schema (replaces the init.sql schema the
   #    stack just created — so the recreated tables match the frozen parts
   #    even if prod had online ALTERs not in init.sql). Only the archive's
   #    tables are dropped: the rest, like the copies in prices that the
   #    backup skips, could not be restored.
   chq --query="CREATE DATABASE IF NOT EXISTS $DB"
   for t in $(chq --query="SELECT name FROM system.tables WHERE database='$DB' AND engine IN ('View', 'MaterializedView')") $(cut -f2 "$SHADOW/_table_uuids.tsv"); do
     chq --query="DROP TABLE IF EXISTS $DB.\`$t\` SYNC SETTINGS max_table_size_to_drop = 0"
   done
   for d in $(chq --query="SELECT name FROM system.dictionaries WHERE database='$DB'"); do
     chq --query="DROP DICTIONARY IF EXISTS $DB.\`$d\`"
   done
   # apply captured DDL (file on stdin — NOT chq, which redirects </dev/null)
   $CB clickhouse-client --config-file=/etc/clickhouse-backup/client.xml --multiquery < "$SHADOW/_schema.sql"

   # d) ATTACH each table's frozen parts.
   #    GOTCHAS: HOST path via the bind mount (data_paths[1] shows the
   #    container path); chown 101:101 after cp (else ATTACH EPERM);
   #    partitioned parts are `<pid>_*` not `all_*` → copy `*_*` and ATTACH
   #    PART per part; `chq </dev/null` avoids the docker-exec stdin-steal.
   #    A "NO PARTS" / "ATTACH FAILED" / "PARTIAL" line is a RED FLAG (table
   #    restores EMPTY or with missing rows) — investigate; do not ignore.
   #    The exception is a table that a view rewrites whole every minute or
   #    two, which gets a new UUID each time: `current_prices` in prices;
   #    `accounts_recent`, `balance_aggregates`, `pool_activity` in default.
   #    Step e2 fills those again.
   miss=""
   while IFS=$'\t' read -r olduuid table; do
     [ -z "$table" ] && continue
     newuuid=$(chq --query="SELECT toString(uuid) FROM system.tables WHERE database='$DB' AND name='$table'" | tr -d '\r\n')
     [ -z "$newuuid" ] && { echo "!! MISSING TABLE $table (schema apply failed?)"; miss="$miss $table"; continue; }
     src="$SHADOW/store/${olduuid:0:3}/$olduuid"
     dst="/srv/clickhouse-data/store/${newuuid:0:3}/$newuuid/detached"
     sudo mkdir -p "$dst"
     if ! sudo cp -r "$src"/*_* "$dst"/ 2>/dev/null; then
       echo "!! NO PARTS for $table — investigate (empty table or path error)"; miss="$miss $table"; continue
     fi
     sudo chown -R 101:101 "$dst"
     # ATTACH every copied part; count successes vs parts present so a single
     # failed ATTACH (corrupt/version-skew part) can't masquerade as success.
     want=$(ls "$dst" | wc -l); got=0
     for part in $(ls "$dst"); do
       if chq --query="ALTER TABLE $DB.\`$table\` ATTACH PART '$part'"; then got=$((got+1))
       else echo "!! ATTACH FAILED: $table part $part"; fi
     done
     if [ "$got" -ne "$want" ]; then echo "!! PARTIAL: $table attached $got/$want parts"; miss="$miss $table"
     else echo "attached: $table ($got parts)"; fi
   done < "$SHADOW/_table_uuids.tsv"
   [ -n "$miss" ] && echo "!!!! NOT FULLY RESTORED:$miss — DO NOT declare success"

   # e) reload dictionaries (cache dicts loaded empty on the fresh stack;
   #    they only see the freshly-ATTACHed source rows after a reload).
   chq --query="SYSTEM RELOAD DICTIONARIES"

   # e2) create the views. Only now: a refreshable view starts writing at once.
   $CB clickhouse-client --config-file=/etc/clickhouse-backup/client.xml --multiquery < "$SHADOW/_views.sql"

   # f) completeness + sanity. Every table from _table_uuids.tsv must appear
   #    with rows; RMT counts settle after a background merge (force if needed:
   #    OPTIMIZE TABLE <db>.<t> FINAL).
   chq --query="SELECT name, total_rows FROM system.tables WHERE database='$DB' ORDER BY name FORMAT TSV"

   # g) resume point, `default` only (the prices processor resumes by itself
   #    from `prices.ingest_cursor`). The marker (ledgers) was frozen FIRST → its max is the
   #    last FULLY-committed ledger; restart the indexer from max+1.
   chq --query="SELECT max(sequence)+1 AS resume_from FROM default.ledgers"

   # h) once f) looks right, free the disk before the second pass: the parts
   #    were copied, so each database is on it twice.
   rm -rf "${SHADOW:?}"
   ```

6. Validate the restore of both databases: row counts on a few large tables,
   schema discovery via
   `SELECT database, name FROM system.tables WHERE database IN ('default', 'prices')`.
7. Re-issue any mTLS service certs whose private keys were lost with
   the box (developer laptop certs are unaffected — those keys live
   on the laptops).
8. Start Galexie and the ingestion services: `--tags galexie,ingestion`. It
   needs `aws_signing_helper` (stellar-x402's playbook), and makes new keys
   whose CSRs you sign before it starts anything
   ([`ca/README.md`](ca/README.md#signing-a-csr-made-on-the-box)).

   With `galexie_box_store=true` the ledger files died with the box, and on an
   empty store Galexie begins at `galexie_start_ledger`. So first set that in
   `inventory.ini` to `resume_from` of step 5 g, and add
   `-e galexie_new_store=true` to the run: Galexie exports from there again,
   and the indexer follows. After a long gap, fill it from the public lake
   first ([`docs/backups.md`](../docs/backups.md#after-a-restore--re-ingest-the-gap))
   and take `resume_from` again. The new `galexie_start_ledger` goes into
   `inventory.ini.example` and to the other operators.

   Prices' processor starts last. Its metrics key died with the box, and with
   `prices_box_running=true` the run stops on that before it starts anything. So:

   - add `-e prices_box_running=false` to the run above;
   - put the new IP in `/prices/production/box-ip` and deploy stellar-prices-api's
     Compute stack: the key works from that address only;
   - delete the old key and make a new one, then check it: Prepare, steps 2 to 4, in
     [Prices' processor on the box](#prices-processor-on-the-box-task-0694-stellar-prices-api-0367);
   - run `--tags ingestion` with `prices_box_running=true`.

9. Re-point the prod DNS A-record at the new IP. Caddy obtains a new
   LE cert on first request; mind the LE rate limit (5 certs/week
   per domain) if you have already issued recently.
10. Smoke-test from a dev cert end-to-end before announcing
    restoration.

### Storage Box (BX21) is lost

Backups are off-site replicated only against operator-managed
backups (Borg → BX21 is the primary; no secondary). If BX21 is
lost, re-order, init a new Borg repo, accept the historical-
backup gap until the next weekly run lands.

### CA private key compromise

See `infra-hetzner/ca/README.md` §Compromise response.

## Operating notes

### Caddy / Let's Encrypt

- LE certificate state lives in the `caddy-data` Docker volume.
- The first deploy obtains a cert via http-01; Caddy renews
  automatically when within 30 days of expiry.
- DNS for `$CH_DOMAIN` must point at the server IP **before** the
  first deploy or the http-01 challenge fails. Caddy retries
  automatically once DNS is corrected. The record itself is a DNS-only
  Cloudflare A record in soroban-infrastructure (`cloudflare/clickhouse.tf`).

### ClickHouse RBAC + auth model

Per-service users + profiles + quotas, plus the Caddy CN→user
mapping that drives proxy-trust identity, are documented in
[`docs/architecture/security/clickhouse-rbac.md`](../docs/architecture/security/clickhouse-rbac.md).
That file is the source of truth for the user matrix, profile /
quota definitions, the `CLICKHOUSE_CN_USER_MAP` env var format,
cert revocation procedure, and known limitations (notably that
quotas are NOT enforced for Caddy-proxied requests on CH 26.3 —
DoS protection lives in other layers).

### ClickHouse password rotation

The `default` ClickHouse user keeps a password (host-side admin
only: sidecar `db-clickhouse-init`, backup script, operator after
`ssh deploy && sudo`). External clients reach scoped users via
Caddy proxy-trust without ever touching this password — see the
RBAC doc above.

1. Put the new value in `CLICKHOUSE_PASSWORD` in
   `soroban/production/operator/env`, with
   the runbook's ["Change the CN map"](../docs/runbooks/internal-ca-and-certificates.md#change-the-cn-map) steps 1–3.
2. Source the secret fresh (see "Prerequisites").
3. `ansible-playbook ... --tags app` re-renders `/srv/app/.env`
   and recreates the CH container so the new password takes
   effect at the engine level.

### Borg passphrase rotation

**Two distinct scenarios — pick the right one. The wrong choice
in the wrong scenario leaves stolen archives still decryptable
by the attacker.**

#### Scenario A — scheduled rotation (no leak suspected)

Use `borg key change-passphrase`. This re-encrypts only the
key blob stored in the repo; historical archives stay
accessible to anyone who knows the new passphrase.

1. SSH to the box.
2. ```bash
   BORG_PASSCOMMAND="cat /etc/soroban-backup/borg.passphrase" \
   BORG_NEW_PASSCOMMAND="echo <new-passphrase>" \
   BORG_RSH="ssh -i /root/.ssh/borg_ed25519" \
   borg key change-passphrase "$BORG_REPO"
   ```
   (Without `BORG_NEW_PASSCOMMAND` the command prompts
   interactively, which does not work over `ansible exec`.)
3. Put the new value in `BORG_PASSPHRASE` in
   `soroban/production/operator/env`, with
   the runbook's ["Change the CN map"](../docs/runbooks/internal-ca-and-certificates.md#change-the-cn-map) steps 1–3, and load it fresh.
4. Re-deploy `--tags backup` to write the new passphrase to
   `/etc/soroban-backup/borg.passphrase`.

#### Scenario B — leak response (current passphrase compromised)

`change-passphrase` is **insufficient**. The repo on BX21
contains:

- Per-archive ciphertext encrypted with the data key.
- The data key, stored in the repo header, encrypted with
  the passphrase.

`change-passphrase` re-encrypts only the second item. Anyone
who already exfiltrated the repo and the old passphrase still
holds a copy of the data key — and can decrypt every historical
archive forever, regardless of subsequent passphrase changes.

To truly revoke historical access:

1. Cut the leak: rotate the SSH key the attacker may have used
   (`/root/.ssh/borg_ed25519`) — see "Adding a developer" /
   the backup role for re-issuance.
2. **Create a fresh Borg repo with a fresh passphrase.**
   `borg init` a new directory on BX21 (e.g. `./backups/ch-v2/`).
   The old repo still exists on BX21 but new backups land in
   the new one.
3. Update `borg_repo_path` in `group_vars/all.yml` to point at
   the new path; put the new passphrase in `BORG_PASSPHRASE` in
   `soroban/production/operator/env` and re-run `--tags backup`.
4. Hold the old repo for a short retention window (recovery
   from the period before the leak detection), then `borg
delete` it.
5. Accept the gap: archives from between leak-detection and
   new-repo cut-over are not yet protected from the leaked
   passphrase. There is no faster mitigation without
   reproducing the data from scratch (re-indexing the public
   Stellar chain).

`borg recreate` exists as a third option to re-encrypt all
archives in place with new key material, but takes time
proportional to repo size (hours on this dataset) and holds
the repo lock the whole time. Acceptable for a controlled
maintenance window; not for rapid incident response.

### versitygw (box store, task 0690)

S3-compatible store for raw ledger files in stage 2 of 0685; deploy with
`ansible-playbook -i inventory.ini site.yml --tags versitygw`. Port 7070 on
`127.0.0.1` only; root keys in `/etc/versitygw/root.env` (made on the box);
objects are plain files under `/var/lib/versitygw/<bucket>/`. A daily cron
(`/usr/local/bin/versitygw-cleanup`) keeps 14 days and never deletes the
highest ledger, Galexie's resume point. Compose commands on this project
need `sudo` (`sudo docker compose -f docker-compose.versitygw.yml ps` in
`/srv/app`): compose reads the root-only `root.env` on every command. A
request from the box, keys on stdin:

```bash
sudo sh -c '. /etc/versitygw/root.env && printf "user = \"%s:%s\"\n" "$ROOT_ACCESS_KEY_ID" "$ROOT_SECRET_ACCESS_KEY" | curl -sS -K - --aws-sigv4 aws:amz:eu-central-1:s3 http://127.0.0.1:7070/stellar-ledger-data?max-keys=5'
```

### Galexie to the box store (task 0691)

`galexie_box_store` in `inventory.ini` says where the ledger files go:

| `galexie_box_store` | Galexie writes to and the indexer reads               |
| ------------------- | ----------------------------------------------------- |
| `false` (default)   | S3, `production-stellar-ledger-data`; the rollback    |
| `true`              | the box store, versitygw on this box; S3 gets nothing |

One switch for both, since the indexer finds a new ledger only where Galexie
puts it. A run of `--tags galexie` or `--tags ingestion` compares it with the
Galexie on the box, running or stopped, and stops if they differ, so a laptop
that missed the change cannot undo it. A move therefore takes two things:
Galexie stopped by hand, and `-e galexie_move=true` on that one run.

Galexie resumes after the newest ledger of the store it writes to. So the new
store first gets the newest 200 ledgers of the old one, with
`/etc/galexie-box/seed`; a run of it again copies only what is missing. On the
box, for the commands below:

```bash
cd /srv/app
on_s3() { sudo docker compose -f docker-compose.galexie.yml --env-file galexie.env "$@"; }
on_box() { sudo docker compose -f docker-compose.galexie.yml -f docker-compose.galexie.box-store.yml --env-file galexie.env --env-file /etc/versitygw/root.env "$@"; }
```

**Prepare** (Galexie and the indexer keep running):

1. `ansible-playbook -i inventory.ini site.yml --tags versitygw,galexie,ingestion`,
   with `galexie_box_store=false`. It installs the files and restarts
   versitygw, which nothing uses yet.
2. Try the copy. Expect `to-box: copied 200, already there 0, newest …`:

   ```bash
   on_box run --rm -T --no-deps --entrypoint /etc/galexie-box/seed galexie to-box
   ```

3. Prices' processor is prepared ([below](#prices-processor-on-the-box-task-0694-stellar-prices-api-0367)),
   and so are its alarms and its rollback's schedule (stellar-prices-api 0367, 1e).
4. Every operator updates their checkout to a `develop` that has this section.
   An older one ignores `galexie_box_store` and has no check: after the switch
   its runs would move Galexie back to S3, or versitygw back to its old region,
   where it refuses every request.

**Switch.** `cursor` and `AWS_PROFILE` are those of "Indexer on the box":

1. Start healthy: `production-ingestion-stall` is OK, `cursor` is seconds
   behind, and no deploy, backfill, backup or reboot is under way. The public
   lake, which prices' processor falls back to, has files from the last minutes:

   ```bash
   curl -s 'https://aws-public-blockchain.s3.us-east-2.amazonaws.com/?list-type=2&max-keys=3&prefix=v1.1/stellar/ledgers/pubnet/F' | grep -oE '<(Key|LastModified)>[^<]+'
   ```

2. `on_s3 stop galexie` (up to 120 s). Nothing new is written from here on.
3. Turn prices' Lambda off, as its "Start" says. Then `cursor` twice, 30
   seconds apart, gives the same `max(sequence)`.
4. Seed again, the command of Prepare. The newest ledger it prints is the
   cursor's.
5. Set `galexie_box_store=true` and `prices_box_running=true` in
   `inventory.ini`, and run
   `ansible-playbook -i inventory.ini site.yml --tags galexie,ingestion -e galexie_move=true`.
   It stops before any change if the box store lacks the indexer's newest ledger.
6. Check:

   - `docker logs --since 10m galexie-galexie-1 | grep -E 'will resume|Uploaded'`
     has `will resume at later start ledger of <cursor + 1>`, then `Uploaded`.
     The first upload comes after under a minute, or after up to ~20 minutes if
     the core has to catch up. On 2026-12-23 it came after 2 minutes, then
     nothing for 4 while the core waited for a checkpoint;
   - `docker logs ingestion-indexer-1` starts with
     `"ledger_endpoint":"http://versitygw:7070"`, and has no `ERROR`;
   - `cursor` moves, and the continuity query in
     [`docs/runbooks/health.md`](../docs/runbooks/health.md) answers 0;
   - prices' processor: step 3 of its "Start".

7. Set both switches in `inventory.ini.example` by pull request, and tell the
   other operators to set them in their own `inventory.ini`, in a checkout
   updated as in Prepare.

A catch-up of the core pages `production-ingestion-stall` once, about 9 minutes
after the last ledger, and it clears by itself. So do prices' two alarms,
`prices-production-ingestion-stall` and `-lake-fallback`; the second stays on
for about 20 minutes after the last read from the lake.

**Roll back** (also when versitygw is what broke):

1. `on_s3 stop galexie`.
2. Leave prices' processor running, with `prices_box_running=true`. What the box
   store does not have it reads from the public lake: at once, or after two
   minutes when versitygw gives no answer. `prices-production-lake-fallback`
   stays on until Galexie writes here again. If its Lambda still exists, S3's
   events fill the queue again and `prices-production-ledger-processor-lag` may
   fire: leave the mapping `Disabled`, or two processors race the cursor.

   Two things can still stop it:

   - the lake stands still, as for over 84 minutes on 2026-12-18. The processor
     waits and goes on from its cursor;
   - versitygw answers, but slowly or with a bad file; or it has lost its bucket,
     and the processor starts again. Then set
     `LEDGER_S3_ENDPOINT: http://127.0.0.1:9` in `docker-compose.prices.yml`: the
     run in step 4 installs it, and after two minutes every file comes from the
     lake. Make it a pull request too, or a run from another checkout puts the
     old address back. Undo it before Galexie returns here.

3. Copy the newest 200 ledgers to S3, read from the disk. Expect the store's
   newest ledger in the answer:

   ```bash
   on_s3 run --rm -T --no-deps -v /var/lib/versitygw/stellar-ledger-data:/box:ro --entrypoint /etc/galexie-box/seed galexie to-s3
   ```

   If the disk cannot be read, or `cursor` is more than 200 ledgers behind the
   store's newest, skip this and set `galexie_start_ledger` in `inventory.ini`
   to `cursor` + 1. Galexie begins there when S3 has nothing newer, and exports
   the rest again. Without it, it would go back to S3's last ledger from before
   the switch or, once S3 has expired that one (30 days), to the old
   `galexie_start_ledger`, and the indexer would wait for all of it.

4. Set `galexie_box_store=false` in `inventory.ini` and run
   `--tags galexie,ingestion -e galexie_move=true`. Never add `versitygw`: its
   role comes first and fails the run while versitygw is down.
5. Check as in the switch: Galexie resumes, `cursor` moves, and the indexer's
   `ledger_endpoint` is `aws`. Prices' own cursor moves too: the query of step 3
   of its "Start".
6. What you changed in `inventory.ini` goes into `inventory.ini.example` and to
   the other operators, as in the switch.

S3 keeps a gap between the switch and the first ledger it got back. Nothing here
reads it; the public lake has them.

**While Galexie writes here:**

- An `up` by hand takes both compose files, as `on_box` does. With the first
  one alone it would move Galexie, or the indexer, back to S3.
- **versitygw is on the live path.** A run of `--tags versitygw` that recreates
  it fails an upload, and Galexie exits and starts again: treat it as a Galexie
  bump.
- The box store holds 14 days. After a restore of ClickHouse from an older
  backup, the ledgers in between come from the public lake, with
  `backfill-runner` ([`docs/backfills.md`](../docs/backfills.md)). A lost box
  takes the store with it: [Total loss](#total-loss), step 8.

### Indexer on the box (task 0694)

`docker-compose.ingestion.yml` runs the explorer's indexer (`serve`) beside
ClickHouse; role `ingestion` installs it. It and the Lambda
`production-soroban-explorer-indexer` must **never run together**: they would
race the cursor, and neither notices the other. Two switches say which one
runs:

| Switch                                            | Off (default)                                | On                                                                             |
| ------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------ |
| `indexer_box_running` in `inventory.ini`          | the role installs files and starts nothing   | the role starts the container, after checking that the Lambda's mapping is off |
| `indexerBox.live` in `infra/envs/production.json` | Compute leaves the Lambda's mapping as it is | Compute deploys the mapping disabled                                           |

`false` in either does not stop what already runs; with the container running
and `indexer_box_running=false`, a full run or `--tags ingestion` stops before
it changes the box. On your machine, for the
commands below:

```bash
export AWS_REGION=eu-central-1 AWS_PROFILE=<your admin profile>
F=production-soroban-explorer-indexer
mapping() { aws lambda list-event-source-mappings --function-name $F --query 'EventSourceMappings[].[UUID,State]' --output text; }
cursor() { ssh deploy@<ch-prod-01-ip> 'docker exec app-clickhouse-1 clickhouse-client -q "SELECT max(sequence), max(closed_at), now() FROM ledgers"'; }
```

**Prepare** (changes nothing that runs):

1. Release with a Compute tag. Its run's summary, "Box image: indexer", has
   the digest: the box then runs the Lambda's commit.
2. Put that digest in `docker-compose.ingestion.yml` by pull request, then
   install it: `ansible-playbook -i inventory.ini site.yml --tags ingestion`,
   with `indexer_box_running=false`.
3. On the box, pull the image and check both ways out of the container. Expect
   `1` (AWS gave a session; nothing of it is printed) and `clickhouse ok`:

   ```bash
   cd /srv/app && docker compose -f docker-compose.ingestion.yml pull indexer
   docker compose -f docker-compose.ingestion.yml run --rm -T --entrypoint /bin/bash indexer -c \
     '/etc/indexer-box/credential-process | grep -c Expiration; timeout 5 bash -c "</dev/tcp/clickhouse/8123" && echo clickhouse ok'
   ```

**Cut over** (aim for under 8 minutes from step 2 to step 4):

1. Start healthy: `production-ingestion-stall` is OK, `cursor` is seconds
   behind, and no deploy, backfill or reboot is under way.
2. Turn the Lambda off and wait until `mapping` says `Disabled`:

   ```bash
   aws lambda update-event-source-mapping --uuid "$(mapping | cut -f1)" --no-enabled --query State --output text
   ```

3. Wait for the invocation already under way. A still cursor alone does not
   prove it ended: one file can hang for 120 s, and then the run goes on. The
   Lambda's last line must be a `REPORT`, not a `START`:

   ```bash
   aws logs tail /aws/lambda/$F --since 15m --format short | grep -E ' (START|REPORT) ' | tail -1
   ```

   Then `cursor` twice, 30 seconds apart, gives the same `max(sequence)`. One
   that was catching up can take minutes.

4. Set `indexer_box_running=true` in `inventory.ini` and run
   `ansible-playbook -i inventory.ini site.yml --tags ingestion`, with the
   `AWS_PROFILE` above. The run first asks AWS for the mapping and stops if
   it is not `Disabled`.
5. The service continues from `max(sequence)`; it takes no start ledger.
   Check:

   - `docker logs --since 2m ingestion-indexer-1` on the box has the line
     `indexer serve — starting`, then no `ERROR`;
   - `cursor` moves and is seconds behind;
   - the continuity query in [`docs/runbooks/health.md`](../docs/runbooks/health.md)
     answers 0;
   - `IngestionLagSeconds` has a point for every minute, below 60:

     ```bash
     aws cloudwatch get-metric-statistics --namespace SorobanBlockExplorer/Indexer \
       --metric-name IngestionLagSeconds --dimensions Name=Environment,Value=production \
       --start-time "$(date -u -d '-15 min' +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" \
       --period 60 --statistics Maximum --output text
     ```

6. Merge and deploy `indexerBox.live: true` soon after, so that the code says
   where the indexer runs. In the same pull request set
   `indexer_box_running=true` in `inventory.ini.example`, and tell the other
   operators to set it in their own `inventory.ini`. Then watch for a few days.

**The stall alarm meanwhile.** `production-ingestion-stall` wants three bad
minutes in a row. While nothing writes there is no data at all, and that paged
only about 9 minutes after the last point (2026-12-07 and 12-11). After that
the lag of the catch-up counts: a 12-minute gap kept it over 60 s for about 4
more minutes. So a switch under 8 minutes should page nobody, and a longer one
pages once and clears by itself (ADR 0054 rule 4). The service sends the metric
every 15 s, stamped with its minute, so each minute has data as under the
Lambda.

**Roll back** (the Lambda resumes from the same cursor, as long as Galexie
writes to S3: with `galexie_box_store=true`, first
[roll that back](#galexie-to-the-box-store-task-0691)):

1. Save the log and **remove** the container, do not only stop it: a stopped
   one is started by nobody's decision on the next `up`, and after a reboot it
   points at a network that is gone.

   ```bash
   cd /srv/app && docker logs ingestion-indexer-1 > ~/indexer-$(date -u +%FT%H%MZ).log 2>&1
   docker compose -f docker-compose.ingestion.yml rm -sf indexer   # up to 130 s: it finishes its file
   ```

2. Set `indexer_box_running=false` in `inventory.ini`.
3. `cursor` twice, as above: nothing writes.
4. Turn the Lambda on, and check as in step 5 (its log is in CloudWatch):

   ```bash
   aws lambda update-event-source-mapping --uuid "$(mapping | cut -f1)" --enabled --query State --output text
   ```

   The queue kept a doorbell for every ledger meanwhile, about 17,000 a day.
   They carry no data and the first one catches up, so after more than a day
   `aws sqs purge-queue` on `production-ledger-ingest`, just before this step,
   saves the empty runs.

5. If `indexerBox.live: true` was deployed, set it back to `false` before the
   next Compute deploy.

**While the indexer runs here**, what used to be done to the Lambda changes:

- **A new version** is a new digest in `docker-compose.ingestion.yml` and
  `--tags ingestion`, with `indexer_box_running=true` in your inventory; a
  Compute deploy no longer ships it. That includes a `stellar-xdr` bump before
  a protocol vote, which the protocol watch does not check here: it reads the
  Lambda. Afterwards `docker inspect -f '{{.Config.Image}}' ingestion-indexer-1`
  on the box shows the new digest.
- **After an `ALTER`** on a table it writes:
  `docker compose -f docker-compose.ingestion.yml restart indexer` (it caches
  the table's columns, like the Lambda).
- **To pause it** (a backfill that needs it stopped): set
  `indexer_box_running=false` in `inventory.ini`, then
  `docker compose -f docker-compose.ingestion.yml rm -sf indexer`. Left at
  `true`, any full run starts it again in the middle of the backfill, so tell
  the other operators too. To resume: `true` and `--tags ingestion`.
- **Logs** are `docker logs ingestion-indexer-1`, 500 MB of them.
  `production-indexer-failures` reads the Lambda's log group and stays quiet;
  `production-ingestion-stall` is the alarm that covers this.

### Enrichment worker on the box (task 0695)

`docker-compose.ingestion.yml` also runs the enrichment worker (`serve`),
installed by the same role. Unlike the indexer it may run beside its Lambda,
`production-soroban-explorer-enrichment-worker`: both take messages from the
queue `production-enrichment`, SQS gives each message to one of them, and
writing the same row twice is harmless. So the role asks AWS nothing before it
starts the worker, and the two can overlap during a switch.

`enrichment_box_running` in `inventory.ini` is its switch. `false`, the
default, installs files and starts nothing. With the container running, a run
from an inventory that does not say `true` stops before it changes the box. An
inventory without the three `enrichment_box_*_arn` values skips the worker.

The commands below run on your machine, with the `AWS_REGION` and
`AWS_PROFILE` of "Indexer on the box":

```bash
F=production-soroban-explorer-enrichment-worker
mapping() { aws lambda list-event-source-mappings --function-name $F --query 'EventSourceMappings[].[UUID,State]' --output text; }
queue() { for q in production-enrichment production-enrichment-dlq; do aws sqs get-queue-attributes \
  --queue-url https://sqs.$AWS_REGION.amazonaws.com/750702271865/$q --query Attributes --output text \
  --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible; done; }
```

**Prepare** (changes nothing that runs):

1. Deploy `Explorer-production-EnrichmentBox` (`cdk deploy`, as in
   [`docs/deployment.md`](../docs/deployment.md#galexie-live-ingestion--ingestion-stack))
   and put its three outputs in `inventory.ini`
   (`enrichment_box_*_arn`, see `inventory.ini.example`).
2. `ansible-playbook -i inventory.ini site.yml --tags ingestion`, with
   `enrichment_box_running=false`. It makes the key on the box, fetches the CSR
   and prints the key's hash. Sign the CSR
   ([`ca/README.md`](ca/README.md#signing-a-csr-made-on-the-box)) and run it
   again: it installs the certificate.
3. On the box, pull the image and check both ways out of the container. Expect
   `1` (AWS gave a session; nothing of it is printed) and `clickhouse ok`:

   ```bash
   cd /srv/app && docker compose -f docker-compose.ingestion.yml pull enrichment
   docker compose -f docker-compose.ingestion.yml run --rm -T --entrypoint /bin/bash enrichment -c \
     '/etc/enrichment-box/credential-process | grep -c Expiration; timeout 5 bash -c "</dev/tcp/clickhouse/8123" && echo clickhouse ok'
   ```

4. Pin the image of a release tag (the run's summary, "Box image:
   enrichment-worker") by pull request, and install it as in step 2.
5. The alarm `production-enrichment-stall` must be deployed (a release tag with
   `-CloudWatch`), and `production-enrichment-dlq-depth` must be `OK`.
   `production-enrichment-worker-error-rate` reads the Lambda's errors and goes
   quiet with it. Then nothing else would notice a worker that stopped, and only
   the DLQ alarm one that takes every message and fails it (a missing grant, a
   crash per message): those reach the DLQ in ~9 minutes and never age to the
   stall alarm's 30. A DLQ alarm already red would hide them, so redrive or
   purge first ([`docs/runbooks/dlq.md`](../docs/runbooks/dlq.md)):

   ```bash
   aws cloudwatch describe-alarms --alarm-names production-enrichment-stall production-enrichment-dlq-depth --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
   ```

   Expect two lines, both `OK`. A missing `enrichment-stall` line means it is
   not deployed.

**Cut over:**

1. Set `enrichment_box_running=true` in `inventory.ini` and run
   `--tags ingestion`. `docker logs ingestion-enrichment-1` on the box has the
   line `enrichment-worker serve — starting`, then no `ERROR`.
2. Turn the Lambda off, and wait until `mapping` says `Disabled`:

   ```bash
   aws lambda update-event-source-mapping --uuid "$(mapping | cut -f1)" --no-enabled --query State --output text
   ```

3. Check: `queue` keeps going back to 0 waiting messages, its second line (the
   DLQ) does not grow, and `asset_enrichment` or `nft_enrichment` gets rows
   with a `version` after the switch.
4. Set `enrichmentWorkerLambdaConcurrency: 0` in
   `infra/envs/production.json` and deploy Compute soon after: that removes
   the mapping, so no later deploy can turn it on. In the same pull request set
   `enrichment_box_running=true` in `inventory.ini.example`, and tell the other
   operators to set it, with the three ARNs, in their own `inventory.ini`.

**Roll back** (in any order, since both may run):

1. Turn the Lambda on, with `--enabled` in the command above. After step 4 of
   the cutover the mapping is gone: set the concurrency back to `1` and deploy
   Compute instead. Messages wait in the queue for up to 14 days.
2. Set `enrichment_box_running=false` in `inventory.ini`, then on the box:

   ```bash
   cd /srv/app && docker logs ingestion-enrichment-1 > ~/enrichment-$(date -u +%FT%H%MZ).log 2>&1
   docker compose -f docker-compose.ingestion.yml rm -sf enrichment   # up to 45 s: it finishes its message
   ```

**While the worker runs here:** a new version, a restart after an `ALTER` on
`asset_enrichment` or `nft_enrichment`, and a pause work as the indexer's
above, with `enrichment` and `enrichment_box_running` in place of `indexer` and
`indexer_box_running`.

### Prices' processor on the box (task 0694, stellar-prices-api 0367)

`docker-compose.prices.yml` runs stellar-prices-api's ledger processor
(`serve`): it reads ledger files from the box store and writes candles to
`prices.*`. Role `ingestion` installs it, as a Compose project of its own, so
its Compose commands need `sudo` (only root reads its env files). It and the
Lambda `prices-production-ledger-processor` must **never run together**: they
would race the cursor in `prices.ingest_cursor`.

`prices_box_running` in `inventory.ini` is its switch. `false`, the default,
installs files and starts nothing. With `true` the role first checks that the
Lambda's mapping is off and that the metrics key is there. With the container
running, a run from an inventory that does not say `true` stops before it
changes the box.

**Prepare** (changes nothing that runs):

1. `ansible-playbook -i inventory.ini site.yml --tags ingestion`, with
   `prices_box_running=false`. It installs the compose file, and the store's
   keys in `/etc/prices-box/store.env`.
2. On your machine, make the metrics key and send it straight to the box. It is
   never shown, nor kept on your machine:

   ```bash
   aws iam create-access-key --user-name prices-production-ledger-processor-box \
     --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text |
     ssh deploy@<ch-prod-01-ip> 'read -r id secret && [ -n "$secret" ] &&
       printf "AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n" "$id" "$secret" |
       sudo sh -c "umask 077 && cat > /etc/prices-box/metrics.env"'
   ```

   If the `ssh` half failed, the key exists and its secret is lost: delete it
   (`aws iam list-access-keys`, then `delete-access-key`, both with the
   `--user-name` above) and run this again.

3. On the box, pull the image and check both networks. Expect `clickhouse ok`
   and `versitygw ok`:

   ```bash
   cd /srv/app && sudo docker compose -f docker-compose.prices.yml pull
   sudo docker compose -f docker-compose.prices.yml run --rm -T --entrypoint /bin/bash ledger-processor -c \
     'for a in clickhouse/8123 versitygw/7070; do timeout 5 bash -c "</dev/tcp/$a" && echo "${a%/*} ok"; done'
   ```

4. On the box, check the metrics key with one datapoint that nothing reads.
   Expect `200`; a 403 also means a wrong address in
   `/prices/production/box-ip`:

   ```bash
   sudo sh -c '. /etc/prices-box/metrics.env && printf "user = \"%s:%s\"\n" "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" |
     curl -4 -sS -K - -o /dev/null -w "%{http_code}\n" --aws-sigv4 aws:amz:eu-central-1:monitoring \
     -d "Action=PutMetricData&Version=2010-08-01&Namespace=Prices%2FIngest&MetricData.member.1.MetricName=BoxKeyCheck&MetricData.member.1.Value=1" \
     https://monitoring.eu-central-1.amazonaws.com/'
   ```

**Start**, only in
[Galexie's switch to the box store](#galexie-to-the-box-store-task-0691).
Before that every file would come from the public lake. The steps around this one (the Lambda's
queue, its alarms, the rollback's schedule) are stellar-prices-api's: its 0367,
`notes/G-service-on-the-box.md`, 1e.

1. The Lambda's mapping is `Disabled` and its last invocation has ended.
2. Set `prices_box_running=true` in `inventory.ini` and run `--tags ingestion`.
3. Check: `docker logs prices-ledger-processor-1` on the box has the line
   `prices-ledger-processor serve — starting`, then `reconcile run complete`,
   and no `ERROR`. The cursor moves:

   ```bash
   docker exec app-clickhouse-1 clickhouse-client -q "SELECT ledger, updated_at, now() FROM prices.ingest_cursor FINAL WHERE id = 'ledger-processor'"
   ```

4. Set `prices_box_running=true` in `inventory.ini.example` by pull request, and
   tell the other operators to set it in their own `inventory.ini`.

**Remove** (before the Lambda or its rollback schedule starts): set
`prices_box_running=false` in `inventory.ini`, then on the box:

```bash
cd /srv/app && docker logs prices-ledger-processor-1 > ~/prices-processor-$(date -u +%FT%H%MZ).log 2>&1
sudo docker compose -f docker-compose.prices.yml rm -sf   # up to 75 s: it finishes its run
```

**While it runs here:** a new version is a new digest in
`docker-compose.prices.yml` (stellar-prices-api's release prints it, job "Box
image") and `--tags ingestion`; a release there does not reach the box by
itself. After a new metrics key
([its `infra/README.md`](https://github.com/rumblefishdev/stellar-prices-api/blob/develop/infra/README.md#the-boxs-metrics-user)),
sent as in step 2, `--tags ingestion` recreates the container with it.

### Logs

| What                 | Where                                               |
| -------------------- | --------------------------------------------------- |
| Caddy access         | `docker logs caddy` (JSON, structured)              |
| CH server            | `docker logs clickhouse` + `/srv/clickhouse-logs/`  |
| Sidecar init         | `docker logs db-clickhouse-init`                    |
| Indexer (if here)    | `docker logs ingestion-indexer-1` (JSON)            |
| Enrichment (if here) | `docker logs ingestion-enrichment-1` (JSON)         |
| Prices (if here)     | `docker logs prices-ledger-processor-1` (JSON)      |
| Backup cron          | `/var/log/ch-backup.log` (rotated weekly, 26 weeks) |
| fail2ban / ufw       | `journalctl -u fail2ban -u ufw`                     |
| versitygw cleanup    | `/var/log/versitygw-cleanup.log` (a line a run)     |

## Future work (out of scope for the current task)

- GitHub Actions workflow `.github/workflows/deploy-hetzner.yml`
  that wraps the same playbook with secrets sourced from GH
  Secrets. The playbook is environment-agnostic, so the workflow
  is a thin shell.
- CODEOWNERS rule on the workflow file so a hostile commit cannot
  silently exfiltrate the GH Secrets.
- AWS CDK changes in `infra/src/` to remove the NAT Gateway, move
  Lambdas out of the VPC, and move Galexie to a public subnet —
  tracked separately as part of the AWS-side cutover.
- A Prometheus scrape of ClickHouse + a dashboard (ADR 0062). The
  CH metrics endpoint listens on `:9363` inside the container and
  is not published on the host; the scraper joins a metrics network
  shared only with `clickhouse`, not the Compose network.
- Borg restore drill (separate operational task).
