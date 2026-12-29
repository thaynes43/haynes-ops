select relname,
       (xpath('/row/c/text()', query_to_xml(format(
         'select count(*) || ''-'' || coalesce(md5(string_agg(md5(t::text), '''' order by md5(t::text))), ''empty'') as c from %I.%I t',
         schemaname, relname), false, true, '')))[1]::text
from pg_stat_user_tables
