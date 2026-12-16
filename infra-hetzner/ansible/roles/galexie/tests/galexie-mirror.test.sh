#!/bin/sh
# The box store mirror (files/galexie-mirror) against versitygw, with a second
# versitygw bucket standing in for S3, so nothing reaches the live bucket and
# its notification. Covers: the seed, copies in ledger order across a partition
# boundary, a ledger S3 already holds (412, skipped), Galexie's metadata, the
# metric (from the seed on, readable by node-exporter's nobody) and its removal
# on a stop, and a restart resuming from S3's newest.
#
# On ch-prod-01, after role versitygw (it needs the versitygw network and
# root.env), as root:
#   sudo sh galexie-mirror.test.sh /path/to/galexie-mirror /path/to/docker-compose.galexie.yml
# Its files stay in the directory it prints, for a look after a failure.
set -eu
mirror=$(realpath "${1:?path to galexie-mirror}")
# The mirror's image, as the compose file pins it.
img=$(sed -nE 's/^ +image: (amazon\/aws-cli[^ ]+)$/\1/p' "${2:?path to docker-compose.galexie.yml}")
[ -n "$img" ] || { echo "FAIL: no amazon/aws-cli image in $2" >&2; exit 1; }
t=$(mktemp -d /tmp/galexie-mirror-test.XXXXXX)
box=mirror-test-box-$$
s3=mirror-test-s3-$$
base=galexie-mirror-test-$$
# The container under test: its logs go with a failure.
name=$base

aws() {
  docker run --rm --network versitygw --env-file /etc/versitygw/root.env -v "$t:/t" \
    -e AWS_ENDPOINT_URL=http://versitygw:7070 -e AWS_REGION=us-east-1 --entrypoint bash "$img" \
    -c 'AWS_ACCESS_KEY_ID=$ROOT_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=$ROOT_SECRET_ACCESS_KEY aws "$@"' aws "$@"
}
key() { "$mirror" key "$1"; }
# put <bucket> <ledger>: a ledger file as Galexie writes it, metadata included.
put() {
  printf 'ledger %s\n' "$2" > "$t/body"
  printf '{"start-ledger":"%s","end-ledger":"%s","end-ledger-close-time":"%s","network-passphrase":"Public Global Stellar Network ; September 2015"}' \
    "$2" "$2" $((1700000000 + $2)) > "$t/meta"
  aws s3api put-object --bucket "$1" --key "$(key "$2")" --body /t/body --metadata file:///t/meta \
    --content-type application/octet-stream > /dev/null
}
start() {
  docker run -d --name "$1" --network versitygw --env-file /etc/versitygw/root.env \
    -e BOX_URL=http://versitygw:7070 -e BOX_BUCKET="$box" -e S3_BUCKET="$s3" -e AWS_REGION=us-east-1 \
    -e S3_URL="http://versitygw:7070/$s3" -e CREDENTIAL_PROCESS=/t/credential-process \
    -e PROM=/t/galexie_mirror.prom -v "$t:/t" -v "$mirror:/mirror:ro" \
    --read-only --tmpfs /tmp --entrypoint /mirror "$img" > /dev/null
}
# wait_for <what> <command...>: up to 60 s.
wait_for() {
  what=$1
  shift
  i=0
  until "$@" > /dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 60 ] || fail "timed out waiting for $what"
    sleep 1
  done
}
fail() {
  echo "FAIL: $1" >&2
  docker logs "$name" >&2 2>&1 || true
  exit 1
}
cleanup() {
  docker rm -f "$base-0" "$base" "$base-2" > /dev/null 2>&1 || true
  aws s3 rb "s3://$box" --force > /dev/null 2>&1 || true
  aws s3 rb "s3://$s3" --force > /dev/null 2>&1 || true
}
trap cleanup EXIT

# Galexie's credential_process, with versitygw's root keys and no session token.
cat > "$t/credential-process" << 'EOF'
#!/bin/sh
printf '{"Version":1,"AccessKeyId":"%s","SecretAccessKey":"%s","Expiration":"%s"}\n' \
  "$ROOT_ACCESS_KEY_ID" "$ROOT_SECRET_ACCESS_KEY" "$(date -u -d '+1 hour' +%FT%TZ)"
EOF
chmod 755 "$t/credential-process"

aws s3api create-bucket --bucket "$box" > /dev/null
aws s3api create-bucket --bucket "$s3" > /dev/null

# An S3 with no ledger: nothing to resume from, said and exited.
name=$base-0
start "$name"
wait_for 'the empty S3' sh -c "docker logs $name 2>&1 | grep -q 'S3 holds no ledger'"

# The seed: S3's newest ledger reaches the empty box store.
put "$s3" 63998
name=$base
start "$name"
wait_for 'the seed' sh -c "docker logs $name 2>&1 | grep -q 'seeded the box store with S3.s newest ledger, 63998'"
aws s3api head-object --bucket "$box" --key "$(key 63998)" --query Metadata --output text |
  grep -q 1700063998 || fail 'the seeded ledger lost its metadata'
# The metric from the seed on, before any ledger is copied.
wait_for 'the metric after the seed' grep -q '^galexie_mirror_ledger_close_time_seconds 1700063998$' "$t/galexie_mirror.prom"
[ "$(stat -c %a "$t/galexie_mirror.prom")" = 644 ] || fail 'the metric is not 0644'

# 63999 is in S3 already (Galexie wrote it there before the switch): skipped.
# 64000 opens the next partition.
put "$s3" 63999
put "$box" 63999
put "$box" 64000
wait_for 'ledger 64000 in the metric' grep -q '^galexie_mirror_ledger 64000$' "$t/galexie_mirror.prom"
docker logs "$name" 2>&1 | grep -q 'ledger 63999 was already in S3' || fail 'no skip of 63999'
grep -q '^galexie_mirror_ledger_close_time_seconds 1700064000$' "$t/galexie_mirror.prom" || fail 'close time'
aws s3api list-objects-v2 --bucket "$s3" --query 'Contents[].Key' --output text | tr '\t' '\n' > "$t/s3-keys"
printf '%s\n' "$(key 64000)" "$(key 63999)" "$(key 63998)" | diff - "$t/s3-keys" || fail 'keys in S3'
aws s3api head-object --bucket "$s3" --key "$(key 64000)" --query '[ContentType,Metadata."end-ledger"]' \
  --output text | grep -q 'application/octet-stream.*64000' || fail 'metadata or content type of 64000 in S3'

# A stop moves the metric out of node-exporter's directory.
docker stop "$name" > /dev/null
[ ! -e "$t/galexie_mirror.prom" ] || fail 'the metric outlived the stop'
[ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ] || fail 'the stop did not exit 0'

# A restart resumes after S3's newest ledger, with nothing to seed.
name=$base-2
start "$name"
wait_for 'the restart' sh -c "docker logs $name 2>&1 | grep -q 'mirroring from ledger 64001'"
! docker logs "$name" 2>&1 | grep -q seeded || fail 'the restart seeded again'

echo "galexie-mirror: ok (files in $t)"
