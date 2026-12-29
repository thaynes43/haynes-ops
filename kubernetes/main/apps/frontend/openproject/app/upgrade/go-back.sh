#!/bin/bash
# OP1584. The way back, with the image of OpenProject 17.9.12. Used only by the way-back PR,
# which sets GO_BACK_TO to the name of one dump. All that was written since that dump is lost.
#
# It works once for each dump. At every later start the database is at 17, and this does nothing.
. "$(dirname "$0")/common.sh"

wait_for_database
if is_new; then say "new installation"; exit 0; fi
read_steps
if ! database_is_newer; then say "the database fits this image. Nothing to do here."; exit 0; fi
name="$(printenv GO_BACK_TO || true)"
[ -n "$name" ] || stop "the database is newer than this image. Nothing was changed."
[ -s "$dumps/$name.dump" ] || stop "there is no dump $name. Nothing was changed."
[ ! -e "$dumps/$name.went-back" ] || stop "the way back to $name was used before. Nothing was changed."
nobody_else

keep_dump "$(date -u +%Y%m%dT%H%M%SZ)-after-18"
echo 'drop schema public cascade; create schema public;' > /tmp/go-back.sql
pg_restore --no-owner -f - "$dumps/$name.dump" >> /tmp/go-back.sql
say "going back to $name"
sql -c "select 'lost: ' || count(*) || ' changes, of the items ' || coalesce(string_agg(distinct journable_id::text, ' '), 'none')
  from journals where journable_type = 'WorkPackage' and created_at > to_timestamp($(stat -c %Y "$dumps/$name.dump"))"

# One transaction: the database is either all old or unchanged.
sql --single-transaction -f /tmp/go-back.sql > /dev/null 2> /tmp/go-back.log || stop "going back failed. The database is unchanged."
touch "$dumps/$name.went-back"
rm /tmp/go-back.sql
[ "$(values)" = "$(cat "$dumps/$name.values")" ] || stop "a value is not as before the upgrade"
say "the database is back at $name, all values as before the upgrade"
