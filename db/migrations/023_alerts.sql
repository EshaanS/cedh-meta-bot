-- Failure alerts: what the operator is told (ops_alerts, so each alert goes out at most once a day) and what a
-- server's admins are told by /region show (the outcome of the last post to the server).
-- Additive: one new table and two new columns, nothing else changes.

-- Alerts already sent to the operator's private Discord channel (OPS_WEBHOOK_URL), one row per alert and day.
-- A run inserts the row before it sends, so two runs at once send an alert once; a send that fails deletes the
-- row again so the next run can retry. The key names the kind of alert and the month or error code it is about
-- (e.g. 'post_failed:2026-10:missing_permissions'), never a server id, a name or anything a user typed. Rows
-- older than 90 days are deleted by the cron.
create table ops_alerts (
  alert_key text not null check (alert_key ~ '^[a-z_]+(:[a-z0-9_-]+)*$' and length(alert_key) <= 100),
  day       date not null,
  sent_at   timestamptz not null default now(),
  primary key (alert_key, day)
);

-- The outcome of the last report the cron posted (or tried to post) to a server. last_post_at is the time of
-- the last successful post. last_post_error is the kind of error of the last attempt when it failed, as a code
-- name, never Discord's message, and last_post_error_at when that was: a server whose post failed is tried again
-- the next day, not in every round of the posting loop. Both are cleared by a successful post and by
-- /channel set.
alter table guild_configs
  add column last_post_at timestamptz,
  add column last_post_error text check (last_post_error in ('missing_permissions', 'missing_access', 'channel_gone', 'rate_limited', 'discord_error')),
  add column last_post_error_at timestamptz,
  add constraint guild_configs_post_error_time check ((last_post_error is null) = (last_post_error_at is null));

-- Row-level security and the roles (migration 021 explains the pattern). On Supabase the ensure_rls event
-- trigger has already enabled it; this makes a local database the same.
alter table ops_alerts enable row level security;

-- The app (the cron) records alerts and deletes old or unsent ones. It never changes a row. The ingest role has
-- no right on the table. guild_configs needs nothing new: the app's grant and policies cover every column.
grant select, insert, delete on ops_alerts to field_report_app;
create policy app_select on ops_alerts for select to field_report_app using (true);
create policy app_insert on ops_alerts for insert to field_report_app with check (true);
create policy app_delete on ops_alerts for delete to field_report_app using (true);
