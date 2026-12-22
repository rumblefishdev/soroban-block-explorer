#!/bin/sh
# Test of files/galexie-seed (task 0691), in Galexie's image, against a
# throwaway versitygw: one bucket is the box store, another stands in for S3.
# Needs only docker, and touches neither the live bucket nor the box's store:
#   sh infra-hetzner/ansible/roles/galexie/tests/galexie-seed.test.sh
set -eu
root=$(cd "$(dirname "$0")/../../../../.." && pwd)
image() { sed -nE 's/^ +image: (.*)$/\1/p' "$root/$1"; }
galexie=$(image docker-compose.galexie.yml)
vgw=$(image docker-compose.versitygw.yml)
region=$(sed -nE 's/^ +VGW_REGION: (.*)$/\1/p' "$root/docker-compose.versitygw.yml")
n=galexie-seed-test-$$
t=$(mktemp -d "${TMPDIR:-/tmp}/galexie-seed.XXXXXX")
fail() { echo "FAIL: $1 (in $t)" >&2; exit 1; }
trap 'docker rm -f "$n" > /dev/null 2>&1; docker volume rm "$n" > /dev/null 2>&1; docker network rm "$n" > /dev/null 2>&1' EXIT

cat > "$t/credential-process" << 'EOF'
#!/bin/sh
echo '{"Version":1,"AccessKeyId":"test-key","SecretAccessKey":"test-secret","Expiration":"2030-01-01T00:00:00Z"}'
EOF
chmod 755 "$t/credential-process"
docker network create "$n" > /dev/null
docker volume create "$n" > /dev/null
docker run -d --name "$n" --network "$n" -v "$n:/data" -e VGW_BACKEND=posix -e VGW_BACKEND_ARG=/data \
  -e VGW_PORT=:7070 -e VGW_QUIET=true -e VGW_REGION="$region" \
  -e ROOT_ACCESS_KEY_ID=test-key -e ROOT_SECRET_ACCESS_KEY=test-secret "$vgw" > /dev/null

# in_image <command...>: Galexie's image, as both compose files set it up.
in_image() {
  docker run --rm -i --platform linux/amd64 --network "$n" --read-only -v "$t:/t" \
    -v "$root/infra-hetzner/ansible/roles/galexie/files/galexie-seed:/seed:ro" \
    --mount "type=volume,src=$n,dst=/box,volume-subpath=${box_dir:-.},readonly" \
    -e AWS_REGION="$region" -e CREDENTIAL_PROCESS=/t/credential-process -e S3_URL="http://$n:7070/aws" \
    -e AWS_ENDPOINT_URL_S3="http://$n:7070" -e GALEXIE_DESTINATION=box \
    -e AWS_ACCESS_KEY_ID=test-key -e AWS_SECRET_ACCESS_KEY=test-secret --entrypoint /bin/bash "$galexie" "$@"
}

# 210 ledgers in S3 across a partition boundary, and Galexie's manifest, which
# sorts before every ledger.
in_image -s << 'EOF'
set -euo pipefail
s3() { curl -sS --fail-with-body --retry 20 --retry-connrefused --retry-delay 1 --aws-sigv4 "aws:amz:$AWS_REGION:s3" -u test-key:test-secret "$@"; }
for bucket in aws box empty; do
  s3 -X PUT -d "<CreateBucketConfiguration><LocationConstraint>$AWS_REGION</LocationConstraint></CreateBucketConfiguration>" \
    "$AWS_ENDPOINT_URL_S3/$bucket"
done
s3 -X PUT --data-binary '{}' "$S3_URL/.config.json"
for l in $(seq 63891 64100); do
  p=$((l / 64000 * 64000))
  key=$(printf '%08X--%d-%d/%08X--%d.xdr.zst' $((0xFFFFFFFF - p)) $p $((p + 63999)) $((0xFFFFFFFF - l)) $l)
  s3 -X PUT --data-binary "ledger $l" "$S3_URL/$key"
done
EOF
# The newest with metadata, as Galexie's own files have it. Two such names, one
# the start of the other, are what the image's curl 8.5 cannot sign for
# versitygw (403; fixed in 8.10), so a newer curl puts them there.
docker run --rm --network "$n" curlimages/curl:8.11.1 -sS --fail-with-body \
  --aws-sigv4 "aws:amz:$region:s3" -u test-key:test-secret -X PUT --data-binary 'ledger 64100' \
  -H 'x-amz-meta-end-ledger: 64100' -H 'x-amz-meta-end-ledger-close-time: 1766400000' \
  "http://$n:7070/aws/FFFF05FF--64000-127999/FFFF059B--64100.xdr.zst"

out=$(in_image /seed to-box)
case $out in "to-box: copied 200, already there 0, newest "*"--64100.xdr.zst") ;; *) fail "first copy: $out" ;; esac
out=$(in_image /seed to-box)
case $out in "to-box: copied 0, already there 200, "*) ;; *) fail "second copy: $out" ;; esac

# The newest 200 and no more, and whole.
in_image -s << 'EOF' || fail 'what is in the box store'
set -euo pipefail
box() { curl -sS --fail-with-body --aws-sigv4 "aws:amz:$AWS_REGION:s3" -u test-key:test-secret "$@"; }
box "$AWS_ENDPOINT_URL_S3/box?list-type=2" | grep -oE -- '--[0-9]+\.xdr' | tr -dc '0-9\n' | sort -n > /dev/shm/l
diff /dev/shm/l <(seq 63901 64100)
key=FFFF05FF--64000-127999/FFFF059B--64100.xdr.zst
[ "$(box "$AWS_ENDPOINT_URL_S3/box/$key")" = 'ledger 64100' ]
# For the way back: the box store is three ledgers ahead.
for l in 64101 64102 64103; do
  box -X PUT --data-binary "ledger $l" "$AWS_ENDPOINT_URL_S3/box/FFFF05FF--64000-127999/$(printf %08X $((0xFFFFFFFF - l)))--$l.xdr.zst"
done
EOF

# The rollback, with versitygw's side read from the disk.
out=$(box_dir=box in_image /seed to-s3)
case $out in "to-s3: copied 3, already there 197, newest "*"--64103.xdr.zst") ;; *) fail "way back: $out" ;; esac

# Nothing to copy, a refused key: an error, not an empty success.
! out=$(box_dir=empty in_image /seed to-s3 2>&1) || fail "empty store: $out"
sed -i.bak 's/test-secret/wrong/' "$t/credential-process"
! out=$(in_image /seed to-box 2>&1) || fail "wrong key: $out"
case $out in *"list S3: HTTP 403"*) ;; *) fail "wrong key: $out" ;; esac
echo 'galexie-seed: ok'
