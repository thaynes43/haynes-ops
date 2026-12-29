#!/bin/bash
# OP1584. First init container of the web pod, with the image of OpenProject 17.9.12.
#
# While the database is still at 17:
#   1. waits until nobody else is connected
#   2. keeps a dump under a new name and reads it again
#   3. puts custom fields that are active but on no form onto their form (place_fields.rb)
#   4. checks that no value changed
# At every later start the database is past 17, and this does nothing. So no dump is ever
# replaced, and the repair never runs on an upgraded database.
. "$(dirname "$0")/common.sh"

wait_for_database
if is_new; then say "new installation"; exit 0; fi
read_steps
if ! cmp -s /tmp/in-image /tmp/in-database || ! has_forms_of_17; then
  say "the upgrade was started before. Nothing to do here."
  exit 0
fi
nobody_else
# A start that fails again and again must not fill the volume.
[ "$(find "$dumps" -name '*-before-18.dump' | wc -l)" -lt 10 ] || stop "there are 10 dumps already"

name="$(date -u +%Y%m%dT%H%M%SZ)-before-18"
keep_dump "$name"
cp /tmp/in-database "$dumps/$name.steps"
values > "$dumps/$name.values"
say "$(cat "$dumps/$name.values")"

bundle exec rails runner "$(dirname "$0")/place_fields.rb"
sql -F ' ' -c 'select type_variant_id, custom_field_id from custom_fields_types order by 1, 2' > "$dumps/$name.fields"
[ "$(values)" = "$(cat "$dumps/$name.values")" ] || stop "the repair changed a value"
say "no value changed"

# upgrade.sh starts only with this file, and go-back.sh reads the name from it.
echo "$name" > "$dumps/before-18.part"
mv "$dumps/before-18.part" "$dumps/before-18"
say "ready for the upgrade"
