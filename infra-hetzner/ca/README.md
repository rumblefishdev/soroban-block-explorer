# mTLS Certificate Authority

This directory holds the tooling for the self-signed Certificate
Authority that gates mTLS access to the production ClickHouse
endpoint. The CA is the **root of trust** for all cross-cloud
authentication; treat its private key with the same discipline
as a database admin password.

The operator procedures (the signing session on Linux and macOS,
signing a CSR, every grant, renewal and revocation, CA rotation,
troubleshooting) are in
[`docs/runbooks/internal-ca-and-certificates.md`](../../docs/runbooks/internal-ca-and-certificates.md).
Where this README and the runbook disagree, follow the runbook.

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

The CA **private** key never lives in this directory. It lives in
AWS Secrets Manager as `soroban/production/ca/key` (eu-central-1,
account `750702271865`); the team has no shared password store.
It is generated into a tmpfs (`/dev/shm/soroban-ca/ca.key`) and the
operator's responsibility is to store it in Secrets Manager
immediately after bootstrap. To use it, fetch it straight into RAM
as in the runbook's
["Open and close a CA signing session"](../../docs/runbooks/internal-ca-and-certificates.md#open-and-close-a-ca-signing-session).

## First-time CA bootstrap

Run this once per environment (production has one CA; if a
staging environment is ever added, it gets its own CA, never
shares).

```bash
cd infra-hetzner/ca/
./generate-ca.sh
```

The script prints next-step instructions on success. Summary:

1. Store `/dev/shm/soroban-ca/ca.key` in AWS Secrets Manager as
   `soroban/production/ca/key` (eu-central-1), without printing it.
   The runbook's
   ["Planned CA rotation"](../../docs/runbooks/internal-ca-and-certificates.md#planned-ca-rotation)
   step 3 has the commands; a first-ever bootstrap uses
   `create-secret --name` where it says `put-secret-value --secret-id`.
2. Read it back and check that its public key matches the tmpfs
   copy's.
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
# Fetch the CA private key from AWS Secrets Manager
# (soroban/production/ca/key, eu-central-1) straight into tmpfs.
# Never paste it through the clipboard. macOS has no /dev/shm:
# see docs/runbooks/internal-ca-and-certificates.md.
mkdir -p /dev/shm/soroban-ca
chmod 0700 /dev/shm/soroban-ca
(umask 077; aws secretsmanager get-secret-value --region eu-central-1 \
    --secret-id soroban/production/ca/key \
    --query SecretString --output text > /dev/shm/soroban-ca/ca.key)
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

| Consumer kind | CN pattern            | Example                 |
| ------------- | --------------------- | ----------------------- |
| Dev laptop    | `<firstname>-laptop`  | `alice-laptop`          |
| AWS service   | `<service>-<envName>` | `lambda-api-production` |
| CI runner     | `ci-<purpose>`        | `ci-smoke`              |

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

There is no team backup location for developer certs. If a
laptop's key is lost, revoke the CN and issue a new one, as in the
runbook's
["Lost or leaked client key"](../../docs/runbooks/internal-ca-and-certificates.md#lost-or-leaked-client-key).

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

# Shred the service key in the checkout's out/<CN>/ (absolute
# path: this shell is in /). Keep the .crt as the issuance record.
shred -u <SBE_CHECKOUT>/infra-hetzner/ca/out/<CN>/<CN>.key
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
The role fetches the CSR only while no certificate exists, in your
`out/<CN>/` or on the box; for a renewal, or from another laptop, take it from
the box as in the runbook's ["Sign a CSR"](../../docs/runbooks/internal-ca-and-certificates.md#sign-a-csr).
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
(AWS SM for AWS services, `~/.certs/` for devs; see the runbook's
["Renewals"](../../docs/runbooks/internal-ca-and-certificates.md#renewals)).

The previous cert remains valid until its own expiry — Caddy
accepts any non-expired CA-signed cert. For immediate cut-over
revocation, see below.

The box's AWS identities (`galexie-box-production`,
`indexer-box-production`) are not rotated with that script: it would make a
new key on the laptop. Sign the box's CSR again
([Signing a CSR made on the box](#signing-a-csr-made-on-the-box), with the
CSR taken from the box), then run the role's tag to install the certificate.
The `ingestion` role warns when its certificate ends within 30 days. A session lasts 12 h, so the service loses AWS within 12 h of the
end date.

### Revocation

There is no CRL / OCSP infrastructure (deliberately out of scope
for the team scale). Revocation is removing the CN from
`CLICKHOUSE_CN_USER_MAP` in the operator env
(`soroban/production/operator/env`). **Do not edit
`allowed_client_cns`**: it is derived from that map and nothing reads
it. Follow the runbook's
["Revoke a developer or a service"](../../docs/runbooks/internal-ca-and-certificates.md#revoke-a-developer-or-a-service)
and, for a lost laptop,
["Lost or leaked client key"](../../docs/runbooks/internal-ca-and-certificates.md#lost-or-leaked-client-key).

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
and is a planned, scheduled operation, with x402 and prices-api in
the same window. Every copy of `ca.crt` changes with it, the Roles
Anywhere trust anchors of `Explorer-production-GalexieBox` and
`Explorer-production-IndexerBox` included (they take it at synth).
Follow the runbook's
["Planned CA rotation"](../../docs/runbooks/internal-ca-and-certificates.md#planned-ca-rotation).
The steps this section used to give are wrong: the tags
`mtls_ca,caddy` do not exist, and a `ca.crt.old` in the tree makes
the deploy refuse.

The 10-year CA validity means this should happen on the order
of once a decade absent a compromise event.

## Compromise response

If `ca.key` is suspected leaked, follow the runbook's
["Compromised CA key"](../../docs/runbooks/internal-ca-and-certificates.md#compromised-ca-key)
at once. **Do not run the commands this section used to give:**
the unscoped `iptables -I DOCKER-USER -p tcp --dport 443 -j DROP`
also drops every container's outbound HTTPS (the x402
facilitator's included), `ss -K` kills host processes' :443
connections, and the container is `app-caddy-1`, not `caddy`.
