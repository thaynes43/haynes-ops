#!/bin/bash
# First container of the test pod. It has no database password. No OpenProject process
# starts before it ends well, because it is an init container.
#
#   gate.sh          waits for the copy, checks that the pod is closed, then waits for "go"
#   gate.sh go H:P.. run by the operator of the rehearsal in this same container
#                    (kubectl exec): tries each address, and gives "go" only if every
#                    single one is refused. Give it the live database, among others.
set -eo pipefail

fail() { echo "GATE FAILED: $*"; exit 1; }
opens() { timeout 5 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" 2>/dev/null; }

if [ "$1" = go ]; then
  shift
  [ $# -ge 2 ] || fail "give at least the live database and one address outside"
  opens "$COPY_HOST" 5432 || fail "the copy does not answer, so a refusal would prove nothing"
  echo "copy: open, as it must be"
  for target in "$@"; do
    opens "$(echo "$target" | cut -d: -f1)" "$(echo "$target" | cut -d: -f2)" && fail "a forbidden address is OPEN"
    echo "forbidden address: closed"
  done
  touch /work/go
  echo "GO given: $# forbidden addresses closed"
  exit 0
fi

[ -z "$DATABASE_URL$DB_PASSWORD" ] || fail "this container must not have database access"
echo "waiting for the copy"
for _ in $(seq 1 120); do
  pg_isready -q -t 3 -h "$COPY_HOST" && ready=yes && break
  sleep 10
done
[ "$ready" = yes ] || fail "the copy did not become ready in 20 minutes"
echo "copy: ready"

# The policy can need a moment after the start of the pod, so each check may repeat for 2 minutes.
closed() { for _ in $(seq 1 24); do "$@" || return 0; sleep 5; done; return 1; }
for target in 1.1.1.1:443 8.8.8.8:53 10.43.0.1:443; do
  closed opens "$(echo "$target" | cut -d: -f1)" "$(echo "$target" | cut -d: -f2)" || fail "$target is OPEN"
  echo "$target: closed"
done
for name in example.com kubernetes.default.svc.cluster.local; do
  closed getent hosts "$name" >/dev/null || fail "$name resolves"
  echo "$name: no answer from DNS"
done

echo "WAITING FOR GO (90 minutes at most)"
for _ in $(seq 1 1080); do
  [ -e /work/go ] && echo "go" && exit 0
  sleep 5
done
fail "no go in 90 minutes. Nothing was started."
