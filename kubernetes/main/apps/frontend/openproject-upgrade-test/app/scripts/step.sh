#!/bin/bash
# The steps of the rehearsal, one container each:  step.sh old | new | web
# The output of OpenProject goes to a file in the pod, because it can hold tracker contents.
# Only counts, times, names of tables, migrations and error classes are printed.
set -o pipefail
here=/scripts
# Only for this container. No live session or token is used, so the live key is not needed.
SECRET_KEY_BASE="$(od -An -N64 -tx1 /dev/urandom | tr -d ' \n')"
export SECRET_KEY_BASE

say() { echo "$(date -u +%H:%M:%SZ) $*"; }

stop_here() {
  say "FAILED: $1"
  sed -nE 's/^== ([0-9]+) ([A-Za-z0-9]+): migrating.*/last migration started: \1 \2/p' /work/seeder-*.log 2>/dev/null | tail -1
  echo "error classes in the log:"
  grep -hoE '\b[A-Z][A-Za-z]+(::[A-Z][A-Za-z]+)*(Error|Exception|Invalid|Unconvertible|NotUnique|Violation|Canceled)\b' /work/*.log | sort | uniq -c | sort -rn | head -12
  say "the pod stays 20 minutes, so that the log can be read inside it"
  for _ in $(seq 1 240); do [ -e /work/stop ] && break; sleep 5; done
  exit 1
}

sql() { PGOPTIONS='-c default_transaction_read_only=on' psql "$DATABASE_URL" -XAt -F ' ' -v ON_ERROR_STOP=1 "$@"; }

# CloudNativePG sets cluster_name to the name of the Cluster object.
only_the_copy() {
  name="$(sql -c 'show cluster_name')" || stop_here "no connection to the copy"
  [ "$name" = "$COPY_NAME" ] || stop_here "this database is not the copy"
}

counts() {
  sql -f "$here/count_rows.sql" | LC_ALL=C sort > "/work/rows-$1" &&
    sql -c 'select version from schema_migrations' | LC_ALL=C sort > "/work/migrations-$1" || stop_here "row counts"
}

compare_counts() {
  echo "rows per table, $1 -> $2 (only what changed)"
  LC_ALL=C join -a1 -a2 -e absent -o 0,1.2,2.2 "/work/rows-$1" "/work/rows-$2" | awk '$2 != $3 {print "  " $1 ": " $2 " -> " $3; n++} END {print "  tables changed: " n+0 ", unchanged: " NR-n}'
}

seeder() {
  begin=$SECONDS
  # Started the same way as in the live app: the script stops at the first error only then.
  /app/docker/prod/seeder > "/work/seeder-$1.log" 2>&1 || stop_here "database steps of $1"
  say "database steps of $1 done in $((SECONDS - begin)) seconds"
}

ruby_check() {
  file="$1"; shift
  bundle exec rails runner "$here/$file" "$@" > "/work/$file-$1.log" 2>&1
  code=$?
  sed -n 's/^@@ //p' "/work/$file-$1.log"
  [ $code = 0 ] || stop_here "$file $1"
}

# With the page cache, so more than the processes really need.
peak() { echo "peak memory of this container: $(($(cat /sys/fs/cgroup/memory.peak) / 1048576)) MiB"; }

case "$1" in
old)
  only_the_copy
  counts restored
  echo "tables: $(wc -l < /work/rows-restored), rows: $(awk '{s += $2} END {print s}' /work/rows-restored), migrations: $(wc -l < /work/migrations-restored)"
  seeder 17
  counts 17
  compare_counts restored 17
  ruby_check api_check.rb 17
  ruby_check place_fields.rb list
  if [ "$FORMS" = repaired-first ]; then
    ruby_check place_fields.rb place
    ruby_check api_check.rb 17-repaired 17
  fi
  counts 17
  say "17 reads the copy"
  ;;
new)
  only_the_copy
  seeder 18
  peak
  counts 18
  compare_counts 17 18
  echo "migrations applied:"
  sed -nE 's/^== ([0-9]+) ([A-Za-z0-9]+): migrated \(([0-9.]+s)\).*/  \1 \2 \3/p' /work/seeder-18.log
  echo "  new in schema_migrations: $(comm -13 /work/migrations-17 /work/migrations-18 | wc -l), gone: $(comm -23 /work/migrations-17 /work/migrations-18 | wc -l)"
  echo "fields the form step switched off:"
  grep -oE 'form_configurations #[0-9]+: custom_field_[0-9]+ was active but in no group' /work/seeder-18.log | sed 's/^/  /' || echo "  none"
  ruby_check api_check.rb 18 17
  ruby_check place_fields.rb place
  ruby_check api_check.rb 18-repaired 17
  ruby_check api_check.rb writes
  say "18 reads and writes the copy"
  ;;
web)
  only_the_copy
  begin=$SECONDS
  bash /app/docker/prod/web > /work/web.log 2>&1 &
  web=$!
  code() { curl -s -o /dev/null -m 20 -w '%{http_code}' -H "Host: $OPENPROJECT_HOST__NAME" -H 'X-Forwarded-Proto: https' "http://127.0.0.1:8080$1"; }
  for _ in $(seq 1 80); do [ "$(code /health_checks/web)" = 200 ] && up=yes && break; sleep 5; done
  [ "$up" = yes ] || stop_here "the web process of 18 did not become healthy"
  say "web process of 18 healthy after $((SECONDS - begin)) seconds"
  echo "/health_checks/web: $(code /health_checks/web)"
  echo "/health_checks/database: $(code /health_checks/database)"
  echo "/login: $(code /login)"
  echo "/api/v3/work_packages without a login (must be 401): $(code /api/v3/work_packages)"
  peak
  say "DONE. The web process stays for 20 minutes, or until /work/stop exists."
  for _ in $(seq 1 240); do [ -e /work/stop ] && break; sleep 5; done
  kill "$web"; wait
  say "stopped"
  ;;
*) exit 2 ;;
esac
