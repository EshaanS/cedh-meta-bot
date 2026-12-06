// Posting capacity and failure alerts against a real Postgres: the cron composing several regions at once, the
// posting loop draining a hundred servers, a compose that hits the statement timeout, every operator alert and
// its once-a-day rule, a failing webhook, hostile names, and the stored outcome of the last post (/region show,
// /channel set).
//
// Skipped unless TEST_DATABASE_URL is set. Like test/hardening-db.test.ts this file creates a database of its own
// (and drops it afterwards): the monthly summary counts every server, and the clean-up deletes whatever Discord
// does not list. Post data comes from a fake loader built on a committed fixture (invented names), so composing
// takes a set time without stats; Discord and the webhook are fakes with latency.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Sql } from "../scripts/lib/db";
import type { PostData } from "../scripts/lib/post";
import { runPostLoop, type CronReply } from "../scripts/lib/post-loop";
import type { Limits } from "../src/server/config";
import type { CronDeps, CronSummary } from "../src/server/cron";
import { DiscordError } from "../src/server/discord";
import { NO_LIMITS } from "../src/server/guard";
import { createDatabase, migrate, open, withClusterLock, type OwnDatabase } from "./helpers/own-database";

const base = process.env.TEST_DATABASE_URL;
const APP = "1";
const SENDER = { application_id: APP, member: { permissions: "32" } };
const MONTH = "2050-02";
const POST_DAY = Date.parse("2050-03-07T09:00:00Z");
const HOOK = "https://discord.com/api/webhooks/42/alerts-token-Secret";
const FIXTURE = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/pacific-northwest-2026-10.json", import.meta.url)), "utf8")) as PostData;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A fixed spread between lo and hi for item i, so runs are repeatable. */
const spread = (i: number, lo: number, hi: number) => lo + (((i * 7919) % 100) / 100) * (hi - lo);
const guildId = (i: number) => String(500000000000000000n + BigInt(i));

