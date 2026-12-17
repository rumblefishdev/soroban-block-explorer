# mTLS Certificate Authority

This directory holds the tooling for the self-signed Certificate
Authority that gates mTLS access to the production ClickHouse
endpoint. The CA is the **root of trust** for all cross-cloud
authentication; treat its private key with the same discipline
as a database admin password.

## What is in this directory

```
ca.crt                 Public CA certificate. Committed to the repo.
                       Mounted into Caddy as the trusted client-CA bundle.

generate-ca.sh         One-time CA bootstrap. Generates ca.crt + ca.key.
                       Refuses to overwrite an existing CA.

issue-client-cert.sh   Per-consumer client certificate issuance.
                       Signs a fresh client key with the CA key.

out/                   Issued client certificates land here.
                       Git-ignored; never commit private keys.
```

The CA **private** key never lives in this directory. It is
generated into a tmpfs (`/dev/shm/soroban-ca/ca.key`) and the
operator's responsibility is to move it to the team password
manager immediately after bootstrap.

## First-time CA bootstrap

Run this once per environment (production has one CA; if a
staging environment is ever added, it gets its own CA, never
shares).

```bash
cd infra-hetzner/ca/
./generate-ca.sh
```

The script prints next-step instructions on success. Summary:

1. Copy `/dev/shm/soroban-ca/ca.key` into the password-manager
   entry `soroban-prod / ca-key`.
2. Verify the entry round-trips correctly.
3. `shred -u /dev/shm/soroban-ca/ca.key && rmdir /dev/shm/soroban-ca`.
4. `git add infra-hetzner/ca/ca.crt && git commit`.

The CA certificate is valid for 10 years. Rotation before that
is a planned operation (see "CA rotation" below).

## Issuing a client certificate

For every consumer that needs to authenticate to the production
ClickHouse endpoint — every dev laptop, every AWS service, every
CI runner — issue a dedicated certificate. Never share certs
across consumers; revocation is per-CN.

```bash
# Fetch the CA private key from the password manager into tmpfs.
mkdir -p /dev/shm/soroban-ca
chmod 0700 /dev/shm/soroban-ca
# (paste the key contents from the password manager)
chmod 0600 /dev/shm/soroban-ca/ca.key

# Issue the certificate.
cd infra-hetzner/ca/
./issue-client-cert.sh <CN>

# Output lands in ./out/<CN>/.
# When done with this batch:
shred -u /dev/shm/soroban-ca/ca.key
rmdir /dev/shm/soroban-ca
```

### CN conventions

| Consumer kind | CN pattern           | Example           |
| ------------- | -------------------- | ----------------- |
| Dev laptop    | `<firstname>-laptop` | `alice-laptop`    |
| AWS service   | `<service>-<env>`    | `lambda-api-prod` |
| CI runner     | `ci-<purpose>`       | `ci-smoke`        |

The CN is the unit of revocation. It surfaces in Caddy access
logs via two forwarded headers (defined in `infra-hetzner/Caddyfile`):

- `X-Client-Subject` — the full RFC-2253 Distinguished Name string
  (e.g. `CN=alice-laptop`). Downstream audit consumers substr- or
  regex-parse the CN out of this DN.
- `X-Client-Cert-Fingerprint` — SHA-256 fingerprint of the
  presenting cert. Cross-checks against the issuance ledger if
  there is ambiguity.

Caddy 2.x does NOT register a bare `{http.request.tls.client.subject_cn}`
placeholder, which is why we forward the full DN instead of a
separate `X-Client-CN` header. Pick descriptive CNs; future-you
will read them in incident postmortems.

## Delivering certificates to consumers

### Dev laptop

```bash
# On the dev's own machine, after fetching from secure transfer.
mkdir -p ~/.certs
mv <CN>.crt ~/.certs/
mv <CN>.key ~/.certs/
chmod 600 ~/.certs/<CN>.key
```

The dev should also paste both file contents into a password-manager
entry of their own (`soroban-prod / dev-cert-<CN>`) as a recovery
backup if their laptop disk fails.

### AWS service (Lambda, Galexie)

The Lambda runtime reads the certificate from AWS Secrets Manager
via the Parameters and Secrets Lambda Extension. The expected
secret format is a JSON document with three string fields:

```json
{
  "cert": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n",
  "key": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n",
  "ca": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
}
```

Build and upload. The whole flow runs inside `/dev/shm` (tmpfs)
so a crash between writing `bundle.json` and shredding it leaves
the plaintext PEM material in RAM only — never on persistent
disk:

