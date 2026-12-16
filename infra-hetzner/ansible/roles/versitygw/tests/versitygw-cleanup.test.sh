#!/bin/sh
# Test of files/versitygw-cleanup (task 0690). Needs GNU touch:
#   sh infra-hetzner/ansible/roles/versitygw/tests/versitygw-cleanup.test.sh [scratch-dir]
# Each case gets its own store under a fresh temp dir (in scratch-dir when
# given, else under $TMPDIR); the dir is left behind for inspection.
set -eu
cleanup="$(cd "$(dirname "$0")/../files" && pwd)/versitygw-cleanup"
root="$(mktemp -d "${1:-${TMPDIR:-/tmp}}/versitygw-cleanup.XXXXXX")"
fail() { echo "FAIL: $1 (in $root)" >&2; exit 1; }

# key <ledger>: Galexie's object key, 64000 ledgers a partition.
key() {
  p=$(($1 / 64000 * 64000))
  printf '%08X--%d-%d/%08X--%d.xdr.zst' $((4294967295 - p)) "$p" $((p + 63999)) $((4294967295 - $1)) "$1"
}
# put <store> <ledger> <age>: a ledger file last written <age> ago.
put() {
  mkdir -p "$(dirname "$1/$(key "$2")")"
  touch -d "$3 ago" "$1/$(key "$2")"
}

# Old partition removed with its files; current file, Galexie's .config.json
# and versitygw's .sgwtmp stay.
s="$root/old-and-current"
put "$s" 100 '20 days'
put "$s" 101 '20 days'
put "$s" 64000 '1 day'
mkdir -p "$s/.sgwtmp"
touch -d '20 days ago' "$s/.config.json"
bash "$cleanup" "$s" 14 >/dev/null
[ ! -e "$s/$(dirname "$(key 100)")" ] || fail 'old files and their empty partition stay'
[ -e "$s/$(key 64000)" ] || fail 'a current file was removed'
[ -e "$s/.config.json" ] || fail '.config.json was removed'
[ -d "$s/.sgwtmp" ] || fail "versitygw's .sgwtmp was removed"

# A stalled writer whose highest ledger is not the last file written (a
# lower one came later, as in a restore): the highest ledger stays.
s="$root/stalled"
put "$s" 101 '30 days'
put "$s" 100 '20 days'
bash "$cleanup" "$s" 14 >/dev/null
[ -e "$s/$(key 101)" ] || fail 'the highest ledger was removed'
[ ! -e "$s/$(key 100)" ] || fail 'an old file stays beside the highest ledger'

# An empty store is no error and still writes its line.
s="$root/empty"
mkdir -p "$s"
[ -n "$(bash "$cleanup" "$s" 14)" ] || fail 'an empty store writes no line'

# A missing store is an error, not an empty store.
if bash "$cleanup" "$root/missing" 14 2>/dev/null; then fail 'a missing store passes'; fi

echo "versitygw-cleanup: ok (stores kept in $root)"
