// What each database role may do with each table and view: the decision record behind migration 021.
//
// Every table in the public schema must be listed here, with an explicit entry for both roles, even when the
// entry is "none". test/roles-db.test.ts fails when a table exists that is not listed, when a listed table
// does not exist, or when the grants and row-level-security policies in the database differ from this file in
// either direction. So a new table cannot ship without someone deciding who may read and write it: add it
// here, and add the matching grants and policies in a migration.
//
// The roles (see db/migrations/021_roles.sql and CLAUDE.md, "Database roles"):
//   app     field_report_app, the Vercel app (interactions, cron, the stats behind a post)
//   ingest  field_report_ingest, the scheduled refresh (npm run refresh and its steps)
// The owner login is not a role here: it owns everything and is for local scripts only.

export const APP_ROLE = "field_report_app";
export const INGEST_ROLE = "field_report_ingest";

/** A command a role may run on a table. */
export type Command = "select" | "insert" | "update" | "delete";
/** The rows a policy lets through: all of them, or only custom regions, or only standard regions. */
export type Rows = "all" | "custom regions" | "standard regions";
/** Commands and the rows each applies to. An empty object is "none". */
export type Access = Partial<Record<Command, Rows>>;

const NONE: Access = {};
const READ: Access = { select: "all" };
const all = (...commands: Command[]): Access => Object.fromEntries(commands.map((c) => [c, "all"])) as Access;

/** The SQL each row rule stands for in a policy (`using` and `with check`). */
export const ROW_RULE: Record<Rows, string> = {
  all: "true",
  "custom regions": "(owner_guild_id IS NOT NULL)",
  "standard regions": "(owner_guild_id IS NULL)",
};

export type TableAccess = { app: Access; ingest: Access; why: string };

export const TABLE_ACCESS: Record<string, TableAccess> = {
  // The app's own data.
  guild_configs: { app: all("select", "insert", "update", "delete"), ingest: NONE, why: "each server's region, channel and last posted month" },
  guild_cooldowns: { app: all("select", "insert", "update", "delete"), ingest: NONE, why: "per-server rate limits" },
  region_places: { app: all("select", "insert", "delete"), ingest: NONE, why: "the places of servers' custom regions" },
  guild_blocklist: { app: READ, ingest: NONE, why: "written by the owner (npm run blocklist); the app only checks it" },
  ops_alerts: { app: all("select", "insert", "delete"), ingest: NONE, why: "operator alerts already sent, so each goes out at most once a day (migration 023)" },

  // One table, two kinds of rows.
  regions: {
    app: { select: "all", insert: "custom regions", delete: "custom regions" },
    ingest: { select: "standard regions", insert: "standard regions", update: "standard regions" },
    why: "the app reads every region and creates and deletes custom ones; the regions step maintains standard ones and never sees a server's",
  },
  region_members: { app: READ, ingest: all("select", "insert"), why: "which countries and states a standard region covers" },

  // Tournament data: written by the refresh, read by the stats.
  tournaments: { app: READ, ingest: all("select", "insert", "update"), why: "backfill, classify and geocode write; every stat reads" },
  entries: { app: READ, ingest: all("select", "insert", "update", "delete"), why: "standings rows; they hold player ids, no names" },
  event_winners: { app: READ, ingest: all("select", "insert", "update"), why: "the standings step writes; Winners reads" },
  pair_commanders: { app: READ, ingest: all("select", "insert", "update", "delete"), why: "the pair-commanders step replaces the list" },
  commander_colors: { app: READ, ingest: all("select", "insert", "update", "delete"), why: "the color-identity step replaces the list" },
  refresh_runs: { app: READ, ingest: all("select", "insert", "update"), why: "the refresh records each run; the cron checks for a fresh one" },
  populated_places: { app: READ, ingest: NONE, why: "radius centers; loaded once by the owner (npm run places)" },

  // Player data. The app has no right on either table: it reads names only through the player_names view,
  // which hides opted-out players.
  players: { app: NONE, ingest: all("select", "insert", "update"), why: "ids and names; ingestion writes them and blanks opted-out ones" },
  player_optouts: { app: NONE, ingest: READ, why: "written by the owner (npm run optout); ingestion reads it to know whose name to blank" },

  // Pipeline bookkeeping.
  ingest_log: { app: NONE, ingest: all("select", "insert", "update"), why: "which months backfill has stored as final" },
  series_overrides: { app: NONE, ingest: READ, why: "hand-set event classes, read by classify" },
  schema_migrations: { app: NONE, ingest: NONE, why: "the migration runner's own table; owner only" },
};

/** Views: select or nothing. Views are not subject to row-level security; they read as their owner. */
export const VIEW_ACCESS: Record<string, { app: boolean; ingest: boolean }> = {
  qualifying_entries: { app: true, ingest: false },
  qualifying_player_events: { app: true, ingest: false },
  tournament_results: { app: true, ingest: false },
  event_winner_players: { app: true, ingest: false },
  player_names: { app: true, ingest: false },
};
