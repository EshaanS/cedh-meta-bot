-- Hardening before the bot is opened to every server: a blocklist and per-server cooldowns.
-- Additive: two new tables, nothing else changes.

-- Servers that may not use the bot, whatever the gate says. Managed with scripts/blocklist.ts (owner login).
-- A blocked server is refused in interactions and skipped by the cron. Rows stay when the bot leaves the
-- server, so adding the bot again does not lift a block.
create table guild_blocklist (
  guild_id   text primary key,
  reason     text,
  created_at timestamptz not null default now()
);

-- Per-server rate limits, kept in the database because serverless instances share nothing else. One row per
-- server and action ('preview', 'region_change'): the start of the current window and how often the action
-- was used in it. It records that a server used a command, never who ran it. Rows are deleted with the
-- server's other data (deleteGuildData).
create table guild_cooldowns (
  guild_id     text not null,
  action       text not null,
  window_start timestamptz not null,
  uses         integer not null check (uses >= 1),
  primary key (guild_id, action)
);
