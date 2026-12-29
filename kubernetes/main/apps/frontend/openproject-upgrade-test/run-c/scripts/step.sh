#!/bin/bash
# The steps of run c, one container each. They run the scripts of the live procedure
# (common.sh, before-upgrade.sh, upgrade.sh, go-back.sh, place_fields.rb) and check them.
#
# First pod:
#   before        17  reads the copy through the API as it was restored
#   prepare       17  before-upgrade.sh, with another connection as the old worker
#   killed-early  18  upgrade.sh, killed before the first step that cannot be undone
#   start-again   17  before-upgrade.sh once more, as when a pod starts again
#   killed-late   18  upgrade.sh, killed after that step, in the middle of another one
# Second pod, on another node with the same volume:
#   take-over     17  before-upgrade.sh, as when the pod moved after the kill
#   finish        18  upgrade.sh ends the upgrade
#   second-17/18      both once more, as at any later start. Then test writes.
#   back          17  go-back.sh: refused without a name and with a wrong one, then for real
#   back-again    17  go-back.sh once more, then the web process of 17
#   retry-17/18       a second upgrade after the way back, not disturbed, then the web of 18
#
# The output of OpenProject goes to a file on the test volume, because it can hold tracker
# contents. Only counts, times, item numbers and names of tables, steps and errors are printed.
set -o pipefail
here=/scripts
dumps=/var/openproject/assets/database-dumps
work=/var/openproject/assets/rehearsal
export WORK=$work
umask 077
mkdir -p "$work" "$dumps"
# Only for this container. No live session or token is used, so the live key is not needed.
SECRET_KEY_BASE="$(od -An -N64 -tx1 /dev/urandom | tr -d ' \n')"
export SECRET_KEY_BASE

say() { echo "$(date -u +%H:%M:%SZ) $*"; }

stop_here() {
  say "FAILED: $1"
  touch "$work/failed"
  echo "errors in the logs:"
  grep -hoE '\b[A-Z][A-Za-z]+(::[A-Z][A-Za-z]+)*(Error|Exception|Invalid|NotUnique|Violation|Canceled)\b' "$work"/*.log | sort | uniq -c | sort -rn | head -12
  say "the pod stays 20 minutes, so that the logs can be read inside it"
  for _ in $(seq 1 240); do [ -e /tmp/stop ] && break; sleep 5; done
  exit 1
}

sql() { PGOPTIONS='-c default_transaction_read_only=on' psql "$DATABASE_URL" -XAt -F ' ' -v ON_ERROR_STOP=1 "$@"; }

# One line for each table: its name, the number of rows and a checksum over all its rows.
digest() {
  sql -f "$here/digest_rows.sql" | LC_ALL=C sort > "$work/rows-$1" || stop_here "checksums"
  say "$1: $(wc -l < "$work/rows-$1") tables, $(sed 's/^[^ ]* //; s/-.*//' "$work/rows-$1" | awk '{s += $1} END {print s}') rows"
}

compare() {
  echo "tables, $1 -> $2 (only what is different)"
  LC_ALL=C join -a1 -a2 -e absent -o 0,1.2,2.2 "$work/rows-$1" "$work/rows-$2" | awk '
    $2 != $3 {split($2, a, "-"); split($3, b, "-"); n++; print "  " $1 ": " a[1] (a[1] == b[1] ? " rows, other contents" : " -> " b[1])}
    END {print "  different: " n + 0 ", exactly equal: " NR - n}'
}

# start NAME SCRIPT: one script of the live procedure. Prints its own lines only.
start() {
  begin=$SECONDS
  bash "$here/$2" > "$work/start-$1.log" 2>&1
  code=$?
  own_lines "$1"
  say "$2 ended with $code after $((SECONDS - begin)) seconds, peak memory $(($(cat /sys/fs/cgroup/memory.peak) / 1048576)) MiB"
  return $code
}
own_lines() { grep -E '^([0-9:]{8}Z |type [0-9]+: |lost: )' "$work/start-$1.log" | sed 's/^/    /'; }

