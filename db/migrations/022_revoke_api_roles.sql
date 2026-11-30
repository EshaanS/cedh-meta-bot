-- Supabase gives its Data API roles (anon, authenticated, service_role) every privilege on every table, view,
-- sequence and function in the public schema, and sets default privileges so that each new object gets the
-- same. Observed November 2026 on this project: all three held select, insert, update, delete, truncate,
-- references and trigger on all 21 tables and views. anon and authenticated were stopped only by row-level
-- security having no policies; service_role bypasses row-level security. The Data API is disabled, so none
-- of them is reachable, but nothing here uses them either: this takes the privileges away and stops new
-- objects from getting them.
--
-- This is its own migration, after the roles in 021, because it touches roles Supabase manages. If it fails
-- there, 020 and 021 are already applied and the role setup is unaffected. Where the roles do not exist (a
-- local database), it does nothing.
--
-- Not changed: execute on functions stays with PUBLIC (Postgres's default), so these roles can still call a
-- function, which gives them nothing without the tables. Default privileges set for objects created by
-- supabase_admin are Supabase's own and cannot be changed by the owner; every object here is created by the
-- owner, whose defaults this does change.

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all privileges on all tables in schema public from %I', r);
      execute format('revoke all privileges on all sequences in schema public from %I', r);
      execute format('revoke all privileges on all functions in schema public from %I', r);
      execute format('alter default privileges in schema public revoke all privileges on tables from %I', r);
      execute format('alter default privileges in schema public revoke all privileges on sequences from %I', r);
      execute format('alter default privileges in schema public revoke all privileges on functions from %I', r);
    end if;
  end loop;
end
$$;
