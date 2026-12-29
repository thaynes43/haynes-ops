#!/bin/bash
# OP1584. Init container migrate-seed, with the image of OpenProject 18.
#
# The first time it checks the dump and all values, runs the database steps and checks the
# result. If it is killed half-way, the next start goes on with the next step: a step and its
# entry in schema_migrations are one transaction. If a step fails, it stops, the web process
# stays down and the dump is not touched. It never goes back by itself.
. "$(dirname "$0")/common.sh"

wait_for_database
if is_new; then exec /app/docker/prod/seeder; fi
read_steps
if database_is_newer; then stop "the database is newer than this image. Nothing was changed."; fi

name="$(cat "$dumps/before-18" 2>/dev/null || true)"
if [ -n "$name" ] && [ ! -e "$dumps/$name.upgraded" ]; then
  first=yes
  nobody_else
  [ -s "$dumps/$name.dump" ] || stop "the dump $name is missing"
  if cmp -s /tmp/in-database "$dumps/$name.steps"; then
    say "the database is as the dump $name"
  else
    say "going on with an upgrade that ended half-way, $(LC_ALL=C comm -23 /tmp/in-image /tmp/in-database | wc -l) steps to go"
  fi
  [ "$(values)" = "$(cat "$dumps/$name.values")" ] || stop "a value is not as before the upgrade"
elif has_forms_of_17; then
  stop "no dump from before the upgrade"
fi

/app/docker/prod/seeder
say "database steps and seed done"

if [ "$first" = yes ]; then
  [ "$(values)" = "$(cat "$dumps/$name.values")" ] || stop "a value is not as before the upgrade"
  say "no value changed"
  while read -r variant field; do
    [ "$(sql -c "select count(*) from type_variants v join form_configuration_attributes a
           on a.form_configuration_id = v.form_configuration_id
         where v.id = $variant and a.custom_field_id = $field and a.form_configuration_group_id is not null")" -gt 0 ] ||
      stop "field $field is on no form of variant $variant"
  done < "$dumps/$name.fields"
  say "all $(wc -l < "$dumps/$name.fields") active fields are on their forms"
  # Two steps make an index outside a transaction. A kill there leaves it unusable.
  for index in $(sql -c 'select indexrelid::regclass from pg_index where not indisvalid'); do
    sql -c "reindex index $index"
    say "index $index made again"
  done
  touch "$dumps/$name.upgraded"
fi
say "ready for the web process"