```bash
# Stage in tmpfs.
mkdir -p /dev/shm/soroban-cert-upload
chmod 0700 /dev/shm/soroban-cert-upload
cp infra-hetzner/ca/out/<CN>/{<CN>.crt,<CN>.key,ca.crt} \
    /dev/shm/soroban-cert-upload/
cd /dev/shm/soroban-cert-upload/

# Assemble the JSON bundle. python is universally available and
# handles PEM newlines correctly without jq's quirks.
python3 - <<'PY' > bundle.json
import json, pathlib
cn = "<CN>"  # replace
d = pathlib.Path(".")
bundle = {
    "cert": (d / f"{cn}.crt").read_text(),
    "key":  (d / f"{cn}.key").read_text(),
    "ca":   (d / "ca.crt").read_text(),
}
print(json.dumps(bundle))
PY

# Upload to AWS Secrets Manager as `<mtlsSecretNamePrefix>/<CN>`.
# The prefix is in infra/envs/<env>.json (production:
# soroban/production/mtls). CDK does not create this secret; it
# only reads it by name. So the first upload creates it:
aws secretsmanager create-secret \
    --region eu-central-1 \
    --name "soroban/production/mtls/<CN>" \
    --secret-string "file://bundle.json"
# A rotation replaces the value of the existing secret instead:
#   aws secretsmanager put-secret-value \
#       --region eu-central-1 \
#       --secret-id "soroban/production/mtls/<CN>" \
#       --secret-string "file://bundle.json"

# Wipe the tmpfs stage — AWS SM is now the source of truth.
cd /
shred -u /dev/shm/soroban-cert-upload/*
rmdir /dev/shm/soroban-cert-upload

# Also remove the persistent issuance output (the original
# ./out/<CN>/ directory) for AWS service certs. Keep it for
# dev-laptop certs that the developer needs locally.
rm -rf infra-hetzner/ca/out/<CN>/
```

The AWS CDK app (`infra/src/`) wires the rest, out of scope for
this directory: the Lambda's `MTLS_SECRET_NAME` env var names the
secret, and `secretsmanager:GetSecretValue` on that one ARN is
granted to its execution role. The CN still has to be mapped to a
ClickHouse user in `CLICKHOUSE_CN_USER_MAP`, see
`docs/architecture/security/clickhouse-rbac.md`, "Adding a new
service / dev cert".

### Signing a CSR made on the box

The box's AWS identities (`galexie-box-production`, `indexer-box-production`,
IAM Roles Anywhere) keep their key on `ch-prod-01`: the Ansible role
(`galexie`, `ingestion`) makes it, fetches the CSR into
`out/<CN>/<CN>.<date>.csr`, prints the key's hash and stops.
`issue-client-cert.sh` cannot sign it, since it always makes a new key. With
the CA key in tmpfs as above:

```bash
cd infra-hetzner/ca/
CN=<CN>; CSR=out/$CN/$CN.<date>.csr
openssl req -in "$CSR" -noout -verify -subject   # exactly subject=CN=<CN>
openssl req -in "$CSR" -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r
# ^ must equal the hash the playbook printed from the box
printf '%s\n' 'basicConstraints = critical,CA:FALSE' 'keyUsage = critical,digitalSignature,keyEncipherment' \
  'extendedKeyUsage = clientAuth' 'subjectKeyIdentifier = hash' 'authorityKeyIdentifier = keyid,issuer' \
  > /dev/shm/soroban-ca/client.ext
h=$(openssl rand -hex 16); s=0x$(printf '%02x' $(( 0x${h:0:2} & 0x7F )))${h:2}
openssl x509 -req -in "$CSR" -CA ca.crt -CAkey /dev/shm/soroban-ca/ca.key -set_serial "$s" \
  -days 365 -extfile /dev/shm/soroban-ca/client.ext -out "${CSR%.csr}.crt"
openssl verify -CAfile ca.crt "${CSR%.csr}.crt"
```

The extensions are `issue-client-cert.sh`'s (Roles Anywhere needs `CA:FALSE`
and `digitalSignature`). Then run the role's tag again: it installs the
certificate and writes `credential-process`.

## Rotation

### Per-client rotation (annual)

Client certificates carry a 365-day validity by default. Rotate
before expiry:

```bash
./issue-client-cert.sh <CN> --force
```

This overwrites the previous output and re-issues. The new cert
must then be redelivered through the same channel as the original
(AWS SM for AWS services, `~/.certs/` + password manager for devs).

The previous cert remains valid until its own expiry — Caddy
accepts any non-expired CA-signed cert. For immediate cut-over
revocation, see below.

