// The blocklist, the cooldowns, the preview cache, the ceilings and the daily clean-up, against a real Postgres.
//
// Skipped unless TEST_DATABASE_URL is set. Unlike the other database tests, this file creates a database of its
// own on that server (and drops it afterwards): the ceilings count every server and every custom region in the
// installation, and the clean-up deletes whatever Discord does not list, so in the shared database these tests
// would race with the other files. The login in TEST_DATABASE_URL must be able to create a database.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Sql } from "../scripts/lib/db";
import { addBlock, listBlocks, removeBlock } from "../scripts/lib/blocklist";
import type { Limits } from "../src/server/config";
import { DiscordError } from "../src/server/discord";
import { NO_LIMITS, REPLIES, resetBlocklistCache, takeSlot } from "../src/server/guard";
import { postCacheSize, resetPostCache } from "../src/server/post-cache";
import { createDatabase, migrate, open, withClusterLock, type OwnDatabase } from "./helpers/own-database";

const base = process.env.TEST_DATABASE_URL;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP = "1";
const SENDER = { application_id: APP, member: { permissions: "32" } };

describe("hardening against Postgres", { skip: base ? false : "TEST_DATABASE_URL not set" }, () => {
  let db: OwnDatabase;
  let sql: Sql;
  /** Statements sent to the database since it was last set to 0. */
  let queries = 0;
  let clock = Date.parse("2050-03-10T12:00:00Z");
  const now = () => new Date(clock);
  const later = (seconds: number) => { clock += seconds * 1000; };

  type Payload = { content?: string; embeds?: { title?: string }[] };
  const edits: Payload[] = [];
  const posted: string[] = [];
  let listed: string[] | Error = [];
  let failPosts: Record<string, DiscordError> = {};
  const discord = {
    createMessage: async (channelId: string) => {
      if (failPosts[channelId]) throw failPosts[channelId];
      posted.push(channelId);
    },
    editOriginal: async (_app: string, _token: string, payload: Payload) => { edits.push(payload); },
    listGuildIds: async () => {
      if (listed instanceof Error) throw listed;
      return listed;
    },
    putCommands: async () => null,
    listAppEmojis: async () => [],
    createAppEmoji: async () => assert.fail("should not upload"),
    deleteAppEmoji: async () => assert.fail("should not delete"),
  };

  type Opt = { name: string; type: number; value: string | number; focused?: boolean };
  const text = (name: string, value: string): Opt => ({ name, type: 3, value });
  const textChannel = (id: string) => ({ channels: { [id]: { id, type: 0 } } });
  /** Runs a slash command to completion and returns the reply: its text, or its embeds for a preview. */
  const say = async (limits: Partial<Limits>, guild: string, name: string, sub?: string, options: Opt[] = [], extra: { resolved?: object; allowlist?: Set<string> | "all" } = {}) => {
    const { handleInteraction } = await import("../src/server/interactions");
    const r = await handleInteraction(
      { type: 2, token: "tok", ...SENDER, guild_id: guild, data: { name, options: sub ? [{ name: sub, type: 1, options }] : undefined, resolved: extra.resolved as never } },
      { sql: () => sql, discord, appId: APP, limits, allowlist: extra.allowlist ?? "all", now },
    );
    const before = edits.length;
    await r.background?.();
    const immediate = (r.response as { data?: { content?: string } }).data?.content;
    return edits.length > before ? edits.at(-1)! : { content: immediate };
  };
  const choices = async (limits: Partial<Limits>, guild: string, typed: string) => {
    const { handleInteraction } = await import("../src/server/interactions");
    const r = await handleInteraction(
      { type: 4, token: "tok", ...SENDER, guild_id: guild, data: { name: "region", options: [{ name: "set", type: 1, options: [{ ...text("region", typed), focused: true }] }] } },
      { sql: () => sql, discord, appId: APP, limits, allowlist: "all", now },
    );
    return (r.response as { data: { choices: { name: string; value: string }[] } }).data.choices;
  };
  const cron = async (opts: { dryRun?: boolean; monthOverride?: string } = {}, deps: { allowlist?: Set<string> | "all"; limits?: Partial<Limits> } = {}) => {
    const { runCron } = await import("../src/server/cron");
    return runCron({ sql, discord, allowlist: deps.allowlist ?? "all", now: now(), limits: deps.limits }, opts);
  };
  const servers = async () => (await sql<{ guild_id: string }[]>`select guild_id from guild_configs order by 1`).map((r) => r.guild_id);
  const customRegions = async () => (await sql<{ n: number }[]>`select count(*)::int as n from regions where owner_guild_id is not null`)[0]!.n;
  /** A successful refresh that makes the month before `clock` postable. */
  const recordRefresh = async () => {
    const month = new Date(Date.UTC(now().getUTCFullYear(), now().getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const finished = new Date(clock - 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, first_month, last_month) values (${finished}, ${finished}, true, ${month}::date, ${month}::date)`;
  };
  /** Runs `fn` and returns what it wrote with console.error. */
  const errorLog = async (fn: () => Promise<unknown>) => {
    const original = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return lines.join("\n");
  };

  before(async () => {
    db = await createDatabase(base!, "hardening");
    sql = open(db.url, { max: 6, debug: () => { queries++; } });
    await withClusterLock(base!, () => migrate(sql));
  });
  after(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`delete from guild_configs`;
    await sql`delete from regions where owner_guild_id is not null`;
    await sql`delete from guild_cooldowns`;
    await sql`delete from guild_blocklist`;
    await sql`delete from refresh_runs`;
    await sql`delete from players`;
    resetBlocklistCache();
    resetPostCache();
    edits.length = 0;
    posted.length = 0;
    listed = [];
    failPosts = {};
    clock = Date.parse("2050-03-10T12:00:00Z");
  });

  // ---------- blocklist ----------

  test("a blocked server is refused in commands and autocomplete, whether the gate is open or lists it", async () => {
    const [BAD, GOOD] = ["300000000000000001", "300000000000000002"];
    assert.equal((await say(NO_LIMITS, BAD, "region", "set", [text("region", "global")])).content, "Region set to Global.\nNext: /channel set to choose where reports are posted.");
    assert.deepEqual(await addBlock(sql, BAD, "spam"), { added: true });

    for (const allowlist of ["all", new Set([BAD, GOOD])] as const) {
      for (const [name, sub, options] of [
        ["region", "show", []], ["region", "set", [text("region", "europe")]], ["region", "create", [text("name", "Mine")]],
        ["region", "list", []], ["preview", undefined, []], ["channel", "set", [text("channel", "chan-1")]],
      ] as const) {
        const reply = await say(NO_LIMITS, BAD, name, sub, [...options], { allowlist, resolved: textChannel("chan-1") });
        assert.equal(reply.content, REPLIES.blocked, `${name} ${sub ?? ""}`);
        assert.equal(reply.embeds, undefined);
      }
      assert.match((await say(NO_LIMITS, GOOD, "region", "show", [], { allowlist })).content!, /^Region: Global/);
    }
    assert.deepEqual(await choices(NO_LIMITS, BAD, "glo"), []);
    assert.deepEqual((await choices(NO_LIMITS, GOOD, "glo")).map((c) => c.value), ["global"]);
    // Nothing a blocked server sent was acted on: its region is what it was, no custom region, no message posted.
    assert.equal((await sql<{ region_id: string }[]>`select region_id from guild_configs where guild_id = ${BAD}`)[0]!.region_id, "global");
    assert.equal(await customRegions(), 0);
    assert.deepEqual(posted, []);

    // Lifting the block restores the server as it was.
    assert.equal(await removeBlock(sql, BAD), true);
    assert.match((await say(NO_LIMITS, BAD, "region", "show")).content!, /^Region: Global/);
  });

  test("a running instance sees a new block within its cache period, and no later", async () => {
    const G = "300000000000000003";
    const limits = { ...NO_LIMITS, blocklistCacheSeconds: 60 };
    assert.match((await say(limits, G, "region", "show")).content!, /^Region: Global/);
    await addBlock(sql, G);
    later(59);
    assert.match((await say(limits, G, "region", "show")).content!, /^Region: Global/, "still the cached list");
    later(1);
    assert.equal((await say(limits, G, "region", "show")).content, REPLIES.blocked);
    await removeBlock(sql, G);
    later(60);
    assert.match((await say(limits, G, "region", "show")).content!, /^Region: Global/);
  });

  test("the cron posts nothing to a blocked server, with the gate open or closed, and posts once it is unblocked", async () => {
    const [BAD, GOOD] = ["300000000000000004", "300000000000000005"];
    await sql`insert into guild_configs (guild_id, region_id, channel_id) values (${BAD}, 'global', 'chan-bad'), (${GOOD}, 'global', 'chan-good')`;
    await recordRefresh();
    await addBlock(sql, BAD, "abuse");
    listed = [BAD, GOOD];

    const dry = await cron({ dryRun: true });
    assert.deepEqual(dry.wouldPost, [GOOD]);
    for (const allowlist of ["all", new Set([BAD, GOOD])] as const) {
      const run = await cron({}, { allowlist });
      assert.equal(run.status, "ok");
      assert.ok(!run.posted.includes(BAD) && !run.alreadyClaimed.includes(BAD) && run.failed.length === 0);
    }
    assert.deepEqual(posted, ["chan-good"]);
    const [bad] = await sql<{ last_posted_month: Date | null }[]>`select last_posted_month from guild_configs where guild_id = ${BAD}`;
    assert.equal(bad!.last_posted_month, null, "a blocked server is not claimed");
    // A block is not a departure: the server's settings stay, and so does the block when the server is cleaned up.
    assert.deepEqual(await servers(), [BAD, GOOD]);

    await removeBlock(sql, BAD);
    assert.deepEqual((await cron()).posted, [BAD]);
    assert.deepEqual(posted, ["chan-good", "chan-bad"]);
  });

  test("npm run blocklist: add, list and remove by server id; safe to repeat; ids are checked", async () => {
    const cli = (...args: string[]) => {
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/blocklist.ts", ...args], { cwd: ROOT, env: { ...process.env, DATABASE_URL: db.url }, encoding: "utf8" });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    const G = "300000000000000006";
    assert.match(cli("add", G, "--reason", "posted\nspam").out, new RegExp(`^Blocked ${G}\\.`));
    assert.match(cli("add", G).out, new RegExp(`^${G} was already blocked\\.\\s*$`));
    assert.deepEqual((await listBlocks(sql)).map((b) => [b.guildId, b.reason]), [[G, "posted spam"]], "a repeat without a reason keeps the first reason");
    assert.match(cli("add", G, "--reason", "raided").out, /The reason was updated\./);
    const list = cli("list");
    assert.match(list.out, new RegExp(`^${G}\\t\\d{4}-\\d{2}-\\d{2}\\traided\\r?\\n1 blocked server\\(s\\)\\.`));
    assert.match(cli("remove", G).out, new RegExp(`^Removed the block on ${G}\\.`));
    assert.match(cli("remove", G).out, new RegExp(`^No block found for ${G}\\.`));
    assert.match(cli("list").out, /^0 blocked server\(s\)\./);
    for (const bad of [["add", "not-an-id"], ["add", "123"], ["remove", "12345678901234567890123"], ["add"], ["ban", G], []]) {
      const r = cli(...bad);
      assert.equal(r.status, 1, bad.join(" "));
      assert.match(r.err, /guild_id must be a Discord server id|usage: blocklist/);
    }
    assert.deepEqual(await listBlocks(sql), []);
  });

  // ---------- cooldowns ----------

  test("/preview: once per server per cooldown, and the reply says how long to wait", async () => {
    const [A, B] = ["310000000000000001", "310000000000000002"];
    const limits = { ...NO_LIMITS, previewCooldownSeconds: 30 };
    assert.ok((await say(limits, A, "preview")).embeds, "the first preview is shown");
    assert.deepEqual(await say(limits, A, "preview"), { content: "You can run /preview again in 30 seconds." });
    later(12);
    assert.deepEqual(await say(limits, A, "preview"), { content: "You can run /preview again in 18 seconds." });
    assert.ok((await say(limits, B, "preview")).embeds, "another server has its own cooldown");
    later(17);
    assert.deepEqual(await say(limits, A, "preview"), { content: "You can run /preview again in 1 second." });
    later(1);
    assert.ok((await say(limits, A, "preview")).embeds, "shown again once the cooldown has passed");
    // Refused previews did not extend the wait: the window started at the last preview that was shown.
    const [row] = await sql<{ uses: number; window_start: Date }[]>`select uses, window_start from guild_cooldowns where guild_id = ${A} and action = 'preview'`;
    assert.deepEqual([row!.uses, row!.window_start.getTime()], [1, clock]);
  });

  test("region changes: create, add, remove and delete share one limit per server; reading and choosing are free", async () => {
    const [A, B] = ["310000000000000003", "310000000000000004"];
    const limits = { ...NO_LIMITS, regionChangesPerWindow: 4, regionChangeWindowSeconds: 600 };
    const refused = /^This server has changed its regions a lot in a short time\. Try again in (\d+ (?:seconds?|minutes?))\.$/;
    assert.match((await say(limits, A, "region", "create", [text("name", "One")])).content!, /^Created One\./);
    later(60);
    assert.match((await say(limits, A, "region", "add", [text("place", "r:europe")])).content!, /^One: added 1 place/);
    assert.match((await say(limits, A, "region", "remove", [text("place", "Europe")])).content!, /^One: removed 1 place/);
    assert.match((await say(limits, A, "region", "delete", [text("region", "One")])).content!, /^Deleted One\./);
    for (const [sub, options] of [["create", [text("name", "Two")]], ["add", [text("place", "r:asia")]], ["remove", [text("place", "Asia")]], ["delete", [text("region", "Two")]]] as const) {
      const reply = (await say(limits, A, "region", sub, [...options])).content!;
      assert.equal(refused.exec(reply)?.[1], "9 minutes", `${sub}: ${reply}`);
    }
    assert.equal(await customRegions(), 0, "a refused create creates nothing");
    // Commands that change no region are not counted and not refused.
    assert.match((await say(limits, A, "region", "list")).content!, /^This server has no custom regions/);
    assert.match((await say(limits, A, "region", "show")).content!, /^Region: Global/);
    assert.match((await say(limits, A, "region", "set", [text("region", "europe")])).content!, /^Region set to Europe\./);
    assert.match((await say(limits, B, "region", "create", [text("name", "Theirs")])).content!, /^Created Theirs\./, "another server has its own limit");
    later(539);
    assert.equal(refused.exec((await say(limits, A, "region", "create", [text("name", "Two")])).content!)?.[1], "1 second");
    later(1);
    assert.match((await say(limits, A, "region", "create", [text("name", "Two")])).content!, /^Created Two\./);
  });

  test("a cooldown slot cannot be taken twice by commands that arrive together", async () => {
    const G = "310000000000000005";
    const results = await Promise.all(Array.from({ length: 12 }, () => takeSlot(sql, G, "region_change", now(), 3, 600)));
    assert.equal(results.filter((r) => r === null).length, 3);
    assert.ok(results.filter((r) => r !== null).every((r) => r === 600));
    assert.equal(await takeSlot(sql, G, "region_change", now(), 0, 600), null, "a limit of 0 means no limit");
    assert.equal(await takeSlot(sql, G, "preview", now(), 1, 0), null, "a window of 0 means no limit");
  });

  // ---------- the preview cache ----------

  test("a repeated /preview reuses the post data; new data, an opt-out, a region edit and time each reload it; the cron never uses it", async () => {
    const [A, B] = ["320000000000000001", "320000000000000002"];
    const limits = { ...NO_LIMITS, postCacheSeconds: 300, postCacheEntries: 2 };
    const preview = async (guild: string) => {
      queries = 0;
      const reply = await say(limits, guild, "preview");
      return { embeds: reply.embeds!, queries };
    };
    const first = await preview(A);
    const again = await preview(A);
    // A hit costs three statements: the blocklist, the server's region, and the fingerprint.
    assert.equal(again.queries, 3, `a repeat ran ${again.queries} statements; the first ran ${first.queries}`);
    assert.ok(first.queries >= again.queries + 8, `the first preview ran ${first.queries} statements`);
    assert.deepEqual(again.embeds, first.embeds, "the same post");
    const hit = again.queries;
    const miss = first.queries;

    // A new successful refresh: the data may have changed.
    await recordRefresh();
    assert.equal((await preview(A)).queries, miss, "reloaded after a refresh");
    assert.equal((await preview(A)).queries, hit);
    // A failed or unfinished refresh changes nothing.
    await sql`insert into refresh_runs (started_at, first_month, last_month) values (${now()}, '2050-02-01', '2050-02-01')`;
    assert.equal((await preview(A)).queries, hit);

    // A name that became hidden (an opt-out blanks the stored name): the next preview is built again at once.
    await sql`insert into players (player_id, display_name) values (${"p".repeat(28)}, 'Visible Name')`;
    assert.equal((await preview(A)).queries, hit, "a new visible player is not a reason to reload");
    await sql`update players set display_name = null where player_id = ${"p".repeat(28)}`;
    assert.equal((await preview(A)).queries, miss, "reloaded after a name was hidden");

    // Time.
    later(299);
    assert.equal((await preview(A)).queries, hit);
    later(1);
    assert.equal((await preview(A)).queries, miss, "reloaded after the cache period");

    // A custom region: an edit is seen by the next preview, whichever instance made it.
    await say(NO_LIMITS, B, "region", "create", [text("name", "Mine")]);
    await say(NO_LIMITS, B, "region", "add", [text("place", "r:europe")]);
    await say(NO_LIMITS, B, "region", "set", [text("region", "Mine")]);
    const custom = await preview(B);
    assert.match(custom.embeds[0]!.title!, /^Mine — cEDH meta/);
    assert.equal((await preview(B)).queries, hit);
    later(1);
    await say(NO_LIMITS, B, "region", "add", [text("place", "r:asia")]);
    assert.ok((await preview(B)).queries > hit, "reloaded after a place was added");
    assert.equal((await preview(B)).queries, hit);
    await say(NO_LIMITS, B, "region", "remove", [text("place", "Europe")]);
    assert.ok((await preview(B)).queries > hit, "reloaded after a place was removed");

    // At most postCacheEntries regions are kept.
    await say(NO_LIMITS, A, "region", "set", [text("region", "europe")]);
    await preview(A);
    await say(NO_LIMITS, A, "region", "set", [text("region", "asia")]);
    await preview(A);
    assert.equal(postCacheSize(), 2);

    // The cron composes from fresh data, whatever a preview cached a moment ago.
    await sql`update guild_configs set channel_id = 'chan-a' where guild_id = ${A}`;
    await preview(A);
    listed = [A, B];
    queries = 0;
    const dry = await cron({ dryRun: true });
    assert.deepEqual(dry.wouldPost, [A]);
    assert.ok(queries >= miss - 2, `the cron ran ${queries} statements`);

    // With the cache off, every preview loads.
    assert.equal((await (async () => { queries = 0; await say(NO_LIMITS, A, "preview"); return queries; })()), miss - 1, "no fingerprint query, and the full load");
  });

  // ---------- ceilings ----------

  test("the ceiling on servers: a new server past it is told the bot is at capacity; servers with settings are unaffected", async () => {
    const [A, B, C] = ["330000000000000001", "330000000000000002", "330000000000000003"];
    const limits = { ...NO_LIMITS, maxServers: 2 };
    assert.match((await say(limits, A, "region", "set", [text("region", "global")])).content!, /^Region set to Global\./);
    assert.match((await say(limits, B, "channel", "set", [text("channel", "chan-b")], { resolved: textChannel("chan-b") })).content!, /^Reports will be posted in <#chan-b>/);
    assert.deepEqual(posted, ["chan-b"]);

    assert.equal((await say(limits, C, "region", "set", [text("region", "global")])).content, REPLIES.atCapacity);
    assert.equal((await say(limits, C, "channel", "set", [text("channel", "chan-c")], { resolved: textChannel("chan-c") })).content, REPLIES.atCapacity);
    assert.deepEqual(posted, ["chan-b"], "no confirmation message goes to a server that is then refused");
    assert.deepEqual(await servers(), [A, B]);
    // Commands that store nothing still answer.
    assert.match((await say(limits, C, "region", "show")).content!, /^Region: Global/);
    assert.ok((await say(limits, C, "preview")).embeds);

    // Servers that already have settings change them as before.
    assert.match((await say(limits, A, "region", "set", [text("region", "europe")])).content!, /^Region set to Europe\./);
    assert.match((await say(limits, A, "channel", "set", [text("channel", "chan-a")], { resolved: textChannel("chan-a") })).content!, /^Reports will be posted in <#chan-a>/);
    assert.match((await say(limits, B, "region", "set", [text("region", "asia")])).content!, /^Region set to Asia\./);

    // A place frees up when a server's data is deleted.
    await sql`delete from guild_configs where guild_id = ${B}`;
    assert.match((await say(limits, C, "region", "set", [text("region", "global")])).content!, /^Region set to Global\./);
    assert.deepEqual(await servers(), [A, C]);
  });

  test("the ceilings hold when servers arrive together", async () => {
    const newcomers = Array.from({ length: 6 }, (_, k) => `33000000000000010${k}`);
    await sql`insert into guild_configs (guild_id) values ('330000000000000100')`;
    const replies = await Promise.all(newcomers.slice(1).map((g) => say({ ...NO_LIMITS, maxServers: 2 }, g, "region", "set", [text("region", "europe")])));
    assert.equal(replies.filter((r) => r.content?.startsWith("Region set to Europe.")).length, 1);
    assert.equal(replies.filter((r) => r.content === REPLIES.atCapacity).length, 4);
    assert.equal((await servers()).length, 2);

    const created = await Promise.all(newcomers.map((g) => say({ ...NO_LIMITS, maxCustomRegions: 2 }, g, "region", "create", [text("name", "Mine")])));
    assert.equal(created.filter((r) => r.content?.startsWith("Created Mine.")).length, 2);
    assert.equal(created.filter((r) => r.content === REPLIES.atCapacity).length, 4);
    assert.equal(await customRegions(), 2);
  });

  test("the ceiling on custom regions counts every server's; deleting one makes room", async () => {
    const [A, B, C] = ["330000000000000201", "330000000000000202", "330000000000000203"];
    const limits = { ...NO_LIMITS, maxCustomRegions: 2 };
    assert.match((await say(limits, A, "region", "create", [text("name", "First")])).content!, /^Created First\./);
    assert.match((await say(limits, B, "region", "create", [text("name", "Second")])).content!, /^Created Second\./);
    assert.equal((await say(limits, C, "region", "create", [text("name", "Third")])).content, REPLIES.atCapacity);
    assert.equal((await say(limits, A, "region", "create", [text("name", "Another")])).content, REPLIES.atCapacity);
    assert.equal(await customRegions(), 2);
    // Existing regions are edited as before, and a request refused for its own reasons says so, not "at capacity".
    assert.match((await say(limits, A, "region", "add", [text("place", "r:europe")])).content!, /^First: added 1 place/);
    assert.match((await say(limits, A, "region", "create", [text("name", "First")])).content!, /already has a region called First/);
    assert.match((await say(limits, A, "region", "delete", [text("region", "First")])).content!, /^Deleted First\./);
    assert.match((await say(limits, C, "region", "create", [text("name", "Third")])).content!, /^Created Third\./);
  });

  // ---------- caps and what reaches the log ----------

  test("a center id too long for the database is 'not found', not an error with the typed digits in the log", async () => {
    const G = "340000000000000001";
    await say(NO_LIMITS, G, "region", "create", [text("name", "Around")]);
    const digits = "9".repeat(20);
    let reply = "";
    const log = await errorLog(async () => { reply = (await say(NO_LIMITS, G, "region", "add", [text("around", `n:${digits}`), { name: "km", type: 4, value: 50 }])).content!; });
    assert.equal(log, "", "nothing is logged");
    assert.notEqual(reply, REPLIES.failed);
    assert.match(reply, /^Around: nothing added/);
    assert.ok(!reply.includes(digits), "the id is not echoed");
  });

  test("/region remove reads at most 60 items of a typed list and says how many it left", async () => {
    const G = "340000000000000002";
    await say(NO_LIMITS, G, "region", "create", [text("name", "Big")]);
    await say(NO_LIMITS, G, "region", "add", [text("place", "r:europe"), text("place2", "r:asia")]);
    const list = [...Array.from({ length: 60 }, (_, k) => `Nowhere${k}`), "Europe", "Asia", "Oceania"].join("; ");
    assert.ok(list.length <= 1500);
    const reply = (await say(NO_LIMITS, G, "region", "remove", [text("list", list)])).content!;
    assert.match(reply, /^Big: nothing removed \(2 places\)\./);
    assert.match(reply, /Only the first items of the list were read; 3 more were not\./);
    assert.match((await say(NO_LIMITS, G, "region", "remove", [text("list", "Europe; Asia")])).content!, /^Big: removed 2 places \(0 left\)\./);
  });

  // ---------- the daily clean-up ----------

  /** Six servers with settings; the first also owns a custom region with a place, a cooldown record and a block. */
  const P = Array.from({ length: 6 }, (_, k) => `35000000000000000${k}`);
  const seedServers = async () => {
    for (const g of P) await sql`insert into guild_configs (guild_id, region_id) values (${g}, 'global')`;
    await say(NO_LIMITS, P[0]!, "region", "create", [text("name", "Leaving")]);
    await say(NO_LIMITS, P[0]!, "region", "add", [text("place", "r:europe")]);
    await say(NO_LIMITS, P[0]!, "region", "set", [text("region", "Leaving")]);
    await takeSlot(sql, P[0]!, "preview", now(), 1, 30);
    await addBlock(sql, P[0]!, "left after abuse");
    edits.length = 0;
  };
  const known = async () => ({
    configs: await servers(),
    regions: (await sql<{ g: string }[]>`select owner_guild_id as g from regions where owner_guild_id is not null order by 1`).map((r) => r.g),
    places: (await sql<{ n: number }[]>`select count(*)::int as n from region_places`)[0]!.n,
    cooldowns: (await sql<{ g: string }[]>`select guild_id as g from guild_cooldowns order by 1`).map((r) => r.g),
    blocks: (await listBlocks(sql)).map((b) => b.guildId),
  });

  test("clean-up runs before the post day and before the data is ready, and deletes a departed server's settings, regions and cooldowns", async () => {
    await seedServers();
    assert.deepEqual(await known(), { configs: P, regions: [P[0]], places: 1, cooldowns: [P[0]], blocks: [P[0]] });

    // The 3rd of the month: nothing is posted before the 7th, and the clean-up still runs.
    clock = Date.parse("2050-03-03T08:30:00Z");
    listed = P.slice(1);
    const early = await cron();
    assert.equal(early.status, "before_post_day");
    assert.deepEqual(early.pruned, [P[0]]);
    assert.deepEqual([early.pruneError, early.pruneSkipped], [undefined, undefined]);
    // Everything the server owned is gone; the block is not the server's data and stays.
    assert.deepEqual(await known(), { configs: P.slice(1), regions: [], places: 0, cooldowns: [], blocks: [P[0]] });

    // The 10th, with no refresh recorded: no post, and the clean-up still runs.
    clock = Date.parse("2050-03-10T08:30:00Z");
    listed = P.slice(2);
    const stale = await cron();
    assert.equal(stale.status, "data_not_ready");
    assert.deepEqual(stale.pruned, [P[1]]);
    assert.deepEqual(await servers(), P.slice(2));

    // A server that only ever created a region, or only has a cooldown record, is cleaned up too.
    await sql`insert into regions (id, display_name, type, source, selectable, owner_guild_id) values ('g:350000000000000090:1', 'Orphan', 'custom', 'guild', false, '350000000000000090')`;
    await takeSlot(sql, "350000000000000091", "preview", now(), 1, 30);
    const orphans = await cron();
    assert.deepEqual(orphans.pruned, ["350000000000000090", "350000000000000091"]);
    assert.equal(await customRegions(), 0);

    // With the data ready it runs as before, ahead of the posts.
    await recordRefresh();
    await sql`update guild_configs set channel_id = 'chan-' || guild_id`;
    listed = P.slice(3);
    const ready = await cron();
    assert.equal(ready.status, "ok");
    assert.deepEqual(ready.pruned, [P[2]]);
    assert.deepEqual(ready.posted, P.slice(3));
    assert.ok(!posted.includes(`chan-${P[2]}`), "a departed server gets no post");
  });

  test("a dry run deletes nothing and says what it would delete", async () => {
    await seedServers();
    listed = P.slice(1);
    const dry = await cron({ dryRun: true });
    assert.deepEqual(dry.pruned, [P[0]]);
    assert.deepEqual(await known(), { configs: P, regions: [P[0]], places: 1, cooldowns: [P[0]], blocks: [P[0]] });
  });

  test("nothing is deleted when the server list can't be read, is empty, or is missing most servers at once", async () => {
    await seedServers();
    await recordRefresh();
    const everything = await known();

    // Discord could not be asked. The summary and the log name the kind of error, not what it said.
    listed = Object.assign(new DiscordError(401, 0, "401: Unauthorized for token abc.def.ghi"), {});
    let failed = await cron();
    const log = await errorLog(async () => { failed = await cron(); });
    assert.equal(failed.pruneError, "DiscordError code=0 status=401");
    assert.deepEqual([failed.pruned, failed.pruneSkipped], [[], undefined]);
    assert.match(log, /^cron: clean-up failed: DiscordError code=0 status=401/);
    assert.ok(!log.includes("abc.def.ghi") && !log.includes("Unauthorized"));
    assert.deepEqual(await known(), everything);

    // Discord answered with no servers at all: a wrong token looks like this.
    listed = [];
    const empty = await cron();
    assert.deepEqual([empty.pruned, empty.pruneSkipped, empty.pruneHeld, empty.pruneError], [[], "no_servers_listed", 6, undefined]);
    assert.deepEqual(await known(), everything);

    // Five of six servers missing in one run: held back.
    listed = [P[5]!];
    const most = await cron();
    assert.deepEqual([most.pruned, most.pruneSkipped, most.pruneHeld], [[], "too_many_at_once", 5]);
    assert.deepEqual(await known(), everything);
    assert.equal(most.status, "ok", "posting goes on");

    // The valve is about the share and the number: four of six is under its minimum of five servers, so it runs.
    listed = [P[4]!, P[5]!];
    const four = await cron();
    assert.deepEqual([four.pruned, four.pruneSkipped], [P.slice(0, 4), undefined]);
    assert.deepEqual(await servers(), P.slice(4));
  });

  test("the valve's numbers are the configured ones", async () => {
    for (const g of P) await sql`insert into guild_configs (guild_id, region_id) values (${g}, 'global')`;
    // Exactly half missing is not "more than half".
    listed = P.slice(3);
    const half = await cron({ dryRun: true }, { limits: { pruneShareMinServers: 3 } });
    assert.deepEqual([half.pruned, half.pruneSkipped], [P.slice(0, 3), undefined]);
    listed = P.slice(4);
    const moreThanHalf = await cron({ dryRun: true }, { limits: { pruneShareMinServers: 3 } });
    assert.deepEqual([moreThanHalf.pruned, moreThanHalf.pruneSkipped, moreThanHalf.pruneHeld], [[], "too_many_at_once", 4]);
    const allowed = await cron({ dryRun: true }, { limits: { pruneMaxShare: 0.9 } });
    assert.deepEqual(allowed.pruned, P.slice(0, 4));
  });

  test("a post that finds the server gone deletes its data at once, even while the clean-up is held back", async () => {
    await seedServers();
    await recordRefresh();
    await sql`update guild_configs set channel_id = 'chan-' || guild_id`;
    await removeBlock(sql, P[0]!);
    // The clean-up can't run (no list), and Discord answers "unknown guild" for one server's channel.
    listed = new Error("no list");
    failPosts = { [`chan-${P[0]}`]: new DiscordError(404, 10004, "Unknown Guild") };
    let run = await cron({ dryRun: true });
    await errorLog(async () => { run = await cron(); });
    assert.equal(run.pruneError, "Error");
    assert.deepEqual(run.failed, [{ guildId: P[0], error: "DiscordError code=10004 status=404" }]);
    assert.deepEqual(run.posted, P.slice(1));
    assert.deepEqual(await known(), { configs: P.slice(1), regions: [], places: 0, cooldowns: [], blocks: [] });
  });
});
