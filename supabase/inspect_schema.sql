-- Read-only schema inspection. Returns NO row data of any kind.
--
-- PURPOSE
-- Compare the live project against
-- supabase/migrations/00000000000000_base_schema.sql, whose column list was
-- reconstructed from application code rather than from a database dump. Until
-- that comparison is done, the repository is not a trustworthy rebuild target.
--
-- SAFE TO SHARE
-- This reports column names, types, nullability, defaults, constraints and
-- foreign keys for four tables, plus a list of table names. It reads no table
-- contents, no auth data, no Vault secrets and no cron job commands (those
-- embed the sync secret and live in the `cron` schema, which is not touched).
-- Nothing it returns is a credential or a financial record.
--
-- RUN
-- Supabase dashboard -> SQL Editor -> New query -> paste all of this -> Run.
-- Then copy the result column.

with lines as (

  -- 1. Columns of the four tables the base-schema migration defines.
  select 1 as sec, c.table_name as grp, c.ordinal_position as ord,
    format('  %-26s %-26s %-8s %s',
      c.column_name,
      c.data_type
        || case when c.data_type = 'numeric' and c.numeric_precision is not null
                then '(' || c.numeric_precision || ',' || coalesce(c.numeric_scale, 0) || ')'
                else '' end
        || coalesce('(' || c.character_maximum_length || ')', ''),
      case when c.is_nullable = 'YES' then 'NULL' else 'NOT NULL' end,
      coalesce('DEFAULT ' || c.column_default, '')
    ) as line
  from information_schema.columns c
  where c.table_schema = 'public'
    and c.table_name in ('households', 'profiles', 'expenses', 'budgets')

  union all

  -- 2. Constraints, including foreign keys with their ON DELETE action.
  --    pg_get_constraintdef prints the full definition, so CHECK bodies and
  --    ON DELETE / ON UPDATE clauses come through verbatim.
  select 2, rel.relname, 0,
    format('  %-12s %-38s %s',
      case con.contype when 'p' then 'PRIMARY KEY'
                       when 'u' then 'UNIQUE'
                       when 'c' then 'CHECK'
                       when 'f' then 'FOREIGN KEY'
                       else con.contype::text end,
      con.conname,
      pg_get_constraintdef(con.oid))
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  where ns.nspname = 'public'
    and rel.relname in ('households', 'profiles', 'expenses', 'budgets')

  union all

  -- 3. Every table in public, to catch any that no migration creates.
  select 3, '', 0, format('  %-34s rls=%s', c.relname, c.relrowsecurity)
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'
),
headed as (
  select sec, grp, ord, line from lines
  union all
  select distinct sec, grp, -1,
         case when grp = '' then '' else '-- ' || grp end
    from lines
  union all
  select 1, '', -2, '===== 1. BASE TABLE COLUMNS ====='
  union all
  select 2, '', -2, E'\n===== 2. CONSTRAINTS AND FOREIGN KEYS ====='
  union all
  select 3, '', -2, E'\n===== 3. ALL PUBLIC TABLES ====='
)
select line
from headed
-- '' sorts before any table name, so each section's banner leads it.
order by sec, grp, ord, line;
