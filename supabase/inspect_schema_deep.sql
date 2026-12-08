-- OurSpending — deep read-only schema inspection (part 2 of 2).
--
-- Run supabase/inspect_schema.sql first: that covers tables, columns, types,
-- defaults and constraints. This covers everything else that can differ
-- between the live project and a replay of the repository:
--
--   4. RLS policies            7. Triggers
--   5. Grants                  8. Functions and their security configuration
--   6. Indexes                 9. Publications      10. Extensions
--
-- ============================================================
--  WHAT THIS DELIBERATELY DOES NOT RETURN
-- ============================================================
-- * NO function bodies. Section 8 reports each function's md5 instead, which
--   is enough to tell whether production's definition differs from the
--   repository's without printing anything. ensure_gmail_hourly_sync() builds
--   a cron command containing the endpoint and the shared secret; its SOURCE
--   does not contain them, but not printing bodies at all is the safer rule
--   and costs nothing here.
-- * NO cron.job rows. That table's `command` column DOES embed the live
--   secret. It is not touched.
-- * NO vault schema, no auth schema contents, no table data of any kind.
-- * Policy expressions ARE printed. They are access rules, not secrets, and
--   they are already public in this repository's migrations.
--
-- RUN
-- Supabase dashboard -> SQL Editor -> New query -> paste -> Run. Copy the
-- single result column.

with v as (
  select 0 as sec, 0 as ord, '' as grp,
         '===== 0. SERVER =====' as line
  union all
  select 0, 1, '', '  ' || current_setting('server_version')

  -- ---------------------------------------------------------------
  union all select 4, -1, '', E'\n===== 4. RLS POLICIES ====='
  union all
  select 4, 0, c.relname,
    format('  %-28s %-6s %-16s %s%s',
      p.polname,
      case p.polcmd when 'r' then 'SELECT' when 'a' then 'INSERT'
                    when 'w' then 'UPDATE' when 'd' then 'DELETE'
                    else 'ALL' end,
      coalesce((select string_agg(r.rolname, ',' order by r.rolname)
                  from pg_roles r where r.oid = any (p.polroles)), 'PUBLIC'),
      -- Expressions are collapsed to one line: pg_get_expr pretty-prints
      -- subqueries across several lines, which would make this output
      -- impossible to paste or diff.
      coalesce('USING ' || regexp_replace(
        pg_get_expr(p.polqual, p.polrelid), '\s+', ' ', 'g'), ''),
      coalesce(' CHECK ' || regexp_replace(
        pg_get_expr(p.polwithcheck, p.polrelid), '\s+', ' ', 'g'), ''))
  from pg_policy p join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'

  -- ---------------------------------------------------------------
  -- Table-level grants to the three API roles. service_role normally holds
  -- everything; the interesting rows are anon and authenticated.
  union all select 5, -1, '', E'\n===== 5a. TABLE GRANTS (anon / authenticated) ====='
  union all
  select 5, 0, g.table_name,
    format('  %-30s %-14s %s', g.table_name, g.grantee, g.privilege_type)
  from information_schema.role_table_grants g
  where g.table_schema = 'public' and g.grantee in ('anon', 'authenticated')

  -- Column-level grants exist only where a migration narrowed access
  -- deliberately (profiles, households) or withheld columns entirely
  -- (email_import_messages hides raw_text / raw_html). Listing the columns
  -- that ARE granted shows both.
  union all select 6, -1, '', E'\n===== 5b. COLUMN GRANTS (anon / authenticated) ====='
  union all
  select 6, 0, cg.table_name || cg.privilege_type,
    format('  %-26s %-14s %-8s %s', cg.table_name, cg.grantee, cg.privilege_type,
           string_agg(cg.column_name, ', ' order by cg.column_name))
  from information_schema.column_privileges cg
  where cg.table_schema = 'public' and cg.grantee in ('anon', 'authenticated')
    and not exists (
      select 1 from information_schema.role_table_grants tg
       where tg.table_schema = cg.table_schema and tg.table_name = cg.table_name
         and tg.grantee = cg.grantee and tg.privilege_type = cg.privilege_type)
  group by cg.table_name, cg.grantee, cg.privilege_type

  -- ---------------------------------------------------------------
  union all select 7, -1, '', E'\n===== 6. INDEXES ====='
  union all
  select 7, 0, i.tablename, '  ' || i.indexdef
  from pg_indexes i where i.schemaname = 'public'

  -- ---------------------------------------------------------------
  union all select 8, -1, '', E'\n===== 7. TRIGGERS ====='
  union all
  select 8, 0, c.relname,
    format('  %-26s %-24s %s', c.relname, t.tgname,
           regexp_replace(pg_get_triggerdef(t.oid), '\s+', ' ', 'g'))
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and not t.tgisinternal

  -- ---------------------------------------------------------------
  -- Name, signature, security type, pinned search_path and a hash of the
  -- body. No body text.
  union all select 9, -1, '', E'\n===== 8. FUNCTIONS (md5 of body, never the body) ====='
  union all
  select 9, 0, p.proname,
    format('  %-38s %-9s %-16s %-44s %s',
      p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      case when p.prosecdef then 'DEFINER' else 'INVOKER' end,
      case p.provolatile when 'i' then 'IMMUTABLE' when 's' then 'STABLE'
                         else 'VOLATILE' end,
      coalesce(array_to_string(p.proconfig, ' '), '(no search_path pinned)'),
      md5(pg_get_functiondef(p.oid)))
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'

  -- ---------------------------------------------------------------
  union all select 10, -1, '', E'\n===== 9. PUBLICATIONS ====='
  union all
  select 10, 0, pt.pubname || pt.tablename,
    format('  %-22s %s', pt.pubname, pt.tablename)
  from pg_publication_tables pt where pt.schemaname = 'public'

  -- ---------------------------------------------------------------
  union all select 11, -1, '', E'\n===== 10. EXTENSIONS ====='
  union all
  select 11, 0, e.extname,
    format('  %-22s schema=%-12s version=%s',
           e.extname, n.nspname, e.extversion)
  from pg_extension e join pg_namespace n on n.oid = e.extnamespace
)
select line from v order by sec, ord, grp, line;