The box's AWS identities (`galexie-box-production`,
`indexer-box-production`) are not rotated with that script: it would make a
new key on the laptop. Sign the box's CSR again
([Signing a CSR made on the box](#signing-a-csr-made-on-the-box); run the
role's tag first if `out/<CN>/` has no CSR), then run the tag again to install
the certificate. The `ingestion` role warns when its certificate ends within
30 days. A session lasts 12 h, so the service loses AWS within 12 h of the
end date.

### Revocation

There is no CRL / OCSP infrastructure (deliberately out of scope
for the team scale). Revocation is performed by removing the CN
from the Caddy allowlist:

1. Edit `infra-hetzner/ansible/group_vars/all.yml`, remove the
   target CN from `allowed_client_cns`.
2. `ansible-playbook ... --tags app` — re-renders the snippet,
   compose handler restarts Caddy. Effective within seconds.

For lost laptops:

- Remove the laptop CN as above (~5 minutes including playbook
  run).
- Issue a new cert for the same dev under a new CN
  (e.g. `alice-laptop-2`) to avoid a name collision in audit
  logs.
- Add the new CN to `allowed_client_cns` and re-run `--tags app`.

The box's AWS identities are not in that allowlist. To cut one off, disable
its Roles Anywhere profile (`aws rolesanywhere disable-profile`) and revoke the
role's active sessions (IAM console, the role, "Revoke active sessions"); a
session lasts up to 12 h and works only from the box's IP.

This is a proactive-allowlist model rather than an exclude
blocklist: a brand-new cert with a fresh CN is denied by default
until the CN is explicitly added. The allowlist does not protect
against a CA key compromise — an attacker with `ca.key` can mint
a cert under an _existing_ allowed CN — but it does shrink the
attack surface for the more common case of a leaked / lost
individual client cert.

### CA rotation

A CA-level rotation invalidates every existing client certificate
and is a planned, scheduled operation. Procedure:

1. Announce in the team channel; coordinate a maintenance window.
2. Move the existing `ca.crt` and `ca.key` aside:
   ```bash
   mv infra-hetzner/ca/ca.crt infra-hetzner/ca/ca.crt.old
   # Rename the password-manager entry: 'soroban-prod / ca-key-OLD'.
   ```
3. Run `./generate-ca.sh` to generate the new CA.
4. Re-issue **every** client certificate against the new CA.
5. Distribute new certs to all consumers (AWS SM, dev laptops).
6. Deploy the new `ca.crt` to Caddy:
   `ansible-playbook ... --tags mtls_ca,caddy`.
   Redeploy `Explorer-production-GalexieBox` and
   `Explorer-production-IndexerBox` too: their Roles Anywhere trust anchors
   hold `ca.crt` from the synth, and until then the box's new certificates
   get no AWS session.
7. Verify a synthetic mTLS canary works.
8. After a soak period, delete the old CA entries.

The 10-year CA validity means this should happen on the order
of once a decade absent a compromise event.

## Compromise response

If `ca.key` is suspected leaked:

1. Treat the production endpoint as compromised — assume any
   client cert can be forged until rotation completes.
2. **Cut traffic immediately.** The naive `ufw deny 443/tcp`
   blocks only _new_ connections; established TCP sessions stay
   up for up to the kernel's TCP retransmit window. `docker
compose stop` is also not instant — it sends SIGTERM and
   grants Caddy a graceful-drain window. And `docker kill`
   alone is insufficient because Caddy's `restart:
unless-stopped` policy in `docker-compose.prod.yml` causes
   the Docker daemon to **auto-restart the container after
   SIGKILL** (the `unless-stopped` flag only suppresses
   restart after an explicit `docker stop`, not after a kill).

   The correct sequence, in this exact order:

   ```bash
   ssh deploy@ch-prod-01
   sudo -i

   # 1. Kernel-level packet drop on port 443. CRITICAL: must
   #    target the DOCKER-USER chain, NOT INPUT. Docker's
   #    port-publish creates DNAT rules in PREROUTING that
   #    forward incoming :443 traffic into the container via
   #    the FORWARD chain — bypassing INPUT entirely. A rule
   #    in INPUT would block nothing for containerised Caddy.
   #    Docker explicitly reserves DOCKER-USER as the chain
   #    operators can append/insert into before its own rules.
   iptables -I DOCKER-USER -p tcp --dport 443 -j DROP

   # 2. Disable the Docker restart policy so the daemon will not
   #    auto-bring-back Caddy after we kill it. Without this,
   #    `docker kill` immediately respawns.
   docker update --restart=no caddy

   # 3. Now kill Caddy — SIGKILL, no graceful drain.
   docker kill caddy

   # 4. Forcibly close any TCP sessions that were already
   #    established before step 1's iptables rule (the rule only
   #    blocks NEW packets matching the filter; in-flight long-
   #    poll connections survive). `ss -K` uses the kernel's
   #    SOCK_DESTROY API and is part of iproute2 which ships in
   #    every Ubuntu base install — no extra package needed.
   ss -K state established '( dport = :443 or sport = :443 )'
   ```

   Verify: `ss -tnp | grep :443` should return nothing. Caddy
   container should not be in the `docker ps` output. Test from
   outside with `curl https://<domain>` — should fail to
   connect (not 403, not handshake error — connection refused
   or timeout).

3. Execute the CA rotation procedure above with no maintenance
   window — production is already effectively down.
4. Postmortem in a separate document.
