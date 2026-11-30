-- Two least-privilege logins, so that neither the web app nor the scheduled refresh uses the owner's:
--   field_report_app     the Vercel app: interactions, the cron, the stats behind a post
--   field_report_ingest  the GitHub workflow: npm run refresh and its steps
-- The owner login (the role that runs migrations) stays for local scripts only: migrate, optout, blocklist,
-- report, places, quality.
--
-- No password is set here. A role without a password cannot log in with one; the owner sets each password by
-- hand (docs/deploy.md), so no secret is ever in the repository.
--
-- Row-level security. On Supabase every table has it enabled with no policies, so a role other than the owner
-- sees no rows until a policy says otherwise. This migration enables it on every table (a no-op on Supabase,
-- and it makes a local database behave the same), and gives each role one policy per table and command it
-- needs. A grant alone is not enough and a policy alone is not enough: both must be present. A table added
-- later has neither, so both roles get nothing from it until someone decides (scripts/lib/db-access.ts lists
-- the decision for every table, and a test compares it with the database).
--
-- Why policies and not BYPASSRLS on the roles: `regions` holds standard regions and servers' custom regions
-- in one table. The app may write only custom rows and the ingest role may see and write only standard rows,
-- which a grant cannot express.
--
-- Views and functions. The five views read their tables with the owner's rights, so a role needs select on
-- the view only: the app can read names through player_names (which hides opted-out players) without any
-- right on players or player_optouts. No function is security definer, so a function reads tables with the
-- caller's rights; that is why the app has select on tournaments, entries and event_winners. Execute on
-- functions is left with PUBLIC: a function gives nothing without the tables behind it.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'field_report_app') then
    create role field_report_app login;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'field_report_ingest') then
    create role field_report_ingest login;
  end if;
end
$$;

-- The app's queries are short (the slowest post query measured takes about 5 seconds). A statement that runs
-- longer than this is stopped. The ingest role has no limit: a backfill legitimately runs long statements.
alter role field_report_app set statement_timeout = '20s';

grant usage on schema public to field_report_app, field_report_ingest;

-- Row-level security on every table in the schema, including ones this migration grants nothing on.
do $$
declare
  t regclass;
begin
  for t in
    select c.oid::regclass from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  loop
    execute format('alter table %s enable row level security', t);
  end loop;
end
$$;

-- ---------- field_report_app ----------

-- Server settings, cooldowns and the places of custom regions: the app's own data.
grant select, insert, update, delete on guild_configs to field_report_app;
create policy app_select on guild_configs for select to field_report_app using (true);
create policy app_insert on guild_configs for insert to field_report_app with check (true);
create policy app_update on guild_configs for update to field_report_app using (true) with check (true);
create policy app_delete on guild_configs for delete to field_report_app using (true);

grant select, insert, update, delete on guild_cooldowns to field_report_app;
create policy app_select on guild_cooldowns for select to field_report_app using (true);
create policy app_insert on guild_cooldowns for insert to field_report_app with check (true);
create policy app_update on guild_cooldowns for update to field_report_app using (true) with check (true);
create policy app_delete on guild_cooldowns for delete to field_report_app using (true);

grant select, insert, delete on region_places to field_report_app;
create policy app_select on region_places for select to field_report_app using (true);
create policy app_insert on region_places for insert to field_report_app with check (true);
create policy app_delete on region_places for delete to field_report_app using (true);

-- Regions: the app reads every region and creates and deletes custom ones (rows with an owner). It can never
-- insert, change or delete a standard region.
grant select, insert, delete on regions to field_report_app;
create policy app_select on regions for select to field_report_app using (true);
create policy app_insert on regions for insert to field_report_app with check (owner_guild_id is not null);
create policy app_delete on regions for delete to field_report_app using (owner_guild_id is not null);

-- Read only: the blocklist, the refresh record, and what the stats and the autocomplete lists read.
grant select on guild_blocklist to field_report_app;
create policy app_select on guild_blocklist for select to field_report_app using (true);
grant select on refresh_runs to field_report_app;
create policy app_select on refresh_runs for select to field_report_app using (true);
grant select on tournaments to field_report_app;
create policy app_select on tournaments for select to field_report_app using (true);
grant select on entries to field_report_app;
create policy app_select on entries for select to field_report_app using (true);
grant select on event_winners to field_report_app;
create policy app_select on event_winners for select to field_report_app using (true);
grant select on region_members to field_report_app;
create policy app_select on region_members for select to field_report_app using (true);
grant select on pair_commanders to field_report_app;
create policy app_select on pair_commanders for select to field_report_app using (true);
grant select on commander_colors to field_report_app;
create policy app_select on commander_colors for select to field_report_app using (true);
grant select on populated_places to field_report_app;
create policy app_select on populated_places for select to field_report_app using (true);