describe("capacity and alerts against Postgres", { skip: base ? false : "TEST_DATABASE_URL not set" }, () => {
  let db: OwnDatabase;
  let sql: Sql;
  let clock = POST_DAY;
  const now = () => new Date(clock);

  // ---------- fakes ----------
  /** Posts by channel, in order. */
  let sent: string[] = [];
  let failPosts: Record<string, () => Error> = {};
  let postLatency: [number, number] = [0, 0];
  /** Discord's server list: every server with settings, unless set. */
  let listed: string[] | Error | null = null;
  const discord = {
    createMessage: async (channelId: string) => {
      const n = Number(channelId.replace(/\D/g, "")) || 0;
      if (postLatency[1] > 0) await sleep(spread(n, ...postLatency));
      const fail = failPosts[channelId];
      if (fail) throw fail();
      sent.push(channelId);
    },
    editOriginal: async (_app: string, _token: string, payload: { content?: string }) => { edits.push(payload.content ?? ""); },
    listGuildIds: async () => {
      if (listed instanceof Error) throw listed;
      if (listed) return listed;
      return (await sql<{ guild_id: string }[]>`select guild_id from guild_configs`).map((r) => r.guild_id);
    },
    putCommands: async () => null,
    listAppEmojis: async () => [],
    createAppEmoji: async () => assert.fail("should not upload"),
    deleteAppEmoji: async () => assert.fail("should not delete"),
  };
  const edits: string[] = [];

  /** The operator's webhook: what it was sent, and how it answers. */
  let alerts: string[] = [];
  let hook: "ok" | "500" | "throw" | "hang" = "ok";
  let hookCalls = 0;
  const webhookFetch = (async (_url: string | URL, init?: RequestInit) => {
    hookCalls++;
    if (hook === "throw") throw new TypeError("fetch failed");
    if (hook === "hang") return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    if (hook === "500") return new Response("{}", { status: 500 });
    alerts.push((JSON.parse(String(init?.body)) as { content: string }).content);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  /** Post data for a region: the fixture under the region's id, after `latency` ms. `fail` decides per call. */
  let composeLatency: [number, number] = [0, 0];
  let composeFail: (regionId: string) => Promise<void> = async () => {};
  let composed: string[] = [];
  let hostile = false;
  const loadPost = async (s: Sql, regionId: string, month: string): Promise<PostData> => {
    composed.push(regionId);
    const n = Number(regionId.replace(/\D/g, "")) || 0;
    if (composeLatency[1] > 0) await sleep(spread(n, ...composeLatency));
    await composeFail(regionId);
    const [r] = await s<{ label: string }[]>`select display_name as label from regions where id = ${regionId}`;
    const data: PostData = { ...FIXTURE, month, region: { id: regionId, label: r?.label ?? regionId } };
    if (!hostile) return data;
    // Every name a post can carry: players, events, commanders (also as a pair), and a Discord-style mention.
    const cmd = "Evil Commander, the Leaked / Evil Partner <@123>";
    return {
      ...data,
      results: data.results.map((x) => ({ ...x, eventName: "Evil Event @everyone", winnerName: "Evil Player <@&1>", resultCommanders: cmd })),
      topPlayers: data.topPlayers.map((p) => ({ ...p, name: "Evil Player", commander: cmd })),
      risingPlayers: data.risingPlayers.map((p) => ({ ...p, name: "Evil Riser", eventName: "Evil Event" })),
      topCutAppearances: data.topCutAppearances.map((c) => ({ ...c, commander: cmd })),
      metaShare: data.metaShare.map((c) => ({ ...c, commander: cmd })),
      ppg: data.ppg.map((c) => ({ ...c, commander: cmd })),
      conversion: data.conversion.map((c) => ({ ...c, commander: cmd })),
      trend: data.trend.map((c) => ({ ...c, commander: cmd })),
    };
  };

  const deps = (extra: Partial<CronDeps> = {}): CronDeps => ({
    sql, discord, allowlist: "all", now: now(), appId: APP, loadPost,
    alerts: { url: HOOK, fetchImpl: webhookFetch },
    limits: { ...NO_LIMITS, alertTimeoutMs: 300 },
    ...extra,
  });
  const cron = async (extra: Partial<CronDeps> = {}, opts: { dryRun?: boolean; timeBudgetMs?: number; monthOverride?: string } = {}) => {
    const { runCron } = await import("../src/server/cron");
    return quietly(() => runCron(deps(extra), opts));
  };
  const asReply = (s: CronSummary): CronReply => ({ http: 200, status: s.status, posted: s.posted.length, failed: s.failed.length, deferred: s.deferred.length, alreadyClaimed: s.alreadyClaimed.length });
  /** The posting loop against this database's cron, with no pause between calls. Returns the loop's result and every summary. */
  const loop = async (extra: Partial<CronDeps> = {}, opts: { maxRounds?: number } = {}) => {
    const summaries: CronSummary[] = [];
    const result = await runPostLoop({
      call: async () => { const s = await cron(extra); summaries.push(s); return asReply(s); },
      sleep: async () => {}, log: () => {},
    }, { pauseSeconds: 0, ...opts });
    return { result, summaries };
  };

  /** Runs fn with console.error silenced (failed posts and composes are logged by design). */
  async function quietly<T>(fn: () => Promise<T>): Promise<T> {
    const original = console.error;
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.error = original;
    }
  }

  // ---------- data ----------
  /** `servers` servers spread over `regions` standard regions, each with a channel chan-<i>. */
  const seed = async (servers: number, regions = servers, label = (i: number) => `Region ${i}`) => {
    const ids = Array.from({ length: regions }, (_, i) => `zz-r${String(i).padStart(3, "0")}`);
    await sql`insert into regions ${sql(ids.map((id, i) => ({ id, display_name: label(i), type: "country", source: "auto" })))} on conflict (id) do nothing`;
    const rows = Array.from({ length: servers }, (_, i) => ({ guild_id: guildId(i), region_id: ids[i % regions]!, channel_id: `chan-${i}` }));
    await sql`insert into guild_configs ${sql(rows)}`;
    return rows;
  };
  /** A successful refresh that makes MONTH postable, finished `hoursAgo` before the clock. */
  const freshRefresh = async (hoursAgo = 3) => {
    const at = new Date(clock - hoursAgo * 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, first_month, last_month) values (${at}, ${at}, true, ${`${MONTH}-01`}::date, ${`${MONTH}-01`}::date)`;
  };
  const postedRows = async () => (await sql<{ n: number }[]>`select count(*)::int as n from guild_configs where last_posted_month = ${`${MONTH}-01`}::date`)[0]!.n;
  const say = async (guild: string, name: string, sub: string, options: { name: string; type: number; value: string }[] = [], resolved?: object) => {
    const { handleInteraction } = await import("../src/server/interactions");
    const r = await handleInteraction(
      { type: 2, token: "tok", ...SENDER, guild_id: guild, data: { name, options: [{ name: sub, type: 1, options }], resolved: resolved as never } },
      { sql: () => sql, discord, appId: APP, limits: NO_LIMITS, allowlist: "all", now },
    );
    await r.background?.();
    return edits.at(-1)!;
  };

  before(async () => {
    db = await createDatabase(base!, "alerts");
    sql = open(db.url, { max: 6 });
    await withClusterLock(base!, () => migrate(sql));
  });
  after(async () => {
    await sql?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await sql`delete from guild_configs`;
    await sql`delete from regions where id like 'zz-%' or owner_guild_id is not null`;
    await sql`delete from refresh_runs`;
    await sql`delete from ops_alerts`;
    await sql`delete from guild_blocklist`;
    clock = POST_DAY;
    sent = []; failPosts = {}; postLatency = [0, 0]; listed = null;
    alerts = []; hook = "ok"; hookCalls = 0;
    composeLatency = [0, 0]; composeFail = async () => {}; composed = []; hostile = false;
    edits.length = 0;
  });

  // ---------- capacity ----------

  test("the loop drains 100 servers with 100 regions, each posted exactly once, more per call with four at once", async () => {
    await seed(100);
    await freshRefresh();
    composeLatency = [200, 600];
    postLatency = [15, 40];
    const limits: Partial<Limits> = { ...NO_LIMITS, alertTimeoutMs: 300, cronBudgetMs: 1_500, cronHardStopMs: 2_500 };

    const { result, summaries } = await loop({ limits: { ...limits, cronConcurrency: 4 } });
    assert.deepEqual([result.outcome, result.ok, result.posted, result.deferred], ["done", true, 100, 0]);
    assert.ok(result.rounds >= 3, `several calls: ${result.rounds}`);
    assert.equal(sent.length, 100);
    assert.equal(new Set(sent).size, 100, "no server posted twice");
    assert.equal(await postedRows(), 100);
    assert.equal((await sql`select 1 from guild_configs where last_post_at is null or last_post_error is not null`).length, 0);
    // Each region composed once: a deferred region is composed by the call that posts it, not before.
    assert.equal(new Set(composed).size, 100);
    assert.equal(composed.length, 100);
    for (const s of summaries) {
      assert.ok(s.timing.totalMs >= s.timing.slowestComposeMs && s.counts.candidates >= s.posted.length + s.deferred.length);
    }
    const fourAtOnce = summaries[0]!.posted.length;

    // The same queue one region at a time: about a quarter as much per call.
    await sql`update guild_configs set last_posted_month = null, last_post_at = null`;
    sent = []; composed = [];
    const one = await cron({ limits: { ...limits, cronConcurrency: 1 } });
    assert.ok(one.posted.length * 2 < fourAtOnce, `one at a time ${one.posted.length}, four at a time ${fourAtOnce}`);
  });

  test("one region shared by 100 servers is composed once and posted in one call", async () => {
    await seed(100, 1);
    await freshRefresh();
    composeLatency = [300, 300];
    postLatency = [15, 40];
    const s = await cron();
    assert.deepEqual([s.status, s.posted.length, s.deferred.length, s.counts], ["ok", 100, 0, { candidates: 100, regions: 1 }]);
    assert.deepEqual(composed, ["zz-r000"]);
    assert.equal(new Set(sent).size, 100);
  });

  test("two loops at once post each server once", async () => {
    await seed(40);
    await freshRefresh();
    composeLatency = [100, 300];
    postLatency = [5, 20];
    const limits: Partial<Limits> = { ...NO_LIMITS, alertTimeoutMs: 300, cronBudgetMs: 600, cronHardStopMs: 1_200 };
    const [a, b] = await Promise.all([loop({ limits }), loop({ limits })]);
    assert.ok(a.result.ok && b.result.ok, `${a.result.outcome} ${b.result.outcome}`);
    assert.equal(sent.length, 40);
    assert.equal(new Set(sent).size, 40);
    assert.equal(a.result.posted + b.result.posted, 40);
    assert.equal(await postedRows(), 40);
  });

  test("a compose that hits the statement timeout leaves its servers unclaimed, the loop tries again, and the alert counts it", async () => {
    await seed(6, 3);
    await freshRefresh();
    // zz-r001 runs into a real statement timeout (57014) the first time it is composed.
    let tries = 0;
    composeFail = async (regionId) => {
      if (regionId !== "zz-r001" || tries++ > 0) return;
      await sql.begin(async (tx) => {
        await tx.unsafe("set local statement_timeout = 100");
        await tx`select pg_sleep(1)`;
      });
    };
    const first = await cron();
    assert.deepEqual([first.posted.length, first.composeFailures, first.deferred], [4, 1, [guildId(1), guildId(4)]]);
    const unclaimed = await sql<{ guild_id: string; month: string | null }[]>`
      select guild_id, last_posted_month::text as month from guild_configs where region_id = 'zz-r001' order by 1`;
    assert.deepEqual(unclaimed.map((r) => r.month), [null, null], "nothing was claimed");
    assert.deepEqual(alerts, [
      "Field Report: composing the February 2050 report failed for 1 region (2 servers waiting; PostgresError 57014). Those servers were not claimed and will be tried again.",
    ]);

    // The next call (the loop's next round) posts them, and the month is finished.
    alerts = [];
    const { result } = await loop();
    assert.deepEqual([result.outcome, result.posted, result.rounds], ["done", 2, 1]);
    assert.equal(await postedRows(), 6);
    assert.deepEqual(alerts, ["Field Report: February 2050 report finished: 6 servers posted, 0 failed, 0 waiting."]);
  });

  test("a region that never composes stops the loop after two rounds without progress; its servers stay unclaimed", async () => {
    await seed(4, 2);
    await freshRefresh();
    composeFail = async (regionId) => { if (regionId === "zz-r000") throw Object.assign(new Error("Evil Player broke it"), { name: "PostgresError", code: "57014" }); };
    const { result, summaries } = await loop();
    assert.deepEqual([result.outcome, result.ok, result.rounds, result.deferred, result.posted], ["no_progress", false, 3, 2, 2]);
    assert.equal(summaries.length, 3);
    assert.equal(await postedRows(), 2);
    // Alerted once that day, without the error's message.
    assert.equal(alerts.filter((a) => a.includes("composing")).length, 1);
    assert.ok(!alerts.join("\n").includes("Evil"));
  });

  test("the loop stops at its round limit", async () => {
    await seed(30);
    await freshRefresh();
    composeLatency = [400, 400];
    const limits: Partial<Limits> = { ...NO_LIMITS, alertTimeoutMs: 300, cronConcurrency: 1, cronBudgetMs: 100, cronHardStopMs: 1_000 };
    const { result } = await loop({ limits }, { maxRounds: 2 });
    assert.deepEqual([result.outcome, result.ok, result.rounds], ["round_limit", false, 2]);
    assert.ok(result.deferred > 0 && result.deferred < 30);
  });

  // ---------- operator alerts ----------

  test("heartbeat: no successful refresh for 48 hours is alerted once a day, before the post day too", async () => {
    clock = Date.parse("2050-03-03T08:30:00Z");
    const old = new Date(clock - 50 * 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, first_month, last_month) values (${old}, ${old}, true, '2050-01-01', '2050-02-01')`;
    const failedAt = new Date(clock - 3 * 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, failed_step, first_month, last_month) values (${failedAt}, ${failedAt}, false, 'standings', '2050-01-01', '2050-02-01')`;
    const s = await cron();
    assert.deepEqual([s.status, s.alertsSent], ["before_post_day", 1]);
    assert.deepEqual(alerts, ['Field Report: no successful data refresh for 50 h (last 2050-03-01 06:30 UTC; latest run 2050-03-03 05:30 UTC, failed at step "standings"). Check the Refresh workflow\'s runs in GitHub Actions.']);
    await cron();
    assert.equal(alerts.length, 1, "once a day");
    clock += 24 * 3_600_000;
    await cron();
    assert.equal(alerts.length, 2, "again the next day");
    assert.match(alerts[1]!, /Check the Refresh workflow's runs/, "a run started 27 hours ago");
    clock += 24 * 3_600_000;
    await cron();
    assert.match(alerts[2]!, /may be disabled/, "no run has started for 51 hours");
  });

  test("data stale: on or after the post time, a server waiting and no fresh refresh", async () => {
    await seed(1);
    const at = new Date(clock - 30 * 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, first_month, last_month) values (${at}, ${at}, true, '2050-01-01', '2050-02-01')`;
    const s = await cron();
    assert.deepEqual([s.status, s.posted], ["data_not_ready", []]);
    assert.deepEqual(alerts, ["Field Report: the February 2050 report is waiting for data: 1 server is waiting. Last successful refresh 2050-03-06 03:00 UTC (30 h ago)."]);
    // Not before the post time, and not when nobody waits.
    alerts = [];
    await sql`delete from ops_alerts`;
    clock = Date.parse("2050-03-07T07:00:00Z");
    assert.equal((await cron()).status, "before_post_day");
    clock = POST_DAY;
    await sql`update guild_configs set channel_id = null`;
    await cron();
    assert.deepEqual(alerts, []);
  });

  test("post failures: grouped by kind with counts and server ids; stored per server; tried again tomorrow or after /channel set", async () => {
    await seed(5);
    await freshRefresh();
    failPosts = {
      "chan-0": () => new DiscordError(403, 50013, "Missing Permissions in Evil Channel"),
      "chan-1": () => new DiscordError(403, 50013, "Missing Permissions"),
      "chan-2": () => new DiscordError(404, 10003, "Unknown Channel"),
      "chan-3": () => new DiscordError(500, undefined, "Internal Server Error"),
    };
    const s = await cron();
    assert.deepEqual([s.posted, s.failed.map((f) => f.guildId)], [[guildId(4)], [guildId(0), guildId(1), guildId(2), guildId(3)]]);
    assert.deepEqual(alerts, [
      "Field Report: 1 February 2050 post failed: channel_gone (Discord 10003). Servers: 500000000000000002.",
      "Field Report: 1 February 2050 post failed: discord_error. Servers: 500000000000000003.",
      "Field Report: 2 February 2050 posts failed: missing_permissions (Discord 50013). Servers: 500000000000000000, 500000000000000001.",
      "Field Report: February 2050 report finished: 1 server posted, 4 failed (channel_gone 1, discord_error 1, missing_permissions 2), 0 waiting.",
    ]);
    const rows = await sql<{ guild_id: string; channel_id: string | null; error: string | null; at: Date | null; month: string | null }[]>`
      select guild_id, channel_id, last_post_error as error, last_post_error_at as at, last_posted_month::text as month from guild_configs order by 1`;
    assert.deepEqual(rows.map((r) => [r.channel_id, r.error, r.at !== null, r.month]), [
      ["chan-0", "missing_permissions", true, null], ["chan-1", "missing_permissions", true, null], [null, "channel_gone", true, null],
      ["chan-3", "discord_error", true, null], ["chan-4", null, false, "2050-02-01"],
    ]);

    // /region show explains it.
    assert.match(await say(guildId(0), "region", "show"), /\nLast report could not be posted: the bot can't send messages in the report channel\. Check its permissions there \(View Channel, Send Messages, Embed Links\), then run \/channel set again or wait for the next run\./);
    assert.match(await say(guildId(2), "region", "show"), /Channel: not set \(use \/channel set\)\nLast report posted: none yet\nLast report could not be posted: the report channel no longer exists\. Choose one with \/channel set\./);
    assert.match(await say(guildId(3), "region", "show"), /Last report could not be posted because Discord returned an error\. It will be tried again at the next run\./);
    assert.doesNotMatch(await say(guildId(4), "region", "show"), /could not be posted/);

    // The same day: the failed servers are not tried again, and nothing is alerted twice.
    sent = []; alerts = [];
    const again = await cron();
    assert.deepEqual([again.posted, again.failed, sent, alerts], [[], [], [], []]);

    // /channel set clears the error, so that server is tried at once.
    failPosts = {};
    assert.match(await say(guildId(0), "channel", "set", [{ name: "channel", type: 7, value: "chan-0" }], { channels: { "chan-0": { id: "chan-0", type: 0 } } }), /^Reports will be posted in/);
    assert.doesNotMatch(await say(guildId(0), "region", "show"), /could not be posted/);
    sent = [];
    assert.deepEqual((await cron()).posted, [guildId(0)]);

    // The next day the others are tried again; a successful post clears the error and records the time.
    clock += 24 * 3_600_000;
    await freshRefresh();
    sent = [];
    const nextDay = await cron();
    assert.deepEqual(nextDay.posted, [guildId(1), guildId(3)]);
    const cleared = await sql<{ error: string | null; at: Date | null; last: Date | null }[]>`select last_post_error as error, last_post_error_at as at, last_post_at as last from guild_configs where guild_id = ${guildId(1)}`;
    assert.deepEqual([cleared[0]!.error, cleared[0]!.at, cleared[0]!.last !== null], [null, null, true]);
  });

  test("deferred: servers still waiting a day after the post time are alerted; on the post day they are not", async () => {
    await seed(3);
    await freshRefresh();
    const onPostDay = await cron({}, { timeBudgetMs: -1 });
    assert.deepEqual([onPostDay.deferred.length, alerts], [3, []]);
    clock += 25 * 3_600_000;
    await freshRefresh();
    const dayAfter = await cron({}, { timeBudgetMs: -1 });
    assert.equal(dayAfter.deferred.length, 3);
    assert.deepEqual(alerts, ["Field Report: 3 servers still haven't had the February 2050 report, a day or more after the post time. The posting loop (Post workflow) may not be running."]);
  });

  test("clean-up held back or failed: alerted, with the counts", async () => {
    await seed(6);
    clock = Date.parse("2050-03-03T08:30:00Z");
    await freshRefresh();
    listed = new DiscordError(401, 0, "401: Unauthorized");
    await cron();
    listed = [];
    await cron();
    listed = [guildId(0)];
    await cron();
    assert.deepEqual(alerts, [
      "Field Report: clean-up of departed servers skipped: Discord's server list could not be read (DiscordError code=0 status=401). Nothing was deleted.",
      "Field Report: clean-up of departed servers held back: Discord listed no servers (6 known servers kept). Check the bot token.",
      "Field Report: clean-up of departed servers held back: 5 of 6 known servers are missing from Discord's list at once. Nothing was deleted.",
    ]);
    assert.equal((await sql`select 1 from guild_configs`).length, 6, "nothing deleted");
  });

  test("a good day: only the monthly summary, once; nothing on a dry run or while paused", async () => {
    await seed(3);
    await freshRefresh();
    const dry = await cron({}, { dryRun: true });
    assert.deepEqual([dry.wouldPost.length, dry.alertsSent, hookCalls], [3, 0, 0]);
    const paused = await cron({ paused: true });
    assert.deepEqual([paused.status, hookCalls], ["paused", 0]);

    const s = await cron();
    assert.deepEqual([s.posted.length, s.alertsSent], [3, 1]);
    assert.deepEqual(alerts, ["Field Report: February 2050 report finished: 3 servers posted, 0 failed, 0 waiting."]);
    await cron();
    clock += 24 * 3_600_000;
    await freshRefresh();
    await cron();
    assert.equal(alerts.length, 1, "the summary is sent once per month");

    // A stale refresh on a dry run: still nothing.
    await sql`delete from refresh_runs`;
    await cron({}, { dryRun: true });
    assert.equal(hookCalls, 1);
  });

  test("two runs at once send an alert once", async () => {
    await sql`delete from refresh_runs`;
    clock = Date.parse("2050-03-03T08:30:00Z");
    await Promise.all([cron(), cron(), cron()]);
    assert.equal(alerts.length, 1);
    assert.equal((await sql`select 1 from ops_alerts`).length, 1);
  });

  test("a failing webhook changes nothing: posts go out, nothing throws, and the alert is tried again next time", async () => {
    await seed(2);
    await freshRefresh();
    failPosts = { "chan-0": () => new DiscordError(403, 50013, "Missing Permissions") };
    for (const mode of ["500", "throw", "hang"] as const) {
      hook = mode;
      await sql`update guild_configs set last_posted_month = null, last_post_error = null, last_post_error_at = null`;
      await sql`delete from ops_alerts`;
      sent = [];
      const started = Date.now();
      const s = await cron();
      assert.deepEqual([s.status, s.posted, s.failed.length, s.alertsSent], ["ok", [guildId(1)], 1, 0], mode);
      assert.ok(Date.now() - started < 3_000, `${mode}: the alert gave up quickly`);
      assert.equal((await sql`select 1 from ops_alerts`).length, 0, `${mode}: the record was released`);
    }
    // A working webhook later in the day: what is still true goes out. The failed server is not tried again
    // until tomorrow, so its own alert is not repeated today; the summary carries the failure by kind.
    hook = "ok";
    await cron();
    assert.deepEqual(alerts, ["Field Report: February 2050 report finished: 1 server posted, 1 failed (missing_permissions 1), 0 waiting."]);
  });

  test("alert texts never carry names, whatever the data and the errors say", async () => {
    hostile = true;
    await seed(4, 2, (i) => `Evil Region ${i} <@&1> @everyone`);
    await freshRefresh();
    const failedAt = new Date(clock - 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, failed_step, first_month, last_month) values (${failedAt}, ${failedAt}, false, 'Evil Step <@&1>', '2050-01-01', '2050-02-01')`;
    failPosts = {
      "chan-0": () => new DiscordError(403, 50013, "Missing Permissions for Evil Player in Evil Event"),
      // Server 2 shares server 0's region; servers 1 and 3 are in zz-r001, which fails to compose below.
      "chan-2": () => new DiscordError(404, 10003, "Unknown Channel (asked by EvilUser#0001, <@123>)"),
    };
    composeFail = async (regionId) => { if (regionId === "zz-r001") throw Object.assign(new Error("value \"Evil Player\" is out of range"), { name: "PostgresError", code: "22003" }); };
    listed = new DiscordError(500, 0, "Evil Server is down");
    const s = await cron();
    assert.ok(s.alertsSent >= 3, `alerts sent: ${s.alertsSent}`);
    // The heartbeat is not due (the refresh succeeded an hour ago); make it due and the data stale to see those texts too.
    await sql`delete from refresh_runs`;
    const stale = new Date(clock - 60 * 3_600_000);
    await sql`insert into refresh_runs (started_at, finished_at, success, failed_step, first_month, last_month) values (${stale}, ${stale}, false, 'Evil Step <@&1>', '2050-01-01', '2050-02-01')`;
    clock += 24 * 3_600_000;
    await cron();
    assert.ok(alerts.length >= 5, alerts.join("\n"));
    for (const a of alerts) {
      assert.ok(!/Evil|Leaked|Commander|Partner|<@|@everyone|#0001|<script>/.test(a), a);
      assert.match(a, /^Field Report: /);
    }
    assert.ok(alerts.some((a) => a.includes('failed at step "?"')), "the hostile step name became ?");
    assert.ok(alerts.some((a) => a.includes("missing_permissions")) && alerts.some((a) => a.includes("channel_gone")), `both post failures were alerted: ${alerts.join(" | ")}`);
    // Only ids, counts, months, step names, error codes and times: every word of every alert is either a number
    // or written in the alert code itself (the templates, the error code names, a month name, an error's class).
    const source = ["../src/server/ops-alerts.ts", "../src/server/post-errors.ts"].map((f) => readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8")).join("\n");
    const vocabulary = new Set([...source.matchAll(/[A-Za-z_]+/g)].map((m) => m[0]));
    const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    for (const w of [...months, "PostgresError", "DiscordError", "Error", "UTC"]) vocabulary.add(w);
    for (const a of alerts) {
      const unknown = [...a.matchAll(/[A-Za-z_]+/g)].map((m) => m[0]).filter((w) => !vocabulary.has(w));
      assert.deepEqual(unknown, [], a);
    }
  });

  test("old alert records are deleted", async () => {
    await sql`insert into ops_alerts (alert_key, day) values ('refresh_stale', '2049-11-01'), ('refresh_stale', '2050-03-01')`;
    await seed(1);
    await freshRefresh();
    await cron();
    assert.deepEqual((await sql<{ day: string }[]>`select day::text as day from ops_alerts where alert_key = 'refresh_stale' order by 1`).map((r) => r.day), ["2050-03-01"]);
  });
});
