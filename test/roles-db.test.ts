// The two least-privilege database roles (migration 021) and the revoke from Supabase's API roles (022),
// against a real Postgres:
//   - every table and view is classified in scripts/lib/db-access.ts, and the grants and row-level-security
//     policies in the database equal that file, in both directions;
//   - field_report_ingest runs every step of the refresh, through the existing ingestion code with fake
//     TopDeck and Scryfall responses and the real classify, geocode and regions scripts, and nothing else;
//   - field_report_app runs every stat, the post, every command, autocomplete and the cron, with the same
//     results as the owner, and nothing else.
//
// Skipped unless TEST_DATABASE_URL is set. The file creates a database of its own on that server and drops it
// afterwards. To resemble Supabase, the migrations run there as a non-superuser owner that has CREATEROLE and
// BYPASSRLS (like Supabase's `postgres`), and stand-ins for anon, authenticated and service_role exist with
// Supabase's default privileges, so that migration 022 has something to take away.
//
// Needs: a login in TEST_DATABASE_URL that may create roles and databases (a local superuser), and a server
// that lets the roles log in without a password (trust authentication on localhost), because the roles are
// created without one. Never point TEST_DATABASE_URL at Supabase.
//
// The tests in this file build on each other, in order: the ingest role stores the events the app role then
// reads. A failure early on makes the later ones fail too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { APP_ROLE, INGEST_ROLE, TABLE_ACCESS, VIEW_ACCESS } from "../scripts/lib/db-access";
import { accessProblems, API_ROLES, apiRolePrivileges } from "../scripts/lib/db-access-check";
import type { Sql } from "../scripts/lib/db";
import { ADMIN1_FILE } from "../scripts/lib/geo";
import type { ScryfallCard, SearchResult } from "../scripts/lib/scryfall";
import type { MonthWindow } from "../scripts/lib/topdeck";
import { DiscordError } from "../src/server/discord";
import { REPLIES, resetBlocklistCache } from "../src/server/guard";
import { resetPostCache } from "../src/server/post-cache";
import { createDatabase, migrate, open, urlFor, withClusterLock, type OwnDatabase } from "./helpers/own-database";

const base = process.env.TEST_DATABASE_URL;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OWNER = "fr_test_owner";
const ROLES = [APP_ROLE, INGEST_ROLE];
const DENIED = "42501"; // insufficient_privilege: also what a row-level-security violation reports

test("no migration sets a password: the roles are created without one", () => {
  const dir = fileURLToPath(new URL("../db/migrations/", import.meta.url));
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql"))) {
    const statements = readFileSync(`${dir}${file}`, "utf8").split(/\r?\n/).filter((line) => !line.trimStart().startsWith("--")).join("\n");
    assert.doesNotMatch(statements, /password/i, file);
  }
});

