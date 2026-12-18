# Internal CA and client certificates — sign, map, renew, revoke

`soroban-internal-ca-2026` signs every client certificate that reaches
ClickHouse on ch-prod-01 through Caddy's mTLS, and five that never do: four
IAM Roles Anywhere identities (Galexie and the indexer on the box, x402's
CloudWatch agent and x402's monitoring VM) and x402's metrics agent, which
writes to the monitoring VM. This runbook is for whoever holds the CA key for
a session ("the CA holder"): signing, mapping a CN to a ClickHouse user,
renewal, revocation, CA rotation and troubleshooting. x402's own side (its CSR
on the server, committing the cert, the admin step) is in the
[x402 runbook, "The CloudWatch agent"](https://github.com/rumblefishdev/stellar-x402/blob/develop/docs/runbook.md#the-cloudwatch-agent)
and "The metrics agent"; the monitoring VM's in soroban-infrastructure's
`monitoring/README.md`.

Sections:
[Before you start](#before-you-start) ·
[Where things live](#where-things-live) ·
[Signing session](#open-and-close-a-ca-signing-session) ·
[Change the CN map](#change-the-cn-map) ·
[Apply the map](#apply-the-map-to-the-box) ·
[Sign a CSR](#sign-a-csr) ·
[Developer read-only](#developer-read-only-dev_read) ·
[Developer admin](#developer-admin-dev_shared-and-ssh) ·
[New AWS service](#new-explorer-aws-service-cert) ·
[Renewals](#renewals) ·
[Revoke a CN](#revoke-a-developer-or-a-service) ·
[Roles Anywhere](#revoke-or-contain-a-roles-anywhere-identity) ·
[Lost key](#lost-or-leaked-client-key) ·
[CA compromise](#compromised-ca-key) ·
[CA rotation](#planned-ca-rotation) ·
[What was issued?](#what-was-issued) ·
[Expiry](#expiry-checks) ·
[Troubleshooting](#troubleshooting) ·
[Other certificates](#other-certificates-and-keys-on-the-server) ·
[Known issues](#known-issues-in-the-tooling-as-of-2026-11-06)

## Before you start

- **Placeholders** are in `<ANGLE_BRACKETS>`. Commands that work in the CA
  directory start with `cd <SBE_CHECKOUT>/infra-hetzner/ca`; the shell
  variables they set (`CA_DIR`, `CA_KEY_PATH`, `ENV_VERSION`, `d`, `CRT`,
  `KEY`) carry on in that terminal.
- **AWS:** an SSO session on account `750702271865`, and `jq`. Pass
  `--region eu-central-1` on every call: an admin session defaults to
  us-east-1, where Secrets Manager answers `ResourceNotFound`.
  `aws configure get cli_history` must not print `enabled`: the CLI's history
  database would keep the CA key in plain text.
- **OpenSSL 3.** `openssl version` must not say LibreSSL. On macOS Homebrew's
  `openssl@3` is keg-only, so put it first:
  `export PATH="$(brew --prefix openssl@3)/bin:$PATH"`.
- **`shred`.** On macOS it comes from GNU coreutils (`brew install coreutils`,
  installed as `shred`). Where GNU coreutils come first on `PATH`, `stat -c`
  works and `rm -P` does not exist.
- **Deleting files.** Private keys: `shred -u`, never the Trash, which keeps
  them. Everything else: `trash` (macOS) or `gio trash` (Linux), never `rm`.
  Never move key material into a `.trash` directory under the repo (see
  [Known issues](#known-issues-in-the-tooling-as-of-2026-11-06)).
- **The CA key is never on screen and never in the clipboard:** no `cat`, no
  paste. On 2026-11-05 pasting it through the clipboard failed repeatedly;
  fetch it straight into its file.
- **For anything on the box:** the inventory and collections from
  [`infra-hetzner/README.md`, "3. Prepare the Ansible inventory"](../../infra-hetzner/README.md#3-prepare-the-ansible-inventory),
  the tools and the operator env in its "Prerequisites", and SSH as `deploy`.
  On macOS, rsync 3.x first on `PATH` (`brew install rsync`): `rsync --version`
  must not say openrsync, which rejects the playbook's `--chmod`.

## Where things live

| What                         | Where                                                                                                                                                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CA certificate               | `infra-hetzner/ca/ca.crt`, committed                                                                                                                                                                                                             | Public. `O=Soroban, CN=soroban-internal-ca-2026`, ECDSA P-256, valid 2026-05-18 to 2036-05-15 13:55:07 UTC, SHA-256 fingerprint `7F:FF:5A:BF:18:0F:F8:9D:A6:A2:CF:EB:EC:11:B9:7E:B0:1A:0A:B3:72:E1:3D:76:97:F8:5D:95:16:5B:F6:67`. Copies: x402's `infra/trust/soroban-internal-ca-2026.crt`, soroban-infrastructure's `monitoring/ansible/roles/monitoring/files/clients-ca.pem` (the monitoring VM's Caddy), and the four trust anchors below. |
| CA private key               | AWS Secrets Manager `soroban/production/ca/key`, eu-central-1, account `750702271865`                                                                                                                                                            | Whoever can read it can mint a cert for any mapped CN, `dev_shared` included, and for every Roles Anywhere CN. CDK grants nothing on it, so access rests on the shared account's SSO permission sets. Audit it now and then: who may read it (`get-resource-policy`, those permission sets) and who did (step 3 of [Compromised CA key](#compromised-ca-key)).                                                                                   |
| Operator env                 | Secrets Manager `soroban/production/operator/env`; no saved copy                                                                                                                                                                                 | The whole Ansible env as `export` lines: `CLICKHOUSE_CN_USER_MAP`, `OPERATOR_SSH_PUBKEYS`, `CLICKHOUSE_PASSWORD`, `BORG_PASSPHRASE` and the rest. Source it fresh for every run ([`infra-hetzner/README.md`, "Prerequisites"](../../infra-hetzner/README.md#prerequisites)). A saved copy goes stale, and a run from it reverts every change made since.                                                                                         |
| Roles Anywhere trust anchors | `production-galexie-box`, `production-indexer-box` (CDK stacks `Explorer-production-GalexieBox`, `Explorer-production-IndexerBox`); x402's `x402-production-logging` and `x402-production-monitoring-vm` (its stack `X402-production-Heartbeat`) | Each holds a copy of `ca.crt`; the explorer's two take it from the file at synth. Each role accepts one CN (the table below).                                                                                                                                                                                                                                                                                                                    |
| Box identities               | On ch-prod-01: `/etc/galexie-box/`, `/etc/indexer-box/` (root, 0700), key, CSR and cert                                                                                                                                                          | Made by the Ansible roles `galexie` and `ingestion`; the key never leaves the box. The signed cert is also in the signing laptop's `out/<CN>/`, which the role reads to install it.                                                                                                                                                                                                                                                              |
| Deploy SSH key               | Secrets Manager `soroban/production/ops/deploy-ssh-key`                                                                                                                                                                                          | Logs in as `deploy@ch-prod-01`, which has passwordless sudo.                                                                                                                                                                                                                                                                                                                                                                                     |
| Service bundles              | Secrets Manager `soroban/production/mtls/<CN>`, `soroban/testnet/mtls/<CN>`; the prices tenant's `prices/production/clickhouse-mtls-<CN>`                                                                                                        | JSON `{"cert","key","ca"}`. CDK only reads them; the CA holder creates them.                                                                                                                                                                                                                                                                                                                                                                     |
| Caddy's trusted CA           | On the box `/srv/app/infra-hetzner/ca/ca.crt`, bind-mounted into `app-caddy-1` as `/etc/caddy/clients-ca.pem`                                                                                                                                    | Arrives only through `--tags app`'s rsync of your checkout. A single-file mount pins the inode.                                                                                                                                                                                                                                                                                                                                                  |
| Issued certs                 | `infra-hetzner/ca/out/<CN>/` on the laptop that signed                                                                                                                                                                                           | Git-ignored and kept off the box. There is no central ledger: each operator's `out/` is the only issuance record.                                                                                                                                                                                                                                                                                                                                |

The CN map travels like this:

1. `CLICKHOUSE_CN_USER_MAP` in `soroban/production/operator/env`: comma-separated
   `<CN>:<CH_USER>` pairs.
2. The operator's shell, which sources the secret before `ansible-playbook`.
3. `clickhouse_cn_user_pairs` in `infra-hetzner/ansible/group_vars/all.yml`.
   The preflight checks every pair against `^[a-zA-Z0-9._-]+:[a-z][a-z0-9_]*$`.
4. The template `roles/app/templates/cn_user_map.snippet.j2`, rendered to
   `/srv/caddy/cn_user_map.snippet` on the box. A change notifies "Reload
   caddy", which restarts the Caddy container.
5. `app-caddy-1` sees it as `/etc/caddy/snippets/cn_user_map.snippet` (a
   directory mount) and matches the full subject DN, `"CN=<CN>"`. Anything
   else maps to `__unmapped__` and gets 403.

The map is the only gate after TLS: Caddy accepts any unexpired cert this CA
signed. CN conventions:

| Consumer             | CN                                                                                                                                                                   | ClickHouse user                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Developer laptop     | `<name>-laptop`                                                                                                                                                      | `dev_read` (default) or `dev_shared` (by decision)                                                |
| Explorer AWS service | `<service>-<envName>`, e.g. `lambda-api-production`, `lambda-api-testnet`                                                                                            | See [`clickhouse-rbac.md`](../architecture/security/clickhouse-rbac.md#caddy-cn--ch-user-mapping) |
| prices-api           | `prices-<role>-<env>`, e.g. `prices-ingestion-production`; the live map is authoritative                                                                             | `prices_writer`, `prices_reader`, `prices_admin`                                                  |
| Box AWS identity     | `galexie-box-production`, `indexer-box-production` (IAM Roles Anywhere)                                                                                              | None. They are never mapped.                                                                      |
| x402                 | `x402-cloudwatch-agent-production`, `x402-monitoring-vm-production` (IAM Roles Anywhere); `x402-metrics-agent-production` (the monitoring VM's `metrics_writer_cns`) | None. They are never mapped.                                                                      |

## Open and close a CA signing session

Every signing needs one. The key lives in RAM only and is shredded at the end.
Keep the terminal open for the whole session: later blocks use `CA_DIR` and
`CA_KEY_PATH`. If `/dev/shm/soroban-ca` or `/Volumes/soroban-ca` already
exists, an earlier session was never closed: close it first (below), or a new
macOS disk mounts under another name.

**Linux** (`/dev/shm` is RAM):

```bash
export AWS_PROFILE=<AWS_PROFILE>
export CA_DIR=/dev/shm/soroban-ca CA_KEY_PATH=/dev/shm/soroban-ca/ca.key
install -d -m 0700 "$CA_DIR"
acct=$(aws sts get-caller-identity --query Account --output text)
if [ "$acct" = 750702271865 ]; then
  (umask 077; aws secretsmanager get-secret-value --region eu-central-1 \
    --secret-id soroban/production/ca/key --query SecretString --output text > "$CA_KEY_PATH")
else
  echo "Wrong AWS account '$acct': nothing fetched" >&2
fi
ls -l "$CA_KEY_PATH"
```

**macOS** (no `/dev/shm`; a 2 MiB RAM disk instead):

```bash
export AWS_PROFILE=<AWS_PROFILE>
diskutil erasevolume HFS+ soroban-ca $(hdiutil attach -nomount ram://4096)
chmod 700 /Volumes/soroban-ca
mdutil -i off /Volumes/soroban-ca
export CA_DIR=/Volumes/soroban-ca CA_KEY_PATH=/Volumes/soroban-ca/ca.key
acct=$(aws sts get-caller-identity --query Account --output text)
if [ "$acct" = 750702271865 ]; then
  (umask 077; aws secretsmanager get-secret-value --region eu-central-1 \
    --secret-id soroban/production/ca/key --query SecretString --output text > "$CA_KEY_PATH")
else
  echo "Wrong AWS account '$acct': nothing fetched" >&2
fi
ls -l "$CA_KEY_PATH"
```

`mdutil -i off` keeps Spotlight from indexing the RAM disk. The disk mounts
with `noowners`: every local account counts as its owner, so the mode bits keep
no one out. Sign only on a Mac no other account is using. `ls -l` must show
`-rw-------`; `issue-client-cert.sh` refuses any mode other than 600 or 400.

**Check the key is the CA's**, on either system. It compares hashes of the two
public keys and prints nothing secret:

```bash
cd <SBE_CHECKOUT>/infra-hetzner/ca
openssl version
k=$(openssl pkey -in "$CA_KEY_PATH" -pubout -outform DER | openssl dgst -sha256 -r)
c=$(openssl x509 -in ca.crt -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r)
[ "$k" = "$c" ] && echo "CA key matches ca.crt" || echo "MISMATCH: close the session and stop" >&2
```

**Close the session** as soon as the signing is done. Linux:

```bash
shred -u /dev/shm/soroban-ca/*; rmdir /dev/shm/soroban-ca
unset CA_DIR CA_KEY_PATH
```

macOS:

```bash
shred -u /Volumes/soroban-ca/*
hdiutil detach /Volumes/soroban-ca
unset CA_DIR CA_KEY_PATH
```

The paths are literal so the blocks also work from a new terminal. The `*`
also takes `client.ext` and any service key you made in the session; all of it
should go.

## Change the CN map

Every grant, revocation or user change is an edit of `CLICKHOUSE_CN_USER_MAP`,
and Secrets Manager is the source of truth. A stale laptop copy re-renders the
map without the pairs added since, which silently revokes them. So the edit
happens in a temporary file that is shredded once the secret holds it.

1. **Fetch it fresh**, byte for byte, note its version, and list the pairs:

   ```bash
   export AWS_PROFILE=<AWS_PROFILE>
   ENV_FILE=$(mktemp)
   ENV_VERSION=$(aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id soroban/production/operator/env --query VersionId --output text)
   aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id soroban/production/operator/env --version-id "$ENV_VERSION" \
     --query SecretString --output json | jq -j . > "$ENV_FILE"
   ( . "$ENV_FILE"; printf '%s\n' "$CLICKHOUSE_CN_USER_MAP" | tr ',' '\n' | sed 's/^ *//' )
   ```

   `mktemp` makes the file with mode 600.

2. **Edit** the value: one `<CN>:<CH_USER>` pair per line, a comma and a
   backslash at the end of every line but the last, inside the quotes. Add new
   pairs **last**: the box-side edit below then gives the same file Ansible
   renders. The CN must equal the cert's CN exactly, and the user must exist in
   `crates/db-clickhouse/users.d/services.xml`.

   ```bash
   vi "$ENV_FILE"   # or your editor
   ```

3. **Write it back only if no one wrote since step 1, then compare.** Nothing
   is printed but the verdict:

   ```bash
   now=$(aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id soroban/production/operator/env --query VersionId --output text)
   if [ "$now" = "$ENV_VERSION" ]; then
     aws secretsmanager put-secret-value --region eu-central-1 \
       --secret-id soroban/production/operator/env --secret-string "file://$ENV_FILE"
     aws secretsmanager get-secret-value --region eu-central-1 \
       --secret-id soroban/production/operator/env --query SecretString --output json | jq -j . \
       | cmp -s - "$ENV_FILE" && echo "Secrets Manager matches the local file" \
       || echo "MISMATCH: someone wrote in between, start again from step 1" >&2
   else
     echo "Someone wrote since step 1: nothing written, start again from step 1" >&2
   fi
   ```

   Without the version check, your write would undo any grant or revocation
   made since step 1. Then `shred -u "$ENV_FILE"`, whatever the verdict;
   step 1 makes a new one.

4. **Apply** it, below. Until then the box still has the old map.

## Apply the map to the box

Two ways. Both need the Secrets Manager write-back (step 3 above) done first.

**A. Ansible (the standard way).** It restarts the Caddy container, which drops
proxied requests in flight (indexer writes retry). Deploy the commit the box
already runs, so the map is the only change. `DEPLOYED_INFO` records only
playbook runs, and `users.d` files are sometimes overwritten in place from
`develop`; the sync deletes and reverts anything the commit lacks, and
ClickHouse reloads `users.d` at once. So compare the ClickHouse files first:

```bash
ssh deploy@<SERVER_IP> cat /srv/app/DEPLOYED_INFO
cd <SBE_CHECKOUT>
git fetch origin
git switch --detach <DEPLOYED_SHA>
git status --porcelain
f='find crates/db-clickhouse/config.d crates/db-clickhouse/users.d crates/db-clickhouse/schema -type f | LC_ALL=C sort | xargs sha256sum'
diff <(ssh deploy@<SERVER_IP> "cd /srv/app && $f") <(eval "$f") && echo "ClickHouse files match the box"
source <(aws secretsmanager get-secret-value --region eu-central-1 \
  --secret-id soroban/production/operator/env --query SecretString --output text)
cd infra-hetzner/ansible
ansible-playbook -i inventory.ini site.yml --tags app --check --diff
```

`git status --porcelain` must print nothing, and the `diff` line only
`ClickHouse files match the box`. If not, use B, or deploy from a commit that
holds the box's files. Read the dry run:

- `/srv/caddy/cn_user_map.snippet` shows your pair in its diff.
- `DEPLOYED_INFO` always changes. In the rsync lists, a line starting `>f..`
  changes only time, mode or owner. Any content change (`>fc`, `>f.s`,
  `>f+++`, `*deleting`), above all under `users.d` or `config.d`, means your
  checkout is not what the box runs: stop.
- "Reload caddy" and its listener "Wait for services healthy" are the only
  handlers. Under `--check` the wait retries 24 times per container (up to
  4 minutes) and ends `failed=1` with
  `Command would have run if not in check mode`. That is expected; judge the
  run by the tasks before it.
- If "Render /srv/app/.env from operator environment" reports `changed`, stop:
  the run would recreate the whole stack, ClickHouse included, and that needs a
  window agreed with the prices tenant.

Then apply:

```bash
ansible-playbook -i inventory.ini site.yml --tags app
```

Do not use `--tags caddy_reload`: it fails before it renders the map (see
[Known issues](#known-issues-in-the-tooling-as-of-2026-11-06)).

**B. Box-side edit with a graceful reload** (the 2026-09-21 way). Caddy reloads
in place and keeps its connections. It must leave the file byte-equal to what
the env renders, so only after step 3, and only for a pair you added last or
removed. On the box (`ssh deploy@<SERVER_IP>`), for a grant:

```bash
sudo cp -p /srv/caddy/cn_user_map.snippet "/root/cn_user_map.snippet.$(date +%F-%H%M)"
sudo sed -i 's/^    default "__unmapped__"$/    "CN=<CN>"    <CH_USER>\n&/' /srv/caddy/cn_user_map.snippet
sudo docker exec app-caddy-1 caddy validate --config /etc/caddy/Caddyfile
sudo docker exec app-caddy-1 caddy reload --config /etc/caddy/Caddyfile
```

For a revocation, the `sed` line is
`sudo sed -i '/^    "CN=<CN>"    /d' /srv/caddy/cn_user_map.snippet`.

**Check the result** from your laptop: the file, then the config Caddy is
running. Each prints 1 after a grant and 0 after a revocation:

```bash
ssh deploy@<SERVER_IP> 'grep -cF "\"CN=<CN>\"" /srv/caddy/cn_user_map.snippet'
ssh deploy@<SERVER_IP> "sudo docker exec app-caddy-1 wget -qO- http://127.0.0.1:2019/config/ | grep -cF '\"CN=<CN>\"'"
```

## Sign a CSR

**When.** Someone keeps their own key and sends a CSR: the box's identities
(`galexie-box-production`, `indexer-box-production`), x402's agents and
monitoring VM (first done on 2026-11-05), a developer, or yourself on macOS,
where `issue-client-cert.sh` cannot run. `issue-client-cert.sh` cannot sign a
CSR, because it always makes a new key.

**The box's identities.** The Ansible role (`--tags galexie` or
`--tags ingestion`) makes the key in `/etc/<galexie|indexer>-box/`, fetches
the CSR into `out/<CN>/<CN>.<DATE>.csr`, prints the key's hash from the box and
stops: that printed hash is the origin check. It fetches the CSR only while no
certificate exists, neither in your `out/<CN>/` nor on the box. For a renewal,
or from another laptop, take it from the box yourself; the second command
prints the hash to compare:

```bash
cd <SBE_CHECKOUT>/infra-hetzner/ca
d=$(date -u +%F); b=/etc/<galexie|indexer>-box/<CN>
install -d -m 0700 out/<CN>
ssh deploy@<SERVER_IP> "sudo cat $b.csr" > "out/<CN>/<CN>.$d.csr"
ssh deploy@<SERVER_IP> "sudo openssl pkey -in $b.key -pubout -outform DER | openssl dgst -sha256 -r"
```

Then go on from the inspection in step 1 (skip its `cp`), and after step 3
run the role's tag again: it installs the certificate.

**Steps.**

1. **Save the CSR** in `out/<CN>/`, dated. A CSR is public, so any channel will
   do, but its origin must be checked (below). Then inspect it:

   ```bash
   cd <SBE_CHECKOUT>/infra-hetzner/ca
   d=$(date -u +%F)
   install -d -m 0700 out/<CN>
   cp <RECEIVED_CSR_FILE> "out/<CN>/<CN>.$d.csr"
   openssl req -in "out/<CN>/<CN>.$d.csr" -noout -verify
   openssl req -in "out/<CN>/<CN>.$d.csr" -noout -subject -nameopt RFC2253
   openssl req -in "out/<CN>/<CN>.$d.csr" -noout -text
   openssl req -in "out/<CN>/<CN>.$d.csr" -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r
   ```

   | Check                | Must be                                                                                                                                                                                                                                                                                  |
   | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Origin               | The requester posts the same hash (the last line) from their own account in the task or PR that asks for the cert; x402 computes it on the server, and for the box's identities the playbook or your `ssh` prints it. Whoever can swap the file in transit would otherwise get the cert. |
   | Self-signature       | `Certificate request self-signature verify OK`                                                                                                                                                                                                                                           |
   | Subject              | Exactly `subject=CN=<CN>`. With `O=` or `C=` the Caddy map can never match it.                                                                                                                                                                                                           |
   | CN characters        | Matches `^[a-zA-Z0-9._-]+$`, the rule of the script and the playbook's preflight. The box-side edit (B) skips that preflight.                                                                                                                                                            |
   | Key                  | `id-ecPublicKey`, `NIST CURVE: P-256`, like every cert from this CA. Ask before signing anything else.                                                                                                                                                                                   |
   | Requested Extensions | Read them, but they do not count (next step). A request for `CA:TRUE` or `serverAuth` means the sender expects something this CA does not issue: ask why.                                                                                                                                |
   | CN                   | New in this CA's namespace, unless this is a renewal of the same holder. Decide now whether it goes in the CN map. The box's and x402's CNs never do.                                                                                                                                    |

2. **Open a signing session** (above), then sign with the extensions
   `issue-client-cert.sh` uses and its random-serial recipe:

   ```bash
   printf '%s\n' 'basicConstraints = critical,CA:FALSE' 'keyUsage = critical,digitalSignature,keyEncipherment' \
     'extendedKeyUsage = clientAuth' 'subjectKeyIdentifier = hash' 'authorityKeyIdentifier = keyid,issuer' > "$CA_DIR/client.ext"
   h=$(openssl rand -hex 16); s=0x$(printf '%02x' $(( 0x${h:0:2} & 0x7F )))${h:2}
   openssl x509 -req -in "out/<CN>/<CN>.$d.csr" -CA ca.crt -CAkey "$CA_KEY_PATH" \
     -set_serial "$s" -days 365 -extfile "$CA_DIR/client.ext" -out "out/<CN>/<CN>.$d.crt"
   ```

   `openssl x509 -req` ignores the CSR's requested extensions; only the
   extfile's apply. So x402's CSR asked for `digitalSignature` and got
   `Digital Signature, Key Encipherment`, which is harmless for Roles Anywhere.

3. **Verify**, then close the session:

   ```bash
   CRT="out/<CN>/<CN>.$d.crt"
   openssl verify -CAfile ca.crt "$CRT"
   [ "$(openssl req -in "out/<CN>/<CN>.$d.csr" -noout -pubkey)" = "$(openssl x509 -in "$CRT" -noout -pubkey)" ] && echo "cert carries the CSR's key" || echo "MISMATCH: do not deliver" >&2
   openssl x509 -in "$CRT" -noout -subject -serial -enddate -fingerprint -sha256 -nameopt RFC2253 -ext basicConstraints,keyUsage,extendedKeyUsage
   ```

   The last command must show `CA:FALSE` (critical), `Digital Signature, Key Encipherment`
   and only `TLS Web Client Authentication`. Anything else: do not deliver;
   close the session and find out why.

   For x402, also run their check on it (from an x402 checkout):
   `sh <X402_CHECKOUT>/deploy/scripts/check-agent-certificate.sh "$CRT" x402-cloudwatch-agent-production $((300*86400))`.

4. **Deliver only the `.crt`.** It is public. Keep the CSR and the cert in
   `out/<CN>/`: they are the issuance record. Put the serial and the end date in
   the request (task, PR or message) too, so others can find them.

**Do not** run `issue-client-cert.sh` for a CN whose key lives elsewhere: it
would mint a second valid key for that CN. Never add `--force` to a CSR
signing; there is nothing to force.

## Developer read-only (dev_read)

**When.** A teammate needs to query production ClickHouse. This is the default
for teammates. `dev_read` reads `default`, `prices`, `testnet` and `system`; a
query is capped at 30 s and 4 GB of memory, and all `dev_read` holders share one hourly
quota (200B rows and 4 TiB read).

**Steps.**

1. **Agree the CN**, `<name>-laptop`. It must not be in the live map, and it
   must not be a CN revoked before (an old cert for it would come back).
2. **The developer makes the key and the CSR** on their laptop, sends you
   `<CN>.csr`, and posts the hash the last line prints in the task that asks for
   the grant. The key never leaves their machine. `ec_param_enc:named_curve`
   keeps macOS's LibreSSL from writing explicit curve parameters, which
   `openssl verify` and Caddy reject:

   ```bash
   mkdir -p ~/.certs && chmod 700 ~/.certs
   (umask 077; openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out ~/.certs/<CN>.key)
   openssl req -new -key ~/.certs/<CN>.key -subj /CN=<CN> -out <CN>.csr
   openssl req -in <CN>.csr -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r
   ```

3. **Sign it** as in [Sign a CSR](#sign-a-csr) and send back `<CN>.<DATE>.crt`.
   The developer saves it as `~/.certs/<CN>.crt`.

   The alternative, Linux only: `./issue-client-cert.sh <CN>` in a signing
   session. It writes the developer's key to your `out/<CN>/`. Hand the key over
   an end-to-end encrypted channel (not Slack, not email), then
   `shred -u out/<CN>/<CN>.key`.

4. **Map it:** add `<CN>:dev_read` ([Change the CN map](#change-the-cn-map)) and
   [apply](#apply-the-map-to-the-box).

**Verify.** The developer runs:

```bash
curl -sS --cert ~/.certs/<CN>.crt --key ~/.certs/<CN>.key https://ch.sorobanscan.com/ \
  --data-binary 'SELECT currentUser()'
curl -sS --cert ~/.certs/<CN>.crt --key ~/.certs/<CN>.key https://ch.sorobanscan.com/ \
  --data-binary 'INSERT INTO default.ledgers SELECT * FROM default.ledgers WHERE 0'
```

The first prints `dev_read`. The second must fail with an access error
(`Code: 497`, no INSERT grant, or `Code: 164`, readonly); a success is a bug.

**Do not** map a teammate to `dev_shared` by default, or to `api_reader`
(the API's identity and budget). Do not add their SSH key. Clients use no
`--cacert`, no `--user` and no `--password`: identity comes from the cert, and
the server cert is a public Let's Encrypt one. Do not paste an example map from
an old note: it would drop the pairs added since.

## Developer admin (dev_shared) and SSH

**When.** Only by an explicit team decision, recorded in the task that asks for
it. `dev_shared` is profile `admin` with no grants and no quota: it holds
`ALL ON *.*` over `default`, `testnet` and the co-tenant's `prices`. Operator
write work, such as backfill-runner runs, is what it is for.

**Steps.**

1. The cert: as for `dev_read`, with the pair `<CN>:dev_shared`. Changing an
   existing CN's user is only a map edit; no new cert.
2. SSH is a separate grant, only for people who operate the box. `deploy` has
   passwordless sudo, so this is root on a box shared with x402, and root can
   decrypt every x402 `systemd-creds` credential. Tell x402 before you add one.
   Add the public key to `OPERATOR_SSH_PUBKEYS` with the
   [Change the CN map](#change-the-cn-map) flow (same secret, same steps 1-3),
   then:

   ```bash
   cd <SBE_CHECKOUT>/infra-hetzner/ansible
   source <(aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id soroban/production/operator/env --query SecretString --output text)
   ansible-playbook -i inventory.ini site.yml --tags users --check --diff
   ansible-playbook -i inventory.ini site.yml --tags users
   ```

**Verify.** `SELECT currentUser()` prints `dev_shared`;
`ssh deploy@<SERVER_IP> true` succeeds from their machine.

**Do not** bundle SSH with a ClickHouse grant. Do not run
`--tags users,caddy_reload`: the SSH change applies and the run then fails
before the map.

## New explorer AWS service cert

**When.** A new Lambda or ECS consumer, or a new environment, needs ClickHouse.

**Steps.**

1. **ClickHouse user first**, if none fits: follow
   [`clickhouse-rbac.md`, "Adding a new service / dev cert"](../architecture/security/clickhouse-rbac.md#adding-a-new-service--dev-cert),
   step 1. Give it a `<grants>` block (without one it gets `ALL ON *.*`). A map
   pair that points at a missing user gets `Code: 516`.
2. **The CN is `<service>-<envName>`**, because CDK builds the secret name from
   it: `<mtlsSecretNamePrefix>/<service>-<envName>`, e.g.
   `soroban/production/mtls/lambda-api-production`.
3. **Issue** in a signing session. Linux:

   ```bash
   cd <SBE_CHECKOUT>/infra-hetzner/ca
   ./issue-client-cert.sh <CN>
   CRT=out/<CN>/<CN>.crt KEY=out/<CN>/<CN>.key
   ```

   macOS (or to keep the key in RAM on Linux too): make the key and a CSR in
   the session directory, then run [Sign a CSR](#sign-a-csr) steps 2 and 3. It
   is your own CSR, so skip the inspection.

   ```bash
   cd <SBE_CHECKOUT>/infra-hetzner/ca
   d=$(date -u +%F)
   install -d -m 0700 out/<CN>
   (umask 077; openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out "$CA_DIR/<CN>.key")
   openssl req -new -key "$CA_DIR/<CN>.key" -subj /CN=<CN> -out "out/<CN>/<CN>.$d.csr"
   KEY="$CA_DIR/<CN>.key"
   ```

4. **Upload.** The first upload is `create-secret`; CDK only reads the secret.
   The bundle goes through a pipe, never a file:

   ```bash
   bundle() { python3 -c 'import json,sys; c,k,a=sys.argv[1:]; print(json.dumps({"cert":open(c).read(),"key":open(k).read(),"ca":open(a).read()}))' "$CRT" "$KEY" ca.crt; }
   bundle | aws secretsmanager create-secret --region eu-central-1 \
     --name soroban/<ENV>/mtls/<CN> --secret-string file:///dev/stdin
   aws secretsmanager tag-resource --region eu-central-1 --secret-id soroban/<ENV>/mtls/<CN> \
     --tags Key=Project,Value=soroban-block-explorer Key=Environment,Value=<ENV> Key=ManagedBy,Value=manual
   ```

5. **Destroy your copy of the key.** Linux: `shred -u "$KEY"`. macOS: it goes
   when you close the session. Keep the `.crt` in `out/<CN>/` as the record.
6. **Map** `<CN>:<CH_USER>` and [apply](#apply-the-map-to-the-box): with B, or
   with A from a commit that holds the user step 1 put on the box. A from
   `<DEPLOYED_SHA>` would delete that user again.
7. **Deploy the CDK stack** that sets `MTLS_SECRET_NAME` and the
   `GetSecretValue` grant ([`docs/deployment.md`](../deployment.md)). Each
   Lambda reads its bundle once, at init.

**Verify** the stored cert without printing the key, then the consumer's logs:

```bash
aws secretsmanager get-secret-value --region eu-central-1 --secret-id soroban/<ENV>/mtls/<CN> \
  --query SecretString --output text \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["cert"], end="")' \
  | openssl x509 -noout -subject -serial -enddate
aws logs tail /aws/lambda/<ENV>-soroban-explorer-<api|indexer|enrichment-worker> --region eu-central-1 --since 15m \
  | grep -iE 'mTLS ClickHouse client ready|enrichment-worker ready|mtls_init|failed to build mTLS|unauthorized client|unknown ?ca'
```

At init the indexer logs `mTLS ClickHouse client ready` (failure:
`cause=mtls_init`) and the enrichment worker `enrichment-worker ready`; a
failing API or worker logs `failed to build mTLS ClickHouse client`. The API's
`api cold start` comes before the client is built and proves nothing. Init
sends no request, so it proves only that the bundle parsed: a CN missing from
the map or a cert Caddy rejects shows up at the first real query, as
`unauthorized client` (403) or `unknown ca`. Run the tail again once the
function has served traffic: neither may appear.

**Do not** pass `--kms-key-id`: the Lambda's grant has no `kms:Decrypt`. Do not
use `put-secret-value` for the first upload (there is no secret yet). Do not
leave the key in `out/`.

## Renewals

Client certs last 365 days. A renewal keeps the CN, so the map does not change,
and the old cert stays valid until its own end date. If the old key may have
leaked, this is not a renewal: see [Lost or leaked client key](#lost-or-leaked-client-key).

| Holder                  | Steps                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Developer               | Preferred: they send a new CSR (new key) and you [sign it](#sign-a-csr). Or on Linux `./issue-client-cert.sh <CN> --force`, with `--force` as the **second** argument, then hand over and shred as for a new developer. The `out/<CN>` guard exists only on the laptop that first issued, so the script elsewhere re-issues without `--force`. They check with `openssl x509 -in ~/.certs/<CN>.crt -noout -subject -enddate`.    |
| Explorer service        | Issue for the same CN as in [New explorer AWS service cert](#new-explorer-aws-service-cert) step 3 (Linux: `./issue-client-cert.sh <CN> --force`). Upload with `put-secret-value` (below) into `soroban/<ENV>/mtls/<CN>`; the old value stays as `AWSPREVIOUS`. Shred your key copy, recycle the consumer (below) and verify as for a new service.                                                                               |
| prices-api              | The explorer side issues; prices recycles their Lambdas. Same issuance and upload, into `prices/production/clickhouse-mtls-<CN>`. Their alarm `prices-production-mtls-notafter` (under 30 days) is the trigger. Agree the time with them. Not for `prices-admin-production` (next row).                                                                                                                                          |
| prices campaign machine | `prices-admin-production` (`prices_admin`) lives on an operator's campaign machine, never in Secrets Manager; nothing alarms on it. Preferred: a CSR from that machine, [signed](#sign-a-csr). Or Linux `./issue-client-cert.sh prices-admin-production --force`, the bundle to the machine over an end-to-end encrypted channel, then `shred -u` your key copy. From the machine, `SELECT currentUser()` prints `prices_admin`. |
| Box identities          | Take the CSR from the box and [sign it](#sign-a-csr) for the same CN, then run `--tags galexie` or `--tags ingestion` to install it. A session lasts 12 h, so the service loses AWS within 12 h of the end date. `--tags ingestion` warns from 30 days before; nothing warns for Galexie. Run `--tags galexie` from the laptop that signed (see [Known issues](#known-issues-in-the-tooling-as-of-2026-11-06)).                  |
| x402                    | x402 makes a new key and CSR on its host (their runbook) and sends the CSR. [Sign it](#sign-a-csr) for the same CN; never `issue-client-cert.sh`, never `--force`. End dates are in [Expiry checks](#expiry-checks); x402's 30-day alarm was defined but not deployed (as of 2026-11-06), so keep calendar reminders a month ahead.                                                                                              |

**Upload a renewed bundle**, with `CRT`, `KEY` and the `bundle` function set as
in [New explorer AWS service cert](#new-explorer-aws-service-cert) steps 3 and 4:

```bash
bundle | aws secretsmanager put-secret-value --region eu-central-1 \
  --secret-id <SECRET_ID> --secret-string file:///dev/stdin
```

**Verify** the new end date: `openssl x509 -noout -enddate` on the file, or the
bundle check in [Expiry checks](#expiry-checks); for a service, also the log
check in [New explorer AWS service cert](#new-explorer-aws-service-cert).
**Do not** put `--force` first, and never re-issue with the
script a CN whose key lives elsewhere.

**Recycle the consumers.** A Lambda keeps the bundle it read at init, so force
new environments. A no-op description change does it; `publish-version` does
not, because nothing invokes versions:

```bash
aws lambda update-function-configuration --region eu-central-1 \
  --function-name <ENV>-soroban-explorer-<api|indexer|enrichment-worker> \
  --description "recycle: mTLS rotation $(date -u +%FT%TZ)" --query LastUpdateStatus --output text
```

| CN                        | Consumer                                                                                                                  | ClickHouse user                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `lambda-api-<ENV>`        | `<ENV>-soroban-explorer-api`                                                                                              | `api_reader` / `testnet_reader`                                                           |
| `lambda-ingestion-<ENV>`  | `<ENV>-soroban-explorer-indexer`                                                                                          | `ingestion_writer` / `testnet_writer`                                                     |
| `lambda-enrichment-<ENV>` | `<ENV>-soroban-explorer-enrichment-worker` (the testnet bundle is also used from laptops for `enrich` runs)               | `ingestion_writer` / `testnet_writer`                                                     |
| `galexie-production`      | ECS service `production-galexie-live` in cluster `production-ingestion`, at 0 tasks (the rollback for Galexie on the box) | `galexie`: no grants. The cert is injected but never used, so its renewal is low urgency. |

The ECS Galexie picks up a new bundle only with a new deployment, and only
when it runs:

```bash
aws ecs update-service --region eu-central-1 --cluster production-ingestion \
  --service production-galexie-live --force-new-deployment --query 'service.serviceName' --output text
```

## Revoke a developer or a service

**When.** Offboarding, a retired service, or any cert that must stop working.

A revoked cert stays cryptographically valid until its end date: there is no
CRL or OCSP. Removing the CN from the map is the revocation.

**Steps.**

1. Remove the `<CN>:<CH_USER>` pair ([Change the CN map](#change-the-cn-map)).
   For a developer with SSH, remove their key from `OPERATOR_SSH_PUBKEYS` in the
   same edit.
2. [Apply](#apply-the-map-to-the-box) (box-side: the delete `sed`). For SSH, run
   `--tags users` as in [Developer admin](#developer-admin-dev_shared-and-ssh).
3. Remove the copies you know of: `out/<CN>/` keys on operator laptops
   (`shred -u`), bundles copied onto the box for backfill runs, and for a
   retired service its `soroban/<ENV>/mtls/<CN>` secret.
4. If the person could read `soroban/production/ca/key` (SSO), remove that
   access. They could mint any mapped CN, so decide whether this is a
   [compromised CA key](#compromised-ca-key).
5. If they could read `ops/deploy-ssh-key` or `operator/env`, rotate what those
   hold, as for [a whole operator laptop](#lost-or-leaked-client-key): a new
   deploy key pair (`OPERATOR_SSH_PUBKEYS`, `--tags users`), the Hetzner
   tokens, `CLICKHOUSE_PASSWORD` and the Storage Box password. If they had SSH,
   they had root: tell x402, which decides about its own credentials.

**Verify.** Both checks in [Apply the map](#apply-the-map-to-the-box) print 0.
The holder's `curl`, where you can ask for one, gets
`403 {"error":"unauthorized client"}`.

**Do not** map that CN again later: every cert ever issued for it would work
again. Issue under a new CN (`<CN>-2`).

## Revoke or contain a Roles Anywhere identity

The four Roles Anywhere CNs are not in the CN map, so there is nothing to
revoke on the ClickHouse side; IAM Roles Anywhere decides their access. Sign
nothing for these CNs outside their own CSR flow.

**The box's identities** (`production-galexie-box`, `production-indexer-box`)
are the explorer's. To cut one off:

```bash
p=$(aws rolesanywhere list-profiles --region eu-central-1 \
  --query "profiles[?name=='production-<galexie|indexer>-box'].profileId" --output text)
aws rolesanywhere disable-profile --region eu-central-1 --profile-id "$p"
```

Then revoke the role's active sessions (IAM console, role
`production-<galexie|indexer>-box`, "Revoke active sessions"); a session lasts
up to 12 h and works only from the box's IP. Galexie on the box then stops
exporting; its rollback is the ECS service (`galexieDesiredCount: 1`, see
[`infrastructure-overview.md`](../architecture/infrastructure/infrastructure-overview.md)).
`enable-profile` undoes it.

**x402's** (`x402-cloudwatch-agent-production`, `x402-monitoring-vm-production`)
are x402's to decide. The CA holder's part is to tell x402 at once when one of
those keys, a cert for those CNs, or the CA key may have leaked.
`x402-metrics-agent-production` is no Roles Anywhere identity: removing it from
the monitoring VM's `metrics_writer_cns` (soroban-infrastructure) cuts it off.

x402's options, all on the AWS side:

| Option                                             | Effect                                                                                                                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Disable the Roles Anywhere profile or trust anchor | Stops new sessions for every cert of this CA. Sessions already issued last up to 12 h; IAM's "Revoke active sessions" on the logging role ends them.      |
| Import a CRL for the serial                        | Blocks one cert and keeps the CN. No CRL tooling exists here: it would need an `openssl ca` index built by hand and the CA key. Agree it with x402 first. |
| Change the CN the trust policy accepts             | Moves to a new CN and a new cert from a new server key.                                                                                                   |

The agent's role can only write x402's two log groups and its host metrics, and
only from the server's IPv4.

**Verify** with `aws rolesanywhere get-profile --region eu-central-1
--profile-id "$p" --query profile.enabled` (`false`), and with x402 that the
option they chose is in place (their runbook). **Do not** add these CNs to the
CN map, and do not run `issue-client-cert.sh` for them: either hands out a
second identity for the role.

## Lost or leaked client key

| What leaked                        | Do this                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A developer's key                  | [Revoke](#revoke-a-developer-or-a-service) the CN, then issue a new cert under a new CN (`<CN>-2`) and map that.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A service bundle, without downtime | Issue a new CN, e.g. `lambda-api-production-r2`. Map `<NEW_CN>:<same user>` and apply. Upload the new bundle with `put-secret-value` into the **same** secret (CDK fixes the secret name; the Lambda never compares the CN with it). Recycle and verify. Then remove the old pair and apply again. Re-issuing the same CN would leave the leaked cert valid for the rest of its year. Note the CN-to-secret mismatch in the request.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A whole operator laptop            | Besides its CNs, treat everything it held as exposed: any saved copy of the operator env (`CLICKHOUSE_PASSWORD`, the Borg passphrase, Hetzner tokens, the Storage Box password), the deploy SSH key and any `out/<CN>/` bundles. Rotate each, and check whether the CA key was read (the CloudTrail query in [Compromised CA key](#compromised-ca-key)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The box (ch-prod-01 compromised)   | The CA key never touches the box (the rsync excludes `ca/*.key`; sessions run on laptops), so no CA rotation for that alone. Revoke, and re-issue under new CNs, every CN whose key was on it: the `stkrolikiewicz` (`dev_shared`) bundle copied there for backfill-runner, and anything under `/srv/app/infra-hetzner/ca/.trash`. The box's identity keys in `/etc/galexie-box/` and `/etc/indexer-box/` are exposed too: [disable](#revoke-or-contain-a-roles-anywhere-identity) both profiles. Their old certs stay valid until their end date, so before enabling again move each to a new CN (`certificateCn` in `infra/envs/production.json`, the role's `*_box_cn`, a CDK deploy). Tell x402 at once: root decrypts its `systemd-creds` (no TPM), so its agents' keys are exposed and it [contains](#revoke-or-contain-a-roles-anywhere-identity) its identities. |

After a rebuild without a compromise, the keys on the box are gone with it:
`--tags galexie` and `--tags ingestion` make new ones (take Galexie's CSR by
hand, see [Known issues](#known-issues-in-the-tooling-as-of-2026-11-06)), and
x402 sends new CSRs. Sign each as a renewal. Then run the inode check in
[Planned CA rotation](#planned-ca-rotation) step 5.

**Verify** as for a revocation: the old CN's `grep -cF` check prints 0 and its
cert gets 403, while the new CN works. **Do not** re-issue a leaked key's CN.

## Compromised CA key

Anyone with the key can mint any mapped CN, `dev_shared` included, and
`CN=x402-cloudwatch-agent-production`.

1. **Cut ClickHouse traffic.** Run this on the box (`ssh deploy@<SERVER_IP>`).
   The drop is scoped to traffic coming in on the public interface. An unscoped
   `DOCKER-USER` rule on port 443 would also drop every container's outbound
   HTTPS, the x402 facilitator's included.

   ```bash
   pub=$(ip route show default | awk '{print $5; exit}'); echo "public interface: $pub"
   sudo iptables -I DOCKER-USER -i "$pub" -p tcp --dport 443 -j DROP
   sudo docker update --restart=no app-caddy-1
   sudo docker kill app-caddy-1
   sudo docker ps --filter name=app-caddy-1
   ```

   Killing Caddy closes its connections, so `ss -K` is not needed. On this box
   it would miss Caddy's container sockets anyway and kill host processes'
   outbound :443 connections, x402's CloudWatch agent among them. The rule does
   not survive a reboot, and `soroban-stack.service` starts Caddy again at
   boot, as does any `--tags app` run. Do not reboot; after an unplanned
   reboot, repeat this step. Run `--tags app` only as the rotation's deploy:
   the rule keeps that Caddy unreachable until step 6.

   From your laptop, the endpoint must time out or refuse (not a TLS alert, not
   403), and x402 must still answer:

   ```bash
   curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://ch.sorobanscan.com/ping
   curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://x402-facilitator.sorobanscan.com/health
   ```

2. **Contain Roles Anywhere, and tell x402 and prices-api at once.** Disable
   the box's two profiles ([above](#revoke-or-contain-a-roles-anywhere-identity));
   x402 disables its trust anchors or profiles, and drops
   `x402-metrics-agent-production` from `metrics_writer_cns` if it wants the
   monitoring VM closed too. prices-api treats CA rotation as its revocation.
3. **Scope the leak** from metadata, never the value. CloudTrail event history
   covers 90 days:

   ```bash
   aws secretsmanager describe-secret --region eu-central-1 --secret-id soroban/production/ca/key \
     --query '{changed:LastChangedDate,accessed:LastAccessedDate}'
   aws secretsmanager get-resource-policy --region eu-central-1 --secret-id soroban/production/ca/key
   aws cloudtrail lookup-events --region eu-central-1 \
     --lookup-attributes AttributeKey=EventName,AttributeValue=GetSecretValue --output json \
     | jq -r '.Events[].CloudTrailEvent | fromjson | select((.requestParameters.secretId // "") | test("ca/key")) | [.eventTime, .userIdentity.arn, .sourceIPAddress] | @tsv'
   ```

4. **Close the way in** before the new key goes into the same secret. Remove
   the access of the principal found in step 3 (its SSO assignment; IAM's
   "Revoke active sessions" on its role), and have an IAM admin put a resource
   policy on `soroban/production/ca/key` that refuses `GetSecretValue` to all
   but the named CA holders.
5. **Rotate the CA** ([below](#planned-ca-rotation)) with no window: the
   endpoint is already down. Skip its step 2: a leaked key is not worth a
   second copy.
6. **Bring Caddy back** after the rotation's deploy (its step 5), instead of
   the restart there. On the box:

   ```bash
   pub=$(ip route show default | awk '{print $5; exit}')
   sudo docker compose -f /srv/app/docker-compose.yml -f /srv/app/docker-compose.prod.yml up -d --force-recreate caddy
   sudo iptables -D DOCKER-USER -i "$pub" -p tcp --dport 443 -j DROP
   ```

   The recreate restores the compose restart policy and loads the new
   `ca.crt`. Then run the rotation's inode check and its step 6, and write a
   postmortem.

## Planned CA rotation

**When.** Before 2036-05-15 13:55:07 UTC (x402's CI starts failing about a year
earlier), or at once after a compromise. Every cert from the old CA stops
working the moment Caddy restarts with the new one: this is a hard cut.
Caddy's trust is a single file, so an overlap of old and new CAs is not set up.

**Steps.**

1. **Announce it** and agree one window with x402 and prices-api. Build the
   list of every cert to re-issue with [What was issued?](#what-was-issued):
   explorer production and testnet services, prices, developers and operators,
   the box's two identities, and x402's three CNs. Every copy of `ca.crt`
   ([Where things live](#where-things-live)) changes in the same window: the
   explorer's two trust anchors, x402's two (its Telemetry and Heartbeat
   stacks), and the monitoring VM's `clients-ca.pem` (soroban-infrastructure).
2. **Keep the old key** under a new id before anything overwrites it:

   ```bash
   aws secretsmanager get-secret-value --region eu-central-1 --secret-id soroban/production/ca/key \
     --query SecretString --output text \
     | aws secretsmanager create-secret --region eu-central-1 \
         --name soroban/production/ca/key-<OLD_CA_YEAR> --secret-string file:///dev/stdin
   aws secretsmanager tag-resource --region eu-central-1 --secret-id soroban/production/ca/key-<OLD_CA_YEAR> \
     --tags Key=Project,Value=soroban-block-explorer Key=Environment,Value=production Key=ManagedBy,Value=manual
   ```

3. **Generate the new CA on Linux**, with no signing session open
   (`generate-ca.sh` refuses if `/dev/shm/soroban-ca/ca.key` exists, and
   refuses without `/dev/shm`). The old `ca.crt` goes to the Trash, not to a
   `ca.crt.old` in the tree: an untracked file makes the tree dirty and the
   deploy refuses. It stays in git history.

   ```bash
   cd <SBE_CHECKOUT>/infra-hetzner/ca
   gio trash ca.crt
   ./generate-ca.sh
   export CA_DIR=/dev/shm/soroban-ca CA_KEY_PATH=/dev/shm/soroban-ca/ca.key
   aws secretsmanager put-secret-value --region eu-central-1 \
     --secret-id soroban/production/ca/key --secret-string "file://$CA_KEY_PATH"
   [ "$(aws secretsmanager get-secret-value --region eu-central-1 --secret-id soroban/production/ca/key --query SecretString --output text | openssl pkey -pubout -outform DER | openssl dgst -sha256 -r)" = "$(openssl pkey -in "$CA_KEY_PATH" -pubout -outform DER | openssl dgst -sha256 -r)" ] && echo "stored key matches"
   openssl x509 -in ca.crt -noout -subject -dates -fingerprint -sha256
   ```

   The new CN is `soroban-internal-ca-<YEAR>`, from the current year: a
   rotation within 2026 keeps the same name, and only the key identifiers tell
   the two CAs apart. Commit `ca.crt` (`git add ca.crt && git commit`) on a
   branch and push it, but do not merge it into `develop` before the cut: any
   `--tags app` from `develop` would write it over the box's file in place, and
   Caddy's next restart (any map change) would cut everyone over early; a CDK
   deploy of the box's stacks from it would switch their trust anchors early.

4. **Re-issue every cert** in the open session, before the cut. Upload each
   service bundle (the explorer's and prices') with the Renewals upload plus
   `--version-stages AWSPENDING --query VersionId --output text`, and note the
   version id. A plain `put-secret-value` makes the bundle `AWSCURRENT` at once,
   and every cold start before the cut would load a cert the old Caddy rejects.
   Sign developers' new CSRs and the box's two CSRs (taken from the box as in
   [Sign a CSR](#sign-a-csr); the keys stay). Sign x402's new CSRs, which
   x402 ships together with its new trust anchors.
5. **Cut over**, in the window. Deploy with `--tags app` as in
   [Apply the map](#apply-the-map-to-the-box) A, from the branch commit that
   carries the new `ca.crt` instead of `<DEPLOYED_SHA>` (same checks first);
   merge it into `develop` after the cut. No handler watches `ca.crt`, so
   restart Caddy by hand, on the box:

   ```bash
   sudo docker compose -f /srv/app/docker-compose.yml -f /srv/app/docker-compose.prod.yml restart caddy
   stat -c %i /srv/app/infra-hetzner/ca/ca.crt
   sudo docker exec app-caddy-1 stat -c %i /etc/caddy/clients-ca.pem
   ```

   The two inode numbers must match. If they differ, Caddy reads an orphaned
   file: run `up -d --force-recreate caddy` with the same two `-f` files. Then
   at once promote each staged bundle, from your laptop:

   ```bash
   old=$(aws secretsmanager list-secret-version-ids --region eu-central-1 --secret-id <SECRET_ID> \
     --query "Versions[?contains(VersionStages,'AWSCURRENT')].VersionId" --output text)
   aws secretsmanager update-secret-version-stage --region eu-central-1 --secret-id <SECRET_ID> \
     --version-stage AWSCURRENT --move-to-version-id <NEW_VERSION_ID> --remove-from-version-id "$old"
   ```

   Then recycle every Lambda, the ECS Galexie if it runs, and the prices
   Lambdas. From the same branch commit, deploy the box's two stacks (in
   `infra/`, after `make -C infra build`:
   `pnpm exec cdk --app "node dist/bin/production.js" deploy Explorer-production-GalexieBox Explorer-production-IndexerBox`;
   their trust anchors take `ca.crt` at synth), then install the new certs
   with `--tags galexie` and `--tags ingestion`. x402 deploys its Telemetry
   and Heartbeat stacks and its agents' certs; soroban-infrastructure's
   monitoring playbook delivers the new `clients-ca.pem`.

6. **Verify** from your laptop that Caddy now asks for the new CA:

   ```bash
   openssl s_client -connect ch.sorobanscan.com:443 -servername ch.sorobanscan.com </dev/null 2>/dev/null \
     | sed -n '/Acceptable client certificate CA names/,/Requested/p'
   ```

   It must name only the new CA. A canary query with a new cert returns data;
   an old cert gets `unknown ca`.

7. **Close the session.** After a soak, schedule the old key's deletion:
   `aws secretsmanager delete-secret --region eu-central-1 --secret-id soroban/production/ca/key-<OLD_CA_YEAR> --recovery-window-in-days 30`.

**Do not** use `--tags mtls_ca,caddy` (no such tags) or the container name
`caddy`, as older copies of the CA README did; they are `--tags app` and
`app-caddy-1`.

## What was issued?

No ledger exists. Rebuild the list from four places, then compare them.

1. **Every operator's `out/`** (ask each CA holder to run it):

   ```bash
   cd <SBE_CHECKOUT>/infra-hetzner/ca
   for c in out/*/*.crt; do case "$c" in */ca.crt) continue ;; esac; printf '%s  ' "$c"; openssl x509 -in "$c" -noout -subject -serial -enddate -nameopt RFC2253 | tr '\n' ' '; echo; done
   ```

2. **Secrets Manager**, names and dates only; read each bundle's cert with the
   command in [Expiry checks](#expiry-checks):

   ```bash
   aws secretsmanager list-secrets --region eu-central-1 \
     --query "SecretList[?contains(Name,'mtls')].[Name,LastChangedDate,LastAccessedDate]" --output table
   ```

3. **The live map** (not secret). Compare it with the pairs in the env secret:
   the box copy can be hand-edited.

   ```bash
   ssh deploy@<SERVER_IP> cat /srv/caddy/cn_user_map.snippet
   ```

4. **Who actually connects.** Caddy's access log should carry the client CN as
   `request.tls.client_common_name` (from Caddy's source; check one line
   first). The Docker log keeps 5 × 100 MB. ClickHouse's `query_log` gives the
   users:

   ```bash
   ssh deploy@<SERVER_IP> "sudo docker logs --since 720h app-caddy-1 2>&1 | grep -o '\"client_common_name\":\"[^\"]*\"' | sort | uniq -c"
   ssh deploy@<SERVER_IP> "sudo docker exec app-clickhouse-1 clickhouse-client -q 'SELECT user, count(), max(event_time) FROM system.query_log WHERE event_date > today() - 30 GROUP BY user ORDER BY user'"
   ```

Known from the repos and the box (as of 2026-12-18): `lambda-api-`, `lambda-ingestion-`,
`lambda-enrichment-` and `galexie-production` (May 2026);
`lambda-{api,ingestion,enrichment}-testnet` (2026-10-02);
`prices-admin-production` (2026-09-21); `prices-ingestion-production` and
`prices-api-production` (dates not recorded here);
`x402-cloudwatch-agent-production` (2026-11-05); `x402-metrics-agent-production`
(2026-11-18); `x402-monitoring-vm-production` (2026-11-24); `galexie-box-production`
(2026-12-10); `indexer-box-production` (2026-12-18); `stkrolikiewicz`
(`dev_shared`, issued by 2026-06-19; a copy was put on the box for
backfill-runner); `test-rogue-cert` (live-tail D-7, if it ran: unmapped, never
map it); developer CNs (see the live map). Secrets for the retired `lambda-partition-` and
`lambda-migration-production` may still exist; do not renew them.

## Expiry checks

Nothing on the explorer side alarms on a client cert's end date; only
`--tags ingestion` warns, during a run. An expired service cert is an outage
between AWS and the box.

```bash
openssl x509 -in <CERT_FILE> -noout -subject -enddate
openssl x509 -in <CERT_FILE> -noout -checkend $((30*86400))
```

A bundle in Secrets Manager, without printing its key:

```bash
aws secretsmanager get-secret-value --region eu-central-1 --secret-id <SECRET_ID> \
  --query SecretString --output text \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["cert"], end="")' \
  | openssl x509 -noout -subject -serial -enddate
```

The public endpoint's server cert (no client cert needed):

```bash
openssl s_client -connect ch.sorobanscan.com:443 -servername ch.sorobanscan.com </dev/null 2>/dev/null \
  | openssl x509 -noout -issuer -enddate
```

The box's identities:

```bash
ssh deploy@<SERVER_IP> 'for c in /etc/galexie-box/galexie-box-production.crt /etc/indexer-box/indexer-box-production.crt; do sudo openssl x509 -in $c -noout -subject -enddate; done'
```

Known end dates (as of 2026-12-18; `~` means estimated from the issue date):

| Cert                                   | Ends                                         |
| -------------------------------------- | -------------------------------------------- |
| Let's Encrypt `ch.sorobanscan.com`     | 2027-02-04; Caddy renews about 30 days ahead |
| Explorer production service certs      | ~2027-05-18 to 2027-05-29 (read the bundles) |
| `stkrolikiewicz` (operator write cert) | ~2027-06-19 or earlier                       |
| `prices-admin-production`              | ~2027-09-21                                  |
| Testnet service certs                  | ~2027-10-02                                  |
| `x402-cloudwatch-agent-production`     | 2027-11-05 11:17:43 UTC                      |
| `x402-metrics-agent-production`        | 2027-11-18 14:24:12 UTC                      |
| `x402-monitoring-vm-production`        | 2027-11-24 11:02:28 UTC                      |
| `galexie-box-production`               | 2027-12-10 14:18:22 UTC                      |
| `indexer-box-production`               | 2027-12-18 08:51:25 UTC                      |
| prices-api Lambda certs                | Unknown here; their alarm watches them       |
| `soroban-internal-ca-2026`             | 2036-05-15 13:55:07 UTC                      |

## Troubleshooting

| Symptom                                                                                                             | Cause                                                                                                                                                         | Fix                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 403 `{"error":"unauthorized client"}` with a valid cert                                                        | The CN is not in the box's snippet; the subject has extra parts (`O=`, `C=`); the env changed but was not applied; or the snippet was edited without a reload | `openssl x509 -in <CERT_FILE> -noout -subject -nameopt RFC2253` must print exactly `subject=CN=<CN>`. Check the snippet with the `grep -cF` command, then [apply](#apply-the-map-to-the-box). |
| curl exit 56, `alert certificate required` (reason 1116)                                                            | No client cert was sent                                                                                                                                       | Pass `--cert` and `--key`; check the paths; in a GUI, set the client cert and key.                                                                                                            |
| `tlsv1 alert unknown ca` or a handshake failure                                                                     | The cert is not from `soroban-internal-ca-2026`: the wrong file, or an old-CA cert after a rotation                                                           | `openssl verify -CAfile infra-hetzner/ca/ca.crt <CERT_FILE>`; re-issue.                                                                                                                       |
| `alert certificate expired` (expected from Caddy's TLS stack, not probed)                                           | The cert is past its end date, or not yet valid (a clock skew)                                                                                                | Check `-startdate` and `-enddate`, and the clock; [renew](#renewals).                                                                                                                         |
| curl exit 60, `SSL certificate problem`                                                                             | The client checks the server against the internal CA (`--cacert ca.crt`); the server cert is Let's Encrypt                                                    | Drop `--cacert`. The internal CA only verifies clients.                                                                                                                                       |
| curl exit 35, `alert internal error`                                                                                | Connected by IP or without SNI                                                                                                                                | Use the hostname `ch.sorobanscan.com`.                                                                                                                                                        |
| HTTP 421                                                                                                            | The Host header differs from SNI (`strict_sni_host`)                                                                                                          | Use the same name for both.                                                                                                                                                                   |
| `clickhouse-client` or port 9000/9440 does not connect                                                              | The native ports are loopback-only; only HTTPS through Caddy is public, and Caddy strips `?user=`/`?password=`                                                | Use the HTTP interface: `curl --cert … --key …`, or a GUI's HTTP driver with the cert. Fill in no user or password.                                                                           |
| `Code: 516` (authentication failed)                                                                                 | The map points at a user that is not in `services.xml`                                                                                                        | Add the user first, or fix the pair.                                                                                                                                                          |
| `Code: 497`, `164`, `201` or `159`                                                                                  | Missing grant; readonly user; hourly quota used up (shared by all `dev_read` holders); the 30 s `read_only` limit                                             | Expected for that user. Change the user in the map only by decision.                                                                                                                          |
| Lambda init fails: `cause=mtls_init` (indexer) or `failed to build mTLS ClickHouse client` (API, enrichment worker) | The bundle is missing, malformed, unreadable or KMS-encrypted with a custom key                                                                               | [Read the bundle's cert](#expiry-checks); check `MTLS_SECRET_NAME` and the grant.                                                                                                             |
| Roles Anywhere helper `AccessDenied` or `Expired`                                                                   | x402's side: CN, trust anchor, cert dates, clock, source IP                                                                                                   | [x402 runbook](https://github.com/rumblefishdev/stellar-x402/blob/develop/docs/runbook.md#the-cloudwatch-agent). The CA holder only checks the cert's issuer and dates.                       |

## Other certificates and keys on the server

None of these is signed by `soroban-internal-ca-2026`, and none needs its key.
They are not internal-CA problems; this table only says whose they are. As of
2026-11-06.

| Item                                                                                      | Where                                                                                                                                                     | Issued and renewed by                                                                                    | Lifetime                                    | Expiry monitoring                                                         |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------- |
| Let's Encrypt server cert for `ch.sorobanscan.com`, and its ACME account key              | Volume `caddy-data` in `app-caddy-1`                                                                                                                      | Caddy, automatically over http-01: DNS must point at the box, the record must stay DNS-only, 80/tcp open | 90 days                                     | None. Let's Encrypt stopped expiry emails in 2025. Check with `s_client`. |
| Cloudflare edge certs for the `sorobanscan.com` names (x402 facilitator, API, prices-api) | Cloudflare edge                                                                                                                                           | Cloudflare                                                                                               | Managed by Cloudflare                       | Cloudflare's own                                                          |
| ACM certs (CloudFront in us-east-1, API Gateway in eu-central-1)                          | AWS ACM, account `750702271865`                                                                                                                           | Amazon, through DNS validation records that must stay                                                    | Set by ACM (`aws acm describe-certificate`) | None of ours                                                              |
| SSH host key                                                                              | `/etc/ssh/ssh_host_ed25519_key`, pinned in x402's CI and in operators' `known_hosts`                                                                      | The OS, at install                                                                                       | No expiry                                   | Not applicable                                                            |
| `deploy` SSH keys                                                                         | `/home/deploy/.ssh/authorized_keys` from `OPERATOR_SSH_PUBKEYS`; the shared private key in `soroban/production/ops/deploy-ssh-key`                        | Explorer operators, `--tags users`                                                                       | No expiry                                   | Not applicable                                                            |
| x402 CI deploy key                                                                        | `/var/lib/x402-deploy/.ssh/authorized_keys`; the private key in GitHub                                                                                    | x402                                                                                                     | No expiry                                   | Not applicable                                                            |
| Borg SSH key                                                                              | `/root/.ssh/borg_ed25519`                                                                                                                                 | The `backup` role                                                                                        | No expiry                                   | Fingerprint drift check at playbook time                                  |
| Borg passphrase, Storage Box subaccount password                                          | `BORG_PASSPHRASE` and `STORAGEBOX_SUBACCOUNT_PASSWORD` in `soroban/production/operator/env`; the passphrase also in `/etc/soroban-backup/borg.passphrase` | Explorer operators ([`infra-hetzner/README.md`](../../infra-hetzner/README.md))                          | No expiry                                   | Not applicable                                                            |
| versitygw root keys                                                                       | `/etc/versitygw/root.env`                                                                                                                                 | Made on the box by `--tags versitygw`; never leave it                                                    | No expiry                                   | Not applicable                                                            |
| x402 Storage Box keys                                                                     | `systemd-creds` on the box; `x402/production/openbao-backup`                                                                                              | x402                                                                                                     | No expiry                                   | Not applicable                                                            |
| `systemd-creds` host key                                                                  | `/var/lib/systemd/credential.secret` (no TPM)                                                                                                             | systemd; not backed up by design                                                                         | No expiry                                   | Not applicable                                                            |
| Cloudflare tunnel token                                                                   | `/srv/x402/production/creds/tunnel-token.cred`                                                                                                            | x402, from Cloudflare                                                                                    | No expiry                                   | None                                                                      |
| OpenBao seal key, AppRole secret IDs                                                      | `/srv/x402/openbao/creds/`, `/srv/x402/production/creds/`                                                                                                 | x402                                                                                                     | No expiry                                   | x402's                                                                    |
| Roles Anywhere session keys                                                               | `/run/x402-cloudwatch/credentials`                                                                                                                        | AWS, refreshed hourly by x402's timer                                                                    | 12 hours                                    | A metric; its alarm is not deployed                                       |
| Cloudflare API token                                                                      | Secrets Manager `soroban/cloudflare/infrastructure-api-token`                                                                                             | The Cloudflare dashboard                                                                                 | Not recorded                                | None                                                                      |
| Domain `sorobanscan.com`                                                                  | Registrar OVH                                                                                                                                             | OVH                                                                                                      | Not recorded                                | None                                                                      |

## Known issues in the tooling (as of 2026-11-06)

Task 0700 tracks the fixes; until then, use the workaround in each item.

- **`--tags caddy_reload` fails before it renders the map.** "Record Caddyfile
  checksum" reads a variable set by the task before it, which carries only the
  `app` tag and so does not run. With `--tags users,caddy_reload` the SSH
  change applies and the map does not. Use `--tags app` after `--check --diff`,
  or the box-side edit.
- **`issue-client-cert.sh` takes `--force` only as the second argument.**
  `./issue-client-cert.sh --force <CN>` passes the CN check and issues
  `CN=--force`. Write `./issue-client-cert.sh <CN> --force` and check the
  subject after every issuance.
- **The script cannot sign a CSR**: it always makes its own key. Use
  [Sign a CSR](#sign-a-csr).
- **The script fails on macOS** at `mktemp -d -p /dev/shm`, and
  `generate-ca.sh` refuses without `/dev/shm`. Issue by hand in a RAM disk;
  generate a CA on Linux.
- **A new `ca.crt` needs a manual Caddy restart.** No handler watches it, so
  `--tags app` delivers the file and Caddy keeps the old CA.
- **`.trash` under the repo is not excluded from the `infra-hetzner/` rsync.**
  It is git-ignored, so the clean-tree check passes, and the next `--tags app`
  copies what is in it to the box with mode 644 (checked with a local rsync dry
  run of the playbook's exclude list). The live-tail runbook's
  `mv out/test-rogue-cert .trash/` would ship that key. Never put key material
  there; shred it.
- **x402's runbook says the CA holder "reissues the CN (`--force`) from the
  CSR".** Wrong: sign the CSR. `--force` would mint a second key for x402's CN.
- **`--tags galexie` installs the newest-named `.crt` in your
  `out/galexie-box-production/`** without checking that it carries the box's
  key or ends after the box's own (found 2026-12-18; `--tags ingestion`
  checks both). From a laptop with only last year's cert it puts the old one
  back; after a rebuilt box it installs a cert for the old key, and every
  session fails. Run it from the laptop that signed last, and after a rebuild
  take the CSR from the box by hand ([Sign a CSR](#sign-a-csr)).
- **`publish-version` does not recycle a Lambda** (live-tail runbook,
  disaster scenarios): nothing invokes versions. Use
  `update-function-configuration --description`.
