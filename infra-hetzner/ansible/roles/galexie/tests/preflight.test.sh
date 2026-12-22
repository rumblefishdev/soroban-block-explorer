#!/bin/sh
# Test of tasks/preflight.yml (task 0691) on this machine, with a stand-in for
# docker: which runs may go on, given the Galexie on the box and the inventory.
# Needs only ansible-playbook:
#   sh infra-hetzner/ansible/roles/galexie/tests/preflight.test.sh
set -eu
roles=$(cd "$(dirname "$0")/../.." && pwd)
t=$(mktemp -d "${TMPDIR:-/tmp}/galexie-preflight.XXXXXX")
# `docker inspect` prints $GALEXIE, or finds no container; ClickHouse is away.
cat > "$t/docker" << 'EOF'
#!/bin/sh
[ "$1" = inspect ] && [ -n "$GALEXIE" ] && echo "$GALEXIE"
EOF
chmod 755 "$t/docker"
cat > "$t/play.yml" << 'EOF'
- hosts: localhost
  connection: local
  gather_facts: false
  tasks:
    - ansible.builtin.import_role: { name: galexie, tasks_from: preflight }
EOF

# try <passes | part of the message> <the container> <the run's -e>
try() {
  if out=$(GALEXIE=$2 PATH="$t:$PATH" ANSIBLE_ROLES_PATH=$roles ansible-playbook -i localhost, "$t/play.yml" \
    -e versitygw_bucket=none -e "$3" 2>&1); then out=passes; fi
  case $out in
    *"$1"*) echo "ok: '$2', $3: $1" ;;
    *) echo "FAIL: '$2', $3: expected: $1, got: $out" >&2; exit 1 ;;
  esac
}
differs='but your inventory.ini says' unseeded='does not hold the indexer'

# A laptop that missed the switch, or the rollback: never, running or stopped.
try "$differs" 'running box' galexie_box_store=false
try "$differs" 'exited box' galexie_box_store=false
try "$differs" running galexie_box_store=true
try "$differs" exited galexie_box_store=true
# A move: only of a stopped Galexie, and onto a store with the newest ledger.
try "$differs" 'running box' 'galexie_box_store=false galexie_move=true'
try passes 'exited box' 'galexie_box_store=false galexie_move=true'
try "$unseeded" exited 'galexie_box_store=true galexie_move=true'
# No move.
try passes 'running box' galexie_box_store=true
try passes running galexie_box_store=false
try passes exited galexie_box_store=false
# A rebuilt box: no Galexie yet, and an empty store.
try "$unseeded" '' galexie_box_store=true
try passes '' 'galexie_box_store=true galexie_new_store=true'
echo 'preflight: ok'