describe("database roles against Postgres", { skip: base ? false : "TEST_DATABASE_URL not set" }, () => {
  let db: OwnDatabase;
  let owner: Sql;
  let app: Sql;
  let ingest: Sql;
  let ingestUrl = "";
  /** What the stand-in API roles held after 021 and before 022: [role, relations with a privilege]. */
  let apiBefore: [string, number][] = [];
  const apiPrivileges = async (q: Sql) => (await apiRolePrivileges(q)).map((r) => [r.role, r.relations] as [string, number]);
  const createdRoles: string[] = [];

  before(async () => {
    await withClusterLock(base!, async (admin) => {
      const existing = new Set((await admin<{ rolname: string }[]>`select rolname from pg_roles`).map((r) => r.rolname));
      if (!existing.has(OWNER)) {
        await admin.unsafe(`create role ${OWNER} login createrole bypassrls`);
        createdRoles.push(OWNER);
      }
      for (const role of API_ROLES) {
        if (existing.has(role)) continue;
        await admin.unsafe(`create role ${role} nologin${role === "service_role" ? " bypassrls" : ""}`);
        createdRoles.push(role);
      }
      // On a server where another database already has the two roles, the owner did not create them. Supabase's
      // owner did, which gives it the admin option; this gives the stand-in the same.
      for (const role of ROLES) if (existing.has(role)) await admin.unsafe(`grant ${role} to ${OWNER} with admin option`);

      db = await createDatabase(base!, "roles", OWNER);
      owner = open(urlFor(base!, db.name, OWNER), { max: 2 });
      // Supabase's default privileges: every new table, sequence and function goes to the three API roles.
      for (const kind of ["tables", "sequences", "functions"]) {
        await owner.unsafe(`alter default privileges in schema public grant all on ${kind} to ${API_ROLES.join(", ")}`);
      }
      await migrate(owner, { until: "021" });
      apiBefore = await apiPrivileges(owner);
      await migrate(owner);
      // Something outside the public schema, for the tests that neither role can reach another schema.
      await owner.unsafe("create schema fr_private; create table fr_private.secrets (v text)");
    });
    ingestUrl = urlFor(base!, db.name, INGEST_ROLE);
    app = open(urlFor(base!, db.name, APP_ROLE), { max: 4 });
    ingest = open(ingestUrl);
    resetBlocklistCache();
    resetPostCache();
  });
  after(async () => {
    await Promise.all([owner?.end(), app?.end(), ingest?.end()]);
    await db?.drop();
    // The roles this file created are removed again where nothing else on the server uses them.
    const admin = open(base!);
    try {
      for (const role of createdRoles.reverse()) await admin.unsafe(`drop role if exists ${role}`).catch(() => {});
    } finally {
      await admin.end();
    }
  });

  const refused = async (q: Sql, statement: string) => {
    await assert.rejects(q.unsafe(statement), (err: unknown) => {
      assert.equal((err as { code?: string }).code, DENIED, `${statement}: ${(err as Error).message}`);
      return true;
    }, statement);
  };
  /** Runs statements as the owner, hands the connection to `fn`, and undoes everything. */
  const undone = async (statements: string[], fn: (tx: Sql) => Promise<void>) => {
    const undo = new Error("undo");
    await owner.begin(async (t) => {
      const tx = t as unknown as Sql;
      for (const s of statements) await tx.unsafe(s);
      await fn(tx);
      throw undo;
    }).catch((err: unknown) => { if (err !== undo) throw err; });
  };

  // ---------- the classification ----------

  test("every table and view is classified, row-level security is on everywhere, and grants and policies equal db-access.ts", async () => {
    assert.deepEqual(await accessProblems(owner), []);
    const [counts] = await owner<{ tables: number; rls: number; policies: number }[]>`
      select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r')::int as tables,
             (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity)::int as rls,
             (select count(*) from pg_policies where schemaname = 'public')::int as policies`;
    assert.deepEqual(counts, { tables: Object.keys(TABLE_ACCESS).length, rls: Object.keys(TABLE_ACCESS).length, policies: 60 });
    // Every table has an explicit entry for both roles, even when it is "none", and says why.
    for (const [name, t] of Object.entries(TABLE_ACCESS)) {
      assert.ok(t.app && t.ingest && t.why.length > 10, name);
    }
  });

  test("the check notices a table nobody classified, an extra grant, a missing grant, and a policy that is missing, wider or for everyone", async () => {
    const cases: [string[], RegExp][] = [
      [["create table zz_new (id integer primary key)"], /^zz_new: a table that is not classified/],
      [["create table zz_new (id integer primary key)"], /^zz_new: row-level security is off/],
      [["create view zz_view as select 1 as one"], /^zz_view: a view that is not classified/],
      [["drop table guild_cooldowns"], /^guild_cooldowns: classified as a table, but not in the database/],
      [["alter table entries disable row level security"], /^entries: row-level security is off/],
      [[`grant update on players to ${APP_ROLE}`], /field_report_app has update on players/],
      [[`grant select (display_name) on players to ${APP_ROLE}`], /field_report_app has select on players/],
      [[`grant select on guild_configs to ${INGEST_ROLE}`], /field_report_ingest has select on guild_configs/],
      [["grant select on player_optouts to public"], /field_report_app has select on player_optouts/],
      [[`grant truncate on guild_configs to ${APP_ROLE}`], /field_report_app has truncate on guild_configs/],
      [[`revoke select on tournaments from ${APP_ROLE}`], /field_report_app lacks select on tournaments/],
      [[`revoke select on player_names from ${APP_ROLE}`], /field_report_app lacks select on player_names/],
      [["drop policy app_select on entries"], /field_report_app has 0 policies for select on entries/],
      [[`create policy extra on entries for select to ${APP_ROLE} using (true)`], /field_report_app has 2 policies for select on entries/],
      [["create policy everyone on guild_configs for select using (true)"], /policy everyone on guild_configs is for public/],
      [[`create policy shared on entries for select to ${APP_ROLE}, ${INGEST_ROLE} using (true)`], /policy shared on entries is for .*not for exactly one/],
      [[`create policy writes on players for update to ${APP_ROLE} using (true)`], /policy writes on players lets field_report_app update/],
      [["alter policy ingest_select on regions using (true)"], /policy ingest_select on regions says using true/],
      [["alter policy app_insert on regions with check (true)"], /policy app_insert on regions says using null with check true/],
      [[`create policy strict on entries as restrictive for select to ${APP_ROLE} using (true)`], /policy strict on entries is not permissive/],
      [[`grant usage on sequence refresh_runs_id_seq to ${INGEST_ROLE}`], /field_report_ingest has a privilege on sequence refresh_runs_id_seq/],
      [[`grant create on schema public to ${APP_ROLE}`], /field_report_app may create objects in schema public/],
    ];
    for (const [statements, problem] of cases) {
      await undone(statements, async (tx) => {
        const found = await accessProblems(tx);
        assert.ok(found.some((p) => problem.test(p)), `${statements.join("; ")} should be reported as ${problem}; got ${JSON.stringify(found)}`);
      });
    }
    assert.deepEqual(await accessProblems(owner), [], "every change was undone");
  });

  test("the roles themselves: a login and nothing more", async () => {
    const admin = open(base!);
    try {
      const rows = await admin<{ rolname: string; flags: boolean[]; config: string[] | null; member_of: number }[]>`
        select r.rolname, array[r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls, r.rolreplication] as flags, r.rolconfig as config,
               (select count(*) from pg_auth_members m where m.member = r.oid)::int as member_of
        from pg_roles r where r.rolname = any(${admin.array(ROLES, 1009)}::text[]) order by 1`;
      assert.deepEqual(rows.map((r) => [r.rolname, r.flags, r.member_of]), [
        [APP_ROLE, [true, false, false, false, false, false], 0],
        [INGEST_ROLE, [true, false, false, false, false, false], 0],
      ]);
      assert.deepEqual(rows.map((r) => r.config), [["statement_timeout=20s"], null]);
    } finally {
      await admin.end();
    }
    assert.equal((await app`show statement_timeout`)[0]!.statement_timeout, "20s");
    assert.equal((await ingest`show statement_timeout`)[0]!.statement_timeout, "0");
    assert.equal((await app`select current_user as u`)[0]!.u, APP_ROLE);
    assert.equal((await ingest`select current_user as u`)[0]!.u, INGEST_ROLE);
    assert.deepEqual((await owner<{ s: boolean; b: boolean; c: boolean }[]>`select rolsuper as s, rolbypassrls as b, rolcreaterole as c from pg_roles where rolname = current_user`)[0], { s: false, b: true, c: true }, "the migrations ran as an owner like Supabase's");
  });

  test("migration 022: anon, authenticated and service_role end with no privilege, and new objects give them none", async () => {
    // Tables created by later migrations (023 and on) did not exist when the API roles were counted.
    const later = ["ops_alerts"];
    const relations = Object.keys(TABLE_ACCESS).filter((t) => !later.includes(t)).length + Object.keys(VIEW_ACCESS).length;
    assert.deepEqual(apiBefore, API_ROLES.map((r) => [r, relations]), "before 022 each held privileges on every table and view, as on Supabase");
    assert.deepEqual(await apiPrivileges(owner), API_ROLES.map((r) => [r, 0]));
    const explicit = async (q: Sql) =>
      (await q<{ kind: string; n: number }[]>`
        select 'sequence' as kind, count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
          where n.nspname = 'public' and c.relkind = 'S' and a.grantee::regrole::text = any(${q.array(API_ROLES, 1009)}::text[])
        union all
        select 'function', count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace, aclexplode(p.proacl) a
          where n.nspname = 'public' and a.grantee::regrole::text = any(${q.array(API_ROLES, 1009)}::text[])
        union all
        select 'default', count(*)::int from pg_default_acl d, aclexplode(d.defaclacl) a
          where a.grantee::regrole::text = any(${q.array(API_ROLES, 1009)}::text[])
        order by 1`).map((r) => `${r.kind}: ${r.n}`);
    assert.deepEqual(await explicit(owner), ["default: 0", "function: 0", "sequence: 0"]);
    // A table, a sequence and a function created from now on.
    await undone(["create table zz_later (id bigint generated always as identity primary key)", "create function zz_fn() returns integer language sql as 'select 1'"], async (tx) => {
      assert.deepEqual(await apiPrivileges(tx), API_ROLES.map((r) => [r, 0]));
      assert.deepEqual(await explicit(tx), ["default: 0", "function: 0", "sequence: 0"]);
    });
    // 022 can be applied again without harm (it is written to be repeatable).
    await owner.begin(async (tx) => { await tx.unsafe(readFileSync(fileURLToPath(new URL("../db/migrations/022_revoke_api_roles.sql", import.meta.url)), "utf8")); });
    assert.deepEqual(await accessProblems(owner), []);
  });

  // ---------- the ingest role: every step of the refresh ----------

  const KINNAN = "Kinnan, Bonder Prodigy";
  const SISAY = "Sisay, Weatherlight Captain";
  const KRAUM_TYMNA = "Kraum, Ludevic's Opus / Tymna the Weaver";
  const account = (n: number) => `testrl${String(n).padStart(4, "0")}`.padEnd(28, "0");
  const person = (n: number) => `Rl Player ${String(n).padStart(2, "0")} Example`;
  /** Asked not to be named before their first event was ever ingested. */
  const OPTED = account(1);
  type ApiRow = Record<string, unknown>;
  /** A field of `size` players: the first four made the cut and the first won; the first 24 have accounts. */
  const field = (tag: string, size: number, leaders = true): ApiRow[] =>
    Array.from({ length: size }, (_, i) => {
      const winsBracket = i === 0 ? 2 : i === 1 ? 1 : 0;
      const lossesBracket = i >= 1 && i <= 3 ? 1 : 0;
      const leader = !leaders ? null : i < 12 ? KINNAN : i < 22 ? SISAY : i < 30 ? KRAUM_TYMNA : null;
      return {
        id: i < 24 ? account(i) : `rl${tag}${i}`.padEnd(20, "x"), name: i < 24 ? person(i) : `Rl Guest ${tag}${i}`, ...(leader ? { leader } : {}),
        wins: 2 + (i % 3) + winsBracket, draws: i % 2, losses: 1 + lossesBracket, byes: 0, winsSwiss: 2 + (i % 3), winsBracket, lossesSwiss: 1, lossesBracket,
        decklist: "https://example.invalid/deck", discord: "someone#0001",
      };
    });
  const TACOMA = { lat: 47.2529, lng: -122.4443, city: "Tacoma", state: "WA" };
  const BARCELONA = { lat: 41.3874, lng: 2.1686, city: "Barcelona", state: "Catalunya" };
  const event = (tid: string, name: string, date: string, topCut: number, standings: ApiRow[], place: object) => ({
    TID: tid, tournamentName: name, startDate: Date.parse(date) / 1000, swissNum: 4, topCut, standings,
    game: "Magic: The Gathering", format: "EDH", eventData: { ...place, address: "1 Example Street", headerImage: "https://example.invalid/x.png" },
  });
  const SEP: MonthWindow = { start: new Date("2026-09-01T00:00:00Z"), end: new Date("2026-09-30T23:59:59Z"), label: "2026-09" };
  const OCT: MonthWindow = { start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-10-31T23:59:59Z"), label: "2026-10" };
  const september = () => [
    event("rl-sep-tacoma", "Roles cEDH Open", "2026-09-12T18:00:00Z", 4, field("st", 40), TACOMA),
    // No commanders and no label: by itself an unlabeled casual night. A hand-set override says otherwise.
    event("rl-sep-night", "Roles Override Night", "2026-09-20T18:00:00Z", 0, field("sn", 20, false), TACOMA),
  ];
  const october = (tacomaSize = 40) => [
    event("rl-oct-tacoma", "Roles cEDH Open 2", "2026-10-10T18:00:00Z", 4, field("ot", tacomaSize), TACOMA),
    // 36 players and no recorded bracket: its winner comes from the standings step.
    event("rl-oct-bcn", "Roles cEDH Barcelona", "2026-10-17T10:00:00Z", 0, field("ob", 36), BARCELONA),
    event("rl-oct-small", "Roles cEDH Weeknight", "2026-10-21T18:00:00Z", 4, field("os", 20), TACOMA),
  ];
  const card = (name: string, colorIdentity = "", altNames: string[] = []): ScryfallCard => ({ name, faceNames: [], altNames, typeLine: "", keywords: [], oracleText: "", colorIdentity });
  const found = (cards: ScryfallCard[]): SearchResult => ({ cards, totalCards: cards.length, pages: 1, complete: true });
  const script = (name: string, url: string) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", `scripts/${name}.ts`], { cwd: ROOT, env: { ...process.env, DATABASE_URL: url }, encoding: "utf8" });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const count = async (q: Sql, table: string, where = "true") => Number((await q.unsafe(`select count(*) as n from ${table} where ${where}`))[0]!.n);

  test("ingest role: the window ingest, as backfill runs it, with an opt-out recorded before the player's first event", async () => {
    const { ingestWindow } = await import("../scripts/lib/ingest");
    const { addOptOut } = await import("../scripts/lib/optout");
    // Owner-only tables the steps read: an opt-out and a series override.
    await addOptOut(owner, OPTED, "asked before their first event");
    await owner`insert into series_overrides (series_key, event_class, note) values ('roles override night', 'unlabeled_competitive', 'test')`;

    // What backfill reads before it decides which windows to fetch.
    assert.deepEqual([...await ingest`select window_start from ingest_log where has_players`], []);
    const sep = await ingestWindow(ingest, SEP, true, async () => september());
    assert.deepEqual([sep.tournaments, sep.entries, sep.players], [2, 60, 24]);
    const oct = await ingestWindow(ingest, OCT, true, async () => october());
    assert.deepEqual([oct.tournaments, oct.entries], [3, 96]);
    // A second run of the same window, with a smaller field: rows are updated and the stale ones deleted.
    const again = await ingestWindow(ingest, OCT, true, async () => october(38));
    assert.deepEqual([again.tournaments, again.entries, again.staleDeleted], [3, 94, 2]);

    assert.deepEqual([await count(owner, "tournaments"), await count(owner, "entries"), await count(owner, "players"), await count(owner, "ingest_log")], [5, 154, 24, 2]);
    assert.equal((await ingest`select window_start from ingest_log where has_players`).length, 2);
    // The ingest role read the opt-out list: the name was never stored. Everyone else's was.
    assert.deepEqual([...await owner`select display_name from players where player_id = ${OPTED}`], [{ display_name: null }]);
    assert.equal(await count(owner, "players", "display_name is not null"), 23);
    // Only whitelisted fields were stored: no decklist or Discord handle has a column to land in.
    assert.equal(JSON.stringify(await owner`select * from entries limit 3`).includes("example.invalid"), false);
  });

  test("ingest role: classify, geocode and regions, run as the real scripts", async (t) => {
    const classify = script("classify", ingestUrl);
    assert.equal(classify.status, 0, classify.out);
    assert.deepEqual(
      (await owner<{ tid: string; event_class: string }[]>`select tid, event_class from tournaments order by tid`).map((r) => `${r.tid}: ${r.event_class}`),
      // The override was read (without it, the commander-less night would be unlabeled_casual).
      ["rl-oct-bcn: cedh", "rl-oct-small: cedh", "rl-oct-tacoma: cedh", "rl-sep-night: unlabeled_competitive", "rl-sep-tacoma: cedh"],
    );

    if (!existsSync(ADMIN1_FILE)) {
      t.diagnostic("geocode and regions were NOT run: the boundary file is not in data/ (see CLAUDE.md, Hard rules)");
      assert.fail("the Natural Earth boundary file is needed for the geocode step; download it into data/ as CLAUDE.md describes");
    }
    const geocode = script("geocode", ingestUrl);
    assert.equal(geocode.status, 0, geocode.out);
    assert.deepEqual(
      (await owner<{ tid: string; cc: string; a1: string }[]>`select tid, geo_country_code as cc, geo_admin1_code as a1 from tournaments order by tid`).map((r) => `${r.tid}: ${r.cc} ${r.a1}`),
      ["rl-oct-bcn: ES ES-B", "rl-oct-small: US US-WA", "rl-oct-tacoma: US US-WA", "rl-sep-night: US US-WA", "rl-sep-tacoma: US US-WA"],
    );

    // A server's custom region exists while the step runs: the ingest role can't see it and leaves it alone.
    await owner`insert into regions (id, display_name, type, source, selectable, owner_guild_id) values ('g:370000000000000009:aaaaaaaa', 'Somebody''s', 'custom', 'guild', false, '370000000000000009')`;
    const regions = script("regions", ingestUrl);
    assert.equal(regions.status, 0, regions.out);
    const auto = (await owner<{ id: string }[]>`select id from regions where source = 'auto' order by id`).map((r) => r.id);
    for (const id of ["us", "us-wa", "es", "es-b"]) assert.ok(auto.includes(id), `${id} in ${auto.join(", ")}; the step printed: ${regions.out}`);
    assert.ok(await count(owner, "region_members", "region_id = 'us-wa'") >= 1);
    // Run again: nothing to do, and still no error (updates of existing rows are allowed too).
    assert.equal(script("regions", ingestUrl).status, 0);
    await owner`update regions set display_name = 'Outdated' where id = 'us-wa'`;
    assert.equal(script("regions", ingestUrl).status, 0);
    assert.equal((await owner`select display_name from regions where id = 'us-wa'`)[0]!.display_name, "Washington");
    assert.equal(await count(owner, "regions", "owner_guild_id is not null"), 1);
  });

  test("ingest role: standings, the two Scryfall lists and the run record", async () => {
    const { fetchMissingStandings } = await import("../scripts/lib/standings");
    const { refreshPairCommanders } = await import("../scripts/lib/pair-commanders");
    const { refreshCommanderColors } = await import("../scripts/lib/commander-colors");
    const { refreshStore, runRefresh } = await import("../scripts/lib/refresh");

    // The winner of the bracket-less event is the opted-out player: the name the endpoint returns is not stored.
    const asked: string[] = [];
    const standings = await fetchMissingStandings(ingest, async (tid) => { asked.push(tid); return { status: "found", leader: SISAY, playerId: OPTED, playerName: "Rl Must Not Be Stored" }; }, { pauseMs: 0 });
    assert.deepEqual([asked, standings.found, standings.errors], [["rl-oct-bcn"], 1, 0]);
    assert.deepEqual([...await owner`select winner_commander, winner_player_id from event_winners`], [{ winner_commander: SISAY, winner_player_id: OPTED }]);
    assert.equal((await owner`select display_name from players where player_id = ${OPTED}`)[0]!.display_name, null);
    assert.equal((await fetchMissingStandings(ingest, async () => assert.fail("already fetched"), { pauseMs: 0 })).candidates, 0);

    const partners = [...Array.from({ length: 60 }, (_, i) => card(`Filler Partner ${i}`)), card("Kraum, Ludevic's Opus"), card("Tymna the Weaver")];
    assert.equal((await refreshPairCommanders(ingest, { force: true, search: async () => found(partners) })).status, "stored");
    // A card that lost the tag is deleted on the next fetch.
    assert.deepEqual(await refreshPairCommanders(ingest, { force: true, search: async () => found(partners.slice(1)) }), { status: "stored", names: 61, cards: 61, printings: 61, removed: 1 });
    assert.equal((await refreshPairCommanders(ingest, { search: async () => assert.fail("fresh") })).status, "fresh");

    const commanders = [
      ...Array.from({ length: 1000 }, (_, i) => card(`Filler Commander ${i}`, "R")),
      card(KINNAN, "UG"), card(SISAY, "WUBRG"), card("Kraum, Ludevic's Opus", "UR"), card("Tymna the Weaver", "WB"),
    ];
    assert.equal((await refreshCommanderColors(ingest, { force: true, search: async () => found(commanders) })).status, "stored");
    assert.equal((await refreshCommanderColors(ingest, { force: true, search: async () => found(commanders.slice(1)) })).status, "stored");
    assert.deepEqual([await count(owner, "pair_commanders"), await count(owner, "commander_colors")], [61, 1003]);

    // The runner's own record: a failed run, then the successful one the cron will post from.
    const store = refreshStore((fn) => fn(ingest));
    const failed = await runRefresh({ store, runStep: async (step) => (step.name === "classify" ? 1 : 0), now: () => new Date("2026-11-09T06:00:00Z"), log: () => {} }, { months: 2 });
    assert.deepEqual([failed.success, failed.failedStep], [false, "classify"]);
    const ok = await runRefresh({ store, runStep: async () => 0, now: () => new Date("2026-11-10T06:00:00Z"), log: () => {} }, { months: 2 });
    assert.equal(ok.success, true);
    assert.deepEqual(
      (await owner<{ success: boolean; failed_step: string | null; first: string; last: string }[]>`select success, failed_step, first_month::text as first, last_month::text as last from refresh_runs order by id`).map((r) => Object.values(r)),
      [[false, "classify", "2026-09-01", "2026-10-01"], [true, null, "2026-09-01", "2026-10-01"]],
    );
  });

  test("ingest role: it reads every row of the tables it may read (a missing policy would return fewer, not fail)", async () => {
    for (const [table, access] of Object.entries(TABLE_ACCESS)) {
      if (!access.ingest.select) continue;
      const where = access.ingest.select === "standard regions" ? "owner_guild_id is null" : "true";
      const [theirs, all] = [await count(ingest, table), await count(owner, table, where)];
      assert.equal(theirs, all, table);
      if (table !== "region_members") assert.ok(all > 0, `${table} has rows, so the comparison means something`);
    }
    assert.equal(await count(ingest, "regions", "owner_guild_id is not null"), 0, "servers' custom regions are invisible to it");
  });

  test("ingest role: everything else is refused", async () => {
    // The app's tables, the blocklist, the radius centers, the migration record and the views.
    for (const [table, access] of Object.entries(TABLE_ACCESS)) {
      if (!access.ingest.select) await refused(ingest, `select * from ${table}`);
      // Updates are tested below, per table, because they need a real column.
      if (!access.ingest.insert) await refused(ingest, `insert into ${table} default values`);
      if (!access.ingest.delete) await refused(ingest, `delete from ${table} where false`);
      await refused(ingest, `truncate ${table}`);
    }
    for (const view of Object.keys(VIEW_ACCESS)) await refused(ingest, `select * from ${view}`);
    for (const statement of [
      "update guild_configs set region_id = 'global'", "update guild_blocklist set reason = 'x'", "update player_optouts set note = 'x'",
      "update series_overrides set note = 'x'", "update region_members set country_code = 'XX'", "update populated_places set name = 'x'",
      "update schema_migrations set filename = 'x'", "update region_places set label = 'x'", "update guild_cooldowns set uses = 1",
      `delete from player_optouts where player_id = '${OPTED}'`, "delete from players", "delete from tournaments", "delete from regions where id = 'us-wa'",
      "delete from region_members", "delete from event_winners", "delete from refresh_runs", "delete from ingest_log",
    ]) await refused(ingest, statement);

    // Servers' custom regions: not visible, not changeable, and it can't create one.
    assert.equal((await ingest`update regions set display_name = 'Taken' where owner_guild_id is not null`).count, 0);
    assert.equal((await ingest`update regions set display_name = 'Taken' where id = 'g:370000000000000009:aaaaaaaa'`).count, 0);
    assert.equal((await owner`select display_name from regions where id = 'g:370000000000000009:aaaaaaaa'`)[0]!.display_name, "Somebody's");
    await refused(ingest, "insert into regions (id, display_name, type, source, selectable, owner_guild_id) values ('g:1:bbbbbbbb', 'Mine', 'custom', 'guild', false, '1')");
    await refused(ingest, "update regions set owner_guild_id = '1' where id = 'us-wa'");

    for (const statement of DDL) await refused(ingest, statement);
    await owner`delete from regions where id = 'g:370000000000000009:aaaaaaaa'`;
  });

  /** Things neither role may do, whatever table they touch. */
  const DDL = [
    "create table zz_made (id integer)", "create table public.zz_made (id integer)", "alter table tournaments add column zz integer", "drop table guild_cooldowns",
    "drop table entries", "create index zz_idx on entries (tid)", "create function zz_f() returns integer language sql as 'select 1'",
    "create or replace function region_label(p_region text) returns text language sql as 'select p_region'", "drop function region_label(text)",
    "create view zz_v as select 1 as one", "drop view player_names", "create schema zz_schema", "create role zz_role", "alter role fr_test_owner createdb",
    "alter table guild_configs disable row level security", "alter table players enable row level security", "create policy zz_p on players for select using (true)",
    "drop policy app_select on guild_configs", "drop policy ingest_select on tournaments", "alter table entries owner to current_user",
    "comment on table entries is 'x'", `set role ${OWNER}`, "select * from pg_authid", "select pg_read_file('postgresql.conf')",
    "copy tournaments to program 'echo'", "select * from fr_private.secrets", "create table fr_private.zz (id integer)",
  ];

  // ---------- the app role: every path ----------

  const NOW = new Date("2026-11-10T09:00:00Z");
  const APP = "1";
  const SENDER = { application_id: APP, member: { permissions: "32" } };
  type Payload = { content?: string; embeds?: { title?: string }[] };
  const edits: Payload[] = [];
  const posted: string[] = [];
  let listed: string[] = [];
  let failPosts: Record<string, DiscordError> = {};
  const discord = {
    createMessage: async (channelId: string) => {
      if (failPosts[channelId]) throw failPosts[channelId];
      posted.push(channelId);
    },
    editOriginal: async (_app: string, _token: string, payload: Payload) => { edits.push(payload); },
    listGuildIds: async () => listed,
    putCommands: async () => null,
    listAppEmojis: async () => [],
    createAppEmoji: async () => assert.fail("should not upload"),
    deleteAppEmoji: async () => assert.fail("should not delete"),
  };
  type Opt = { name: string; type: number; value: string | number; focused?: boolean };
  const text = (name: string, value: string): Opt => ({ name, type: 3, value });
  let clock = NOW.getTime();
  /** A command as the app role, with the limits as shipped; the clock moves on so cooldowns never interfere. */
  const say = async (guild: string, name: string, sub?: string, options: Opt[] = [], resolved?: object) => {
    const { handleInteraction } = await import("../src/server/interactions");
    clock += 60_000;
    const r = await handleInteraction(
      { type: 2, token: "tok", ...SENDER, guild_id: guild, data: { name, options: sub ? [{ name: sub, type: 1, options }] : undefined, resolved: resolved as never } },
      { sql: () => app, discord, appId: APP, allowlist: "all", now: () => new Date(clock) },
    );
    const before = edits.length;
    await r.background?.();
    assert.equal(edits.length, before + 1, "the command answered");
    return edits.at(-1)!;
  };
  const choices = async (guild: string, sub: string, option: string, typed: string) => {
    const { handleInteraction } = await import("../src/server/interactions");
    const r = await handleInteraction(
      { type: 4, token: "tok", ...SENDER, guild_id: guild, data: { name: "region", options: [{ name: sub, type: 1, options: [{ ...text(option, typed), focused: true }] }] } },
      { sql: () => app, discord, appId: APP, allowlist: "all", now: () => new Date(clock) },
    );
    return (r.response as { data: { choices: { name: string; value: string }[] } }).data.choices;
  };
  /** Runs `fn` and fails if it logged an error: a refused statement inside a command shows up as one. */
  const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
    const original = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      return await fn();
    } finally {
      console.error = original;
      assert.deepEqual(lines, [], "nothing was logged as an error");
    }
  };
  const G = "370000000000000001";

  test("app role: every command and every autocomplete list", async () => {
    await owner`insert into populated_places (ne_id, name, name_ascii, country_code, country_name, admin1_code, admin1_name, lat, lng, pop_max, source_version)
                values (1, 'Seattle', 'Seattle', 'US', 'United States', 'US-WA', 'Washington', 47.6062, -122.3321, 3074000, 'test')`;
    await quietly(async () => {
      // Autocomplete: standard regions, places, radius centers, the server's own regions and a region's places.
      assert.ok((await choices(G, "set", "region", "wash")).some((c) => c.value === "us-wa"));
      assert.match((await say(G, "region", "set", [text("region", "us-wa")])).content!, /^Region set to Washington/);
      assert.match((await say(G, "region", "show")).content!, /^Region: Washington[\s\S]*Channel: not set/);
      assert.match((await say(G, "region", "create", [text("name", "Sound")])).content!, /^Created Sound\./);
      const tacoma = (await choices(G, "add", "place", "tac")).find((c) => c.value === "c:US:US-WA:tacoma");
      assert.ok(tacoma, "Tacoma is offered as a place");
      assert.match(tacoma.name, /^Tacoma, Washington, United States \(4 events\)$/);
      const seattle = (await choices(G, "add", "around", "sea")).find((c) => c.value === "n:1");
      assert.ok(seattle, "Seattle is offered as a center");
      const added = (await say(G, "region", "add", [text("place", tacoma.value), text("list", "Europe; Spain"), text("around", "n:1"), { name: "km", type: 4, value: 60 }])).content!;
      assert.match(added, /^Sound: added 4 places/);
      assert.ok((await choices(G, "set", "region", "sou")).some((c) => c.name.startsWith("Sound")));
      assert.ok((await choices(G, "add", "region", "")).some((c) => c.name.startsWith("Sound")));
      assert.equal((await choices(G, "remove", "place", "")).length, 4);
      assert.match((await say(G, "region", "remove", [text("place", "Europe"), text("list", "Spain")])).content!, /^Sound: removed 2 places \(2 left\)\./);
      assert.match((await say(G, "region", "set", [text("region", "Sound")])).content!, /^Region set to Sound\./);
      assert.match((await say(G, "region", "list")).content!, /^Custom regions \(1 of 5\):\n• Sound \(this server's region\): /);
      assert.match((await say(G, "region", "show")).content!, /^Region: Sound/);
      assert.match((await say(G, "channel", "set", [text("channel", "chan-g")], { channels: { "chan-g": { id: "chan-g", type: 0 } } })).content!, /^Reports will be posted in <#chan-g>/);
      assert.deepEqual(posted, ["chan-g"]);

      // /preview, with the cooldown and the cache as shipped: both are written and read as the app role.
      const preview = await say(G, "preview");
      assert.match(preview.embeds![0]!.title!, /^Sound — cEDH meta, October 2026$/);
      const { handleInteraction } = await import("../src/server/interactions");
      const soon = await handleInteraction({ type: 2, token: "tok", ...SENDER, guild_id: G, data: { name: "preview" } }, { sql: () => app, discord, appId: APP, allowlist: "all", now: () => new Date(clock + 5_000) });
      await soon.background!();
      assert.equal(edits.at(-1)!.content, "You can run /preview again in 25 seconds.");
      assert.deepEqual((await say(G, "preview")).embeds, preview.embeds, "the cached post is the same post");
      assert.deepEqual([...await owner`select action, uses from guild_cooldowns where guild_id = ${G} order by action`], [{ action: "preview", uses: 1 }, { action: "region_change", uses: 3 }]);

      // A second region, deleted again; and a blocked server, which the app role can see is blocked.
      assert.match((await say(G, "region", "create", [text("name", "Temp")])).content!, /^Created Temp\./);
      assert.match((await say(G, "region", "delete", [text("region", "Temp")])).content!, /^Deleted Temp\./);
      await owner`insert into guild_blocklist (guild_id, reason) values ('370000000000000002', 'test')`;
      resetBlocklistCache();
      assert.equal((await say("370000000000000002", "region", "show")).content, REPLIES.blocked);
    });
    for (const reply of edits) assert.notEqual(reply.content, REPLIES.failed);
  });

  test("app role: every function and view returns what the owner gets, row for row", async (t) => {
    const [sound] = await owner<{ id: string }[]>`select id from regions where owner_guild_id = ${G}`;
    const regionIds = ["global", "north-america", "europe", "pacific-northwest", "us", "us-wa", "es", "es-b", sound!.id, "no-such-region"];
    const months = ["2026-09-01", "2026-10-01"];
    const leaders = [KINNAN, KRAUM_TYMNA, "Kraum, Ludevic’s Opus / Tymna the Weaver", "Kinnan, Bonder Prodigy / Tymna the Weaver", "Nobody at All", null];
    const fns = await owner<{ name: string; args: string; returns: string; set: boolean }[]>`
      select p.proname as name, pg_get_function_identity_arguments(p.oid) as args, p.prorettype::regtype::text as returns, p.proretset as set
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f' order by 1`;
    assert.ok(fns.length >= 32, `${fns.length} functions`);
    type Call = { label: string; text: string; params: (string | number | null | string[])[] };
    const calls: Call[] = [];
    const from = (f: { name: string; set: boolean }, placeholders: string) => (f.set ? `select * from ${f.name}(${placeholders})` : `select ${f.name}(${placeholders}) as v`);
    for (const f of fns) {
      if (f.returns === "trigger") continue;
      const add = (placeholders: string, params: Call["params"]) => calls.push({ label: `${f.name}(${params.map((p) => JSON.stringify(p)).join(", ")})`, text: from(f, placeholders), params });
      switch (f.args) {
        case "p_region text, p_end_month date":
          for (const r of regionIds) for (const m of months) add("$1, $2::date", [r, m]);
          break;
        case "p_region text, p_end_month date, p_months integer":
          for (const r of regionIds) for (const m of months) for (const n of [1, 6]) add("$1, $2::date, $3::integer", [r, m, n]);
          break;
        case "p_region text, p_end_month date, p_limit integer":
          for (const r of regionIds) for (const m of months) add("$1, $2::date, $3::integer", [r, m, 10]);
          break;
        case "p_region text":
          for (const r of regionIds) add("$1", [r]);
          break;
        case "p_leader text":
          for (const l of leaders) add("$1", [l]);
          break;
        case "p_name text":
        case "p_city text":
          add("$1", ["  Kraum, Ludevic’s   Opus "]);
          break;
        case "p_tids text[]":
          add("$1::text[]", [null]);
          add("$1::text[]", [["rl-oct-tacoma", "rl-oct-bcn", "rl-sep-night"]]);
          break;
        case "p_country text, p_admin1 text":
          add("$1, $2", ["US", "US-WA"]);
          add("$1, $2", ["ES", null]);
          break;
        case "p_since timestamp with time zone":
          add("$1::timestamptz", ["2025-11-10T00:00:00Z"]);
          break;
        case "":
          add("", []);
          break;
        case "lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision":
          add("47.6, -122.3, 47.25, -122.44", []);
          break;
        default:
          assert.fail(`no call is written for ${f.name}(${f.args}): add one here, so the app role is tested on it`);
      }
    }
    const rowsOf = async (q: Sql, c: Call) => (await q.unsafe(c.text, c.params as never[])).map((r) => JSON.stringify(r)).sort();
    const nonEmpty = new Set<string>();
    for (const c of calls) {
      const [theirs, ours] = [await rowsOf(app, c), await rowsOf(owner, c)];
      assert.deepEqual(theirs, ours, c.label);
      if (ours.length > 0 && ours.some((r) => r !== '{"v":null}')) nonEmpty.add(c.label.split("(")[0]!);
    }
    // The comparison is not empty against empty: every function returned rows for at least one call.
    for (const f of fns) if (f.returns !== "trigger") assert.ok(nonEmpty.has(f.name), `${f.name} returned rows for some call`);
    assert.ok(calls.length > 400, `${calls.length} calls compared`);
    t.diagnostic(`${calls.length} calls compared with the owner's results`);

    for (const view of Object.keys(VIEW_ACCESS)) {
      const c = { label: view, text: `select * from ${view}`, params: [] };
      const ours = await rowsOf(owner, c);
      assert.deepEqual(await rowsOf(app, c), ours, view);
      assert.ok(ours.length > 0, `${view} has rows`);
    }
    // And every table it may read, row count for row count.
    for (const [table, access] of Object.entries(TABLE_ACCESS)) {
      if (!access.app.select) continue;
      assert.equal(await count(app, table), await count(owner, table), table);
    }
  });

  test("app role: the post is the owner's post, and a name reaches it only through the view that hides opted-out players", async () => {
    const { loadPostData, composePost } = await import("../scripts/lib/post");
    const [sound] = await owner<{ id: string }[]>`select id from regions where owner_guild_id = ${G}`;
    let withData = 0;
    for (const region of ["global", "north-america", "us-wa", "es", "pacific-northwest", sound!.id]) {
      for (const month of ["2026-09", "2026-10"]) {
        const [theirs, ours] = [await loadPostData(app, region, month), await loadPostData(owner, region, month)];
        assert.deepEqual(theirs, ours, `${region} ${month}`);
        const post = composePost(theirs);
        assert.deepEqual(post, composePost(ours));
        if (post.embeds.length > 1) withData++;
        assert.ok(!post.text.includes(person(1)) && !post.text.includes("Must Not Be Stored"), "the opted-out player is not named");
      }
    }
    assert.ok(withData >= 8, `${withData} posts had events`);
    const global = composePost(await loadPostData(app, "global", "2026-10")).text;
    assert.ok(global.includes(person(0)), "other players are named");
    assert.match(global, /Data provided by TopDeck\.gg/);

    await refused(app, "select * from players");
    await refused(app, "select display_name from players limit 1");
    await refused(app, "select * from player_optouts");
    assert.deepEqual([...await app`select display_name from player_names where player_id = ${OPTED}`], [{ display_name: null }]);
    assert.equal(await count(app, "player_names", "display_name is not null"), 23);
  });

  test("app role: the cron cleans up, posts, deletes a server Discord no longer knows, records post errors and sends alerts", async () => {
    const { runCron } = await import("../src/server/cron");
    const [KEEP, GONE, BLOCKED, UNKNOWN, NOCHAN] = [G, "370000000000000003", "370000000000000002", "370000000000000004", "370000000000000005"];
    // A departed server with a region of its own, places and a cooldown record, set up as the app role.
    await quietly(async () => {
      await say(GONE, "region", "create", [text("name", "Leaving")]);
      await say(GONE, "region", "add", [text("place", "r:europe")]);
      await say(GONE, "region", "set", [text("region", "Leaving")]);
    });
    await owner`insert into guild_configs (guild_id, region_id, channel_id) values (${BLOCKED}, 'global', 'chan-blocked'), (${UNKNOWN}, 'es', 'chan-unknown'), (${NOCHAN}, 'us-wa', 'chan-missing')`;
    listed = [KEEP, BLOCKED, UNKNOWN, NOCHAN];
    failPosts = { "chan-unknown": new DiscordError(404, 10004, "Unknown Guild"), "chan-missing": new DiscordError(404, 10003, "Unknown Channel") };
    posted.length = 0;
    // Operator alerts go to a fake webhook; recording them (ops_alerts) is the app role's to do.
    const hook: string[] = [];
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      hook.push((JSON.parse(String(init?.body)) as { content: string }).content);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const deps = { sql: app, discord, allowlist: "all" as const, now: NOW, appId: APP, alerts: { url: "https://discord.com/api/webhooks/1/x", fetchImpl } };

    const dry = await quietly(() => runCron(deps, { dryRun: true }));
    assert.deepEqual([dry.status, dry.pruned, dry.wouldPost], ["ok", [GONE], [KEEP, UNKNOWN, NOCHAN]]);
    assert.equal(await count(owner, "regions", `owner_guild_id = '${GONE}'`), 1, "a dry run deletes nothing");

    const original = console.error;
    console.error = () => {};
    let run;
    try {
      run = await runCron(deps);
    } finally {
      console.error = original;
    }
    assert.deepEqual([run.status, run.pruned, run.pruneError, run.posted], ["ok", [GONE], undefined, [KEEP]]);
    assert.deepEqual(run.failed, [{ guildId: UNKNOWN, error: "DiscordError code=10004 status=404" }, { guildId: NOCHAN, error: "DiscordError code=10003 status=404" }]);
    assert.deepEqual(posted, ["chan-g"]);
    // The departed server and the one Discord no longer knows are gone, with regions, places and cooldowns.
    assert.deepEqual(
      (await owner<{ guild_id: string; channel_id: string | null; posted: string | null }[]>`select guild_id, channel_id, last_posted_month::text as posted from guild_configs order by 1`).map((r) => Object.values(r)),
      [[KEEP, "chan-g", "2026-10-01"], [BLOCKED, "chan-blocked", null], [NOCHAN, null, null]],
    );
    assert.deepEqual([await count(owner, "regions", `owner_guild_id = '${GONE}'`), await count(owner, "guild_cooldowns", `guild_id = '${GONE}'`), await count(owner, "region_places")], [0, 0, 2]);
    // The outcome of each post is stored, and the alerts were recorded and sent as the app role.
    assert.deepEqual(
      (await owner<{ guild_id: string; error: string | null; posted: boolean }[]>`select guild_id, last_post_error as error, last_post_at is not null as posted from guild_configs order by 1`).map((r) => Object.values(r)),
      [[KEEP, null, true], [BLOCKED, null, false], [NOCHAN, "channel_gone", false]],
    );
    assert.ok(hook.some((m) => m.includes("post failed: channel_gone (Discord 10003)")), hook.join(" | "));
    assert.ok(hook.some((m) => m.includes("post failed: server_gone (Discord 10004)")), hook.join(" | "));
    assert.ok(hook.some((m) => m.startsWith("Field Report: October 2026 report finished: 1 server posted, 1 failed")), hook.join(" | "));
    assert.equal(await count(owner, "ops_alerts"), hook.length);
    const sentBefore = hook.length;
    // Again: nothing left to do, and before the post day it only cleans up.
    assert.deepEqual((await quietly(() => runCron(deps))).posted, []);
    assert.equal(hook.length, sentBefore, "nothing is alerted twice in a day");
    assert.equal((await quietly(() => runCron({ ...deps, now: new Date("2026-11-03T08:30:00Z") }))).status, "before_post_day");
  });

  test("app role: everything else is refused", async () => {
    // Tables it may not read, and every write the classification does not list.
    for (const [table, access] of Object.entries(TABLE_ACCESS)) {
      if (!access.app.select) await refused(app, `select * from ${table}`);
      if (!access.app.insert) await refused(app, `insert into ${table} default values`);
      if (!access.app.delete) await refused(app, `delete from ${table} where false`);
      await refused(app, `truncate ${table}`);
    }
    for (const statement of [
      // Ingestion's tables and the player data.
      "update players set display_name = 'x'", "update entries set leader = 'x'", "update tournaments set name = 'x'", "update event_winners set winner_commander = 'x'",
      "update player_optouts set note = 'x'", `delete from player_optouts where player_id = '${OPTED}'`, `insert into player_optouts (player_id) values ('${account(5)}')`,
      `insert into players (player_id, display_name) values ('${account(99)}', 'x')`, "delete from entries", "delete from tournaments", "delete from event_winners",
      "update refresh_runs set success = true", "insert into refresh_runs (started_at, first_month, last_month) values (now(), '2026-10-01', '2026-10-01')",
      "update ingest_log set has_players = false", "update pair_commanders set name = 'x'", "update commander_colors set colors = 'W'", "update region_members set country_code = 'XX'",
      "update populated_places set name = 'x'", "update series_overrides set note = 'x'", "update schema_migrations set filename = 'x'",
      // The blocklist is read-only for it: it can't unblock a server or block one.
      "delete from guild_blocklist", "update guild_blocklist set reason = 'x'", "insert into guild_blocklist (guild_id) values ('1')",
      // Places are added and removed, never edited; a standard region can't be changed or created.
      "update region_places set label = 'x'", "update regions set display_name = 'x' where id = 'global'", "update regions set display_name = 'x' where owner_guild_id is not null",
      "insert into regions (id, display_name, type, source, selectable) values ('zz', 'Zz', 'country', 'auto', true)",
    ]) await refused(app, statement);
    // Deleting a standard region is not an error: the policy leaves it nothing to delete.
    assert.equal((await app`delete from regions where id = 'europe'`).count, 0);
    assert.equal((await app`delete from regions where owner_guild_id is null`).count, 0);
    assert.equal(await count(owner, "regions", "id = 'europe'"), 1);

    for (const statement of DDL) await refused(app, statement);
    // The one thing left to both: a temporary table, which only its own session can see (see docs/deploy.md).
    await app.begin(async (tx) => { await tx.unsafe("create temporary table zz_scratch (id integer) on commit drop"); });
    assert.deepEqual(await accessProblems(owner), [], "nothing the tests did changed a grant or a policy");
  });
});