# start_and_kill STEPS SECONDS NAME done|open: kills upgrade.sh when so many steps are done in
# the database. The last word says how the first step that cannot be undone must stand then.
start_and_kill() {
  setsid bash "$here/upgrade.sh" > "$work/start-$3.log" 2>&1 &
  child=$!
  until grep -qE 'the database is as the dump|going on with' "$work/start-$3.log"; do
    kill -0 $child 2>/dev/null || stop_here "upgrade.sh ended by itself"
    sleep 0.2
  done
  until [ "$(sql -c 'select count(*) from schema_migrations')" -ge "$1" ]; do
    kill -0 $child 2>/dev/null || stop_here "upgrade.sh ended by itself"
    sleep 0.05
  done
  sleep "$2"
  kill -KILL -- "-$child" || stop_here "the kill"
  wait $child
  own_lines "$3"
  say "KILLED during: $(grep -oE '^== [0-9]+ [A-Za-z0-9]+: migrating' "$work/start-$3.log" | tail -1 | cut -d' ' -f2,3 | tr -d :)"
  state="$(sql -c "select case count(*) when 1 then 'done' else 'open' end from schema_migrations where version = '20260918125750'")"
  say "steps done: $(sql -c 'select count(*) from schema_migrations') of 353, the first one that cannot be undone (20260918125750): $state"
  [ "$state" = "$4" ] || say "NOT AS PLANNED: this kill was meant for the state \"$4\". The run goes on."
}

dumps_now() { sha256sum "$dumps"/*.dump | sort; }
same_dumps() {
  [ "$(dumps_now)" = "$1" ] || stop_here "a dump was added, changed or removed"
  say "the $(echo "$1" | wc -l) dumps are unchanged"
}
last_dump() { cat "$dumps/before-18"; }

api() {
  bundle exec rails runner "$here/api_check.rb" "$@" > "$work/api-$1.log" 2>&1
  code=$?
  sed -n 's/^@@ //p' "$work/api-$1.log"
  [ $code = 0 ] || stop_here "api_check.rb $1"
}

web() {
  begin=$SECONDS
  bash /app/docker/prod/web > "$work/web-$1.log" 2>&1 &
  web=$!
  code() { curl -s -o /dev/null -m 20 -w '%{http_code}' -H "Host: $OPENPROJECT_HOST__NAME" -H 'X-Forwarded-Proto: https' "http://127.0.0.1:8080$1"; }
  for _ in $(seq 1 80); do [ "$(code /health_checks/web)" = 200 ] && up=yes && break; sleep 5; done
  [ "$up" = yes ] || stop_here "the web process did not become healthy"
  say "web process healthy after $((SECONDS - begin)) seconds"
  echo "/health_checks/database: $(code /health_checks/database)"
  echo "/login: $(code /login)"
  echo "/api/v3/work_packages without a login (must be 401): $(code /api/v3/work_packages)"
  kill "$web"
  wait "$web"
}

if [ "$1" = take-over ]; then
  say "waiting for the first pod"
  for _ in $(seq 1 1080); do
    [ -e "$work/failed" ] && { say "the first pod failed"; exit 1; }
    [ -e "$work/first-pod-ended" ] && ended=yes && break
    sleep 5
  done
  [ "$ended" = yes ] || { say "the first pod did not end in 90 minutes"; exit 1; }
fi

# CloudNativePG sets cluster_name to the name of the Cluster object.
[ "$(sql -c 'show cluster_name')" = "$COPY_NAME" ] || stop_here "this database is not the copy, or it does not answer"
say "step $1, OpenProject $(ls /app/db/migrate /app/modules/*/db/migrate | grep -oE '^[0-9]+' | sort -u | wc -l) steps, node of this pod: $NODE"

case "$1" in
before)
  api before
  ;;