-- The views the stat functions read. No right on players, player_optouts, ingest_log, series_overrides or
-- schema_migrations.
grant select on qualifying_entries, qualifying_player_events, tournament_results, event_winner_players, player_names to field_report_app;

-- ---------- field_report_ingest ----------

-- backfill, classify, geocode: tournaments and entries.
grant select, insert, update on tournaments to field_report_ingest;
create policy ingest_select on tournaments for select to field_report_ingest using (true);
create policy ingest_insert on tournaments for insert to field_report_ingest with check (true);
create policy ingest_update on tournaments for update to field_report_ingest using (true) with check (true);

grant select, insert, update, delete on entries to field_report_ingest;
create policy ingest_select on entries for select to field_report_ingest using (true);
create policy ingest_insert on entries for insert to field_report_ingest with check (true);
create policy ingest_update on entries for update to field_report_ingest using (true) with check (true);
create policy ingest_delete on entries for delete to field_report_ingest using (true);

-- backfill and standings: player ids and names (written, and blanked for opted-out players), and the opt-out
-- list (read only, to know whose name to blank).
grant select, insert, update on players to field_report_ingest;
create policy ingest_select on players for select to field_report_ingest using (true);
create policy ingest_insert on players for insert to field_report_ingest with check (true);
create policy ingest_update on players for update to field_report_ingest using (true) with check (true);
grant select on player_optouts to field_report_ingest;
create policy ingest_select on player_optouts for select to field_report_ingest using (true);

grant select, insert, update on ingest_log to field_report_ingest;
create policy ingest_select on ingest_log for select to field_report_ingest using (true);
create policy ingest_insert on ingest_log for insert to field_report_ingest with check (true);
create policy ingest_update on ingest_log for update to field_report_ingest using (true) with check (true);

-- classify.
grant select on series_overrides to field_report_ingest;
create policy ingest_select on series_overrides for select to field_report_ingest using (true);

-- regions: standard regions and their members only. Rows with an owner (a server's custom region) are
-- invisible to this role and cannot be written by it.
grant select, insert, update on regions to field_report_ingest;
create policy ingest_select on regions for select to field_report_ingest using (owner_guild_id is null);
create policy ingest_insert on regions for insert to field_report_ingest with check (owner_guild_id is null);
create policy ingest_update on regions for update to field_report_ingest using (owner_guild_id is null) with check (owner_guild_id is null);
grant select, insert on region_members to field_report_ingest;
create policy ingest_select on region_members for select to field_report_ingest using (true);
create policy ingest_insert on region_members for insert to field_report_ingest with check (true);

-- standings.
grant select, insert, update on event_winners to field_report_ingest;
create policy ingest_select on event_winners for select to field_report_ingest using (true);
create policy ingest_insert on event_winners for insert to field_report_ingest with check (true);
create policy ingest_update on event_winners for update to field_report_ingest using (true) with check (true);

-- pair-commanders and color-identity: each replaces its list.
grant select, insert, update, delete on pair_commanders to field_report_ingest;
create policy ingest_select on pair_commanders for select to field_report_ingest using (true);
create policy ingest_insert on pair_commanders for insert to field_report_ingest with check (true);
create policy ingest_update on pair_commanders for update to field_report_ingest using (true) with check (true);
create policy ingest_delete on pair_commanders for delete to field_report_ingest using (true);
grant select, insert, update, delete on commander_colors to field_report_ingest;
create policy ingest_select on commander_colors for select to field_report_ingest using (true);
create policy ingest_insert on commander_colors for insert to field_report_ingest with check (true);
create policy ingest_update on commander_colors for update to field_report_ingest using (true) with check (true);
create policy ingest_delete on commander_colors for delete to field_report_ingest using (true);

-- The refresh runner's record of each run.
grant select, insert, update on refresh_runs to field_report_ingest;
create policy ingest_select on refresh_runs for select to field_report_ingest using (true);
create policy ingest_insert on refresh_runs for insert to field_report_ingest with check (true);
create policy ingest_update on refresh_runs for update to field_report_ingest using (true) with check (true);

-- No right on guild_configs, guild_cooldowns, guild_blocklist, region_places, populated_places,
-- schema_migrations or any view.
