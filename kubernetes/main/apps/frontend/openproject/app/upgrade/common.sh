# Shared by before-upgrade.sh, upgrade.sh and go-back.sh (OP1584). See before-upgrade.sh.
set -eo pipefail
# The dumps hold the contents of the tracker: readable only by the app's own user.
umask 077
dumps=/var/openproject/assets/database-dumps
# The client of the server's version, so that both images can read each other's dumps.
export PATH=/usr/lib/postgresql/17/bin:$PATH

say() { echo "$(date -u +%H:%M:%SZ) $*"; }
stop() { say "STOPPED: $*"; exit 1; }
sql() { psql "$DATABASE_URL" -XqtA -v ON_ERROR_STOP=1 "$@"; }

wait_for_database() {
  until pg_isready -q -d "$DATABASE_URL"; do sleep 2; done
  mkdir -p "$dumps"
}

# A new installation: there is nothing to keep and nothing to check.
is_new() { [ "$(sql -c "select to_regclass('public.schema_migrations') is null")" = t ]; }

# The database steps that are done, and the ones that this image knows.
read_steps() {
  sql -c 'select version from schema_migrations' | LC_ALL=C sort > /tmp/in-database
  ls /app/db/migrate /app/modules/*/db/migrate | grep -oE '^[0-9]+' | LC_ALL=C sort -u > /tmp/in-image
}
database_is_newer() { [ -n "$(LC_ALL=C comm -13 /tmp/in-image /tmp/in-database)" ]; }
# 18 moves the forms out of this column.
has_forms_of_17() {
  forms="$(sql -c "select count(*) from information_schema.columns
               where table_name = 'type_variants' and column_name = 'attribute_groups'")"
  case "$forms" in 1) ;; 0) return 1 ;; *) stop "the database gave no clear answer. Nothing was changed." ;; esac
}

# Nobody else may be connected: no old web process, no worker, no killed earlier try.
# After this nobody can come: the web pod is this pod, and the worker has 0 replicas.
nobody_else() {
  for try in $(seq 1 "$(( $(printenv WAIT_FOR_OTHERS || echo 180) / 2 ))"); do
    others="$(sql -c "select count(*) from pg_stat_activity where datname = current_database()
      and usename = current_user and backend_type = 'client backend' and pid <> pg_backend_pid()")"
    [ "$others" = 0 ] && say "no other connection to the database" && return
    [ "$try" = 1 ] && say "waiting for $others other connections to end"
    sleep 2
  done
  stop "$others other connections to the database"
}

rows_in_database() {
  sql -c "select sum((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I',
    schemaname, relname), false, true, '')))[1]::text::bigint) from pg_stat_user_tables"
}

# keep_dump NAME: writes a dump, then reads all of it again and counts its rows.
keep_dump() {
  pg_dump -Fc -d "$DATABASE_URL" -f "$dumps/$1.part"
  in_dump="$(pg_restore --data-only -f - "$dumps/$1.part" |
    awk '/^COPY .* FROM stdin;$/ {copy = 1; next} /^\\\.$/ {copy = 0} copy {n++} END {print n + 0}')"
  [ "$in_dump" = "$(rows_in_database)" ] || stop "the dump has $in_dump rows, the database another number"
  mv "$dumps/$1.part" "$dumps/$1.dump"
  sync "$dumps/$1.dump"
  say "dump $1 kept and read again: $in_dump rows, $(stat -c %s "$dumps/$1.dump") bytes"
}

# One checksum over all custom field values of all items.
values() {
  sql -c "select count(*) || ' values, checksum ' || md5(string_agg(customized_id || ':' || custom_field_id || ':'
    || md5(coalesce(value, '')), ',' order by id)) from custom_values where customized_type = 'WorkPackage'"
}