prepare)
  digest at-the-dump
  psql "$DATABASE_URL" -Xqc 'select pg_sleep(30)' > /dev/null 2>&1 &
  sleep 2
  echo "with another connection that does not end in time:"
  WAIT_FOR_OTHERS=6 start refused before-upgrade.sh && stop_here "it did not wait for the other connection"
  [ -z "$(ls "$dumps")" ] || stop_here "it left a file"
  echo "with another connection that ends:"
  start prepare before-upgrade.sh || stop_here "before-upgrade.sh"
  digest prepared
  compare at-the-dump prepared
  api prepared before
  ;;
killed-early)
  dumps_before="$(dumps_now)"
  start_and_kill 262 0 killed-early open
  same_dumps "$dumps_before"
  ;;
start-again | take-over | second-17)
  dumps_before="$(dumps_now)"
  start "$1" before-upgrade.sh || stop_here "before-upgrade.sh"
  same_dumps "$dumps_before"
  ;;
killed-late)
  dumps_before="$(dumps_now)"
  start_and_kill 287 2 killed-late done
  same_dumps "$dumps_before"
  touch "$work/first-pod-ended"
  ;;
finish)
  dumps_before="$(dumps_now)"
  start finish upgrade.sh || stop_here "upgrade.sh"
  same_dumps "$dumps_before"
  digest upgraded
  api upgraded prepared
  ;;
second-18)
  dumps_before="$(dumps_now)"
  start second-18 upgrade.sh || stop_here "upgrade.sh"
  same_dumps "$dumps_before"
  digest second-start
  compare upgraded second-start
  api writes
  ;;
back)
  digest on-18
  echo "without a name:"
  start refused-1 go-back.sh && stop_here "it went back without a name"
  echo "with a wrong name:"
  GO_BACK_TO=20260101T000000Z-before-18 start refused-2 go-back.sh && stop_here "it went back with a wrong name"
  digest after-the-refusals
  compare on-18 after-the-refusals
  echo "with the right name:"
  GO_BACK_TO="$(last_dump)" start back go-back.sh || stop_here "go-back.sh"
  digest back
  compare at-the-dump back
  api back before
  ;;
back-again)
  dumps_before="$(dumps_now)"
  GO_BACK_TO="$(last_dump)" start back-again go-back.sh || stop_here "go-back.sh"
  same_dumps "$dumps_before"
  echo "with a database that looks newer once more:"
  psql "$DATABASE_URL" -Xqc "insert into schema_migrations values ('99999999999999')" || stop_here "insert"
  GO_BACK_TO="$(last_dump)" start refused-3 go-back.sh && stop_here "it went back twice"
  psql "$DATABASE_URL" -Xqc "delete from schema_migrations where version = '99999999999999'" || stop_here "delete"
  same_dumps "$dumps_before"
  begin=$SECONDS
  /app/docker/prod/seeder > "$work/seeder-17.log" 2>&1 || stop_here "the seed of 17"
  say "seed of 17 done after $((SECONDS - begin)) seconds"
  digest back-again
  compare at-the-dump back-again
  web 17
  ;;
retry-17)
  start retry-17 before-upgrade.sh || stop_here "before-upgrade.sh"
  ;;
retry-18)
  dumps_before="$(dumps_now)"
  start retry-18 upgrade.sh || stop_here "upgrade.sh"
  same_dumps "$dumps_before"
  digest upgraded-again
  echo "rows after the upgrade that was killed twice, compared with the one that was not disturbed:"
  for name in upgraded upgraded-again; do sed 's/-.*//' "$work/rows-$name" > "/tmp/$name"; done
  LC_ALL=C join -a1 -a2 -e absent -o 0,1.2,2.2 /tmp/upgraded /tmp/upgraded-again | awk '
    $2 != $3 {n++; print "  " $1 ": " $2 " -> " $3} END {print "  other number of rows: " n + 0 " of " NR " tables"}'
  web 18
  echo "space of the dumps: $(du -sm "$dumps" | cut -f1) MiB, $(ls "$dumps"/*.dump | wc -l) dumps"
  ;;
*) exit 2 ;;
esac
say "step $1 done"
