// The posting schedule and the data guard, against a real Postgres: nothing before the 7th at 08:00 UTC, and
// after it only from a fully successful refresh that covered the month, finished on or after the 7th and is at
// most 72 hours old. Also what the commands say about the schedule.
//
// Skipped unless TEST_DATABASE_URL is set. The test files share one database and run in parallel: this one
// uses tournament ids "test-cs-…", commanders named "Cs …", servers "cs-guild-…" (not "test-…", which
// test/discord-db.test.ts deletes), the months 2042-02 and 2042-03, and refresh runs that cover months of
// 2041-06 to 2042-12.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Sql } from "../scripts/lib/db";
import { NO_LIMITS } from "../src/server/guard";

/** What Discord sends with every interaction: the application it is for, and the member's permissions (32 is Manage Server). */
const SENDER = { application_id: "1", member: { permissions: "32" } };
import type { CronOptions, CronSummary } from "../src/server/cron";

const url = process.env.TEST_DATABASE_URL;

describe("cron schedule and data guard against Postgres", { skip: url ? false : "TEST_DATABASE_URL not set" }, () => {
  let sql: Sql;
  const [A, B, OUT, LATE] = ["cs-guild-a", "cs-guild-b", "cs-guild-out", "cs-guild-late"] as const;
  const ALLOWED = new Set<string>([A, B, LATE]); // OUT has a channel but is not on the allowlist
  const TITLE = { feb: "Global — cEDH meta, February 2042", mar: "Global — cEDH meta, March 2042" };

  type Sent = { channelId: string; title: string };
  const sent: Sent[] = [];
  const edits: { content?: string }[] = [];
  const discord = {
    createMessage: async (channelId: string, payload: { embeds?: unknown[] }) => {
      sent.push({ channelId, title: (payload.embeds as { title: string }[])[0]!.title });
    },
    editOriginal: async (_app: string, _token: string, payload: { content?: string }) => { edits.push(payload); },
    // No list of servers: the cron then skips its prune step, so this file never deletes another file's servers.
    listGuildIds: async () => { throw new Error("not listed in this test"); },
    putCommands: async () => null,
    listAppEmojis: async () => [],
    createAppEmoji: async () => assert.fail("should not upload"),
    deleteAppEmoji: async () => assert.fail("should not delete"),
  };

  /** Each server's last posted month as this test knows it, so a row another file's cron pruned can be put back unchanged. */
  const guilds = new Map<string, string | null>();
  const ensureGuilds = async () => {
    for (const [guild, last] of guilds) {
      await sql`
        insert into guild_configs (guild_id, region_id, channel_id, last_posted_month)
        values (${guild}, 'global', ${`chan-${guild}`}, ${last}::date) on conflict (guild_id) do nothing`;
    }
  };
  const clearRuns = () => sql`delete from refresh_runs where first_month >= '2041-06-01' and last_month <= '2042-12-01'`;
  /** A refresh on record. By default a successful one that covered February and March 2042. */
  const refreshed = (finished: string | null, o: { success?: boolean | null; failedStep?: string; first?: string; last?: string } = {}) => {
    const success = o.success === undefined ? true : o.success;
    const started = new Date(Date.parse(finished ?? "2042-04-07T05:50:00Z") - 600_000);
    return sql`
      insert into refresh_runs (started_at, finished_at, success, failed_step, first_month, last_month)
      values (${started}, ${finished}, ${success}, ${o.failedStep ?? null}, ${o.first ?? "2042-02-01"}::date, ${o.last ?? "2042-03-01"}::date)`;
  };
  const run = async (now: string, opts: CronOptions = {}): Promise<CronSummary> => {
    const { runCron } = await import("../src/server/cron");
    await ensureGuilds();
    const summary = await runCron({ sql, discord, allowlist: ALLOWED, now: new Date(now) }, opts);
    if (!opts.dryRun) for (const g of summary.posted) guilds.set(g, `${summary.target}-01`);
    return summary;
  };
  const lastPosted = async (guild: string) =>
    (await sql<{ last: string | null }[]>`select last_posted_month::text as last from guild_configs where guild_id = ${guild}`)[0]?.last ?? null;

  const cleanup = async () => {
    await sql`delete from guild_configs where guild_id like 'cs-guild-%'`;
    await sql`delete from tournaments where tid like 'test-cs-%'`;
    await clearRuns();
  };

  before(async () => {
    process.env.DATABASE_URL = url;
    const { connect } = await import("../scripts/lib/db");
    sql = connect();
    await cleanup();
    await sql`
      insert into tournaments (tid, name, start_date, participant_count, top_cut, event_class) values
        ('test-cs-feb', 'Cs February Open', '2042-02-14T12:00:00Z', 20, 4, 'cedh'),
        ('test-cs-mar', 'Cs March Open', '2042-03-14T12:00:00Z', 24, 4, 'cedh')`;
    await sql`
      insert into entries (tid, standing_index, leader, wins, draws, losses, byes, wins_swiss, wins_bracket, losses_swiss, losses_bracket)
      select t.tid, g, 'Cs Commander ' || (g % 3), 3, 1, 1, 0, 3, 0, 1, 0
      from tournaments t cross join generate_series(0, 23) g
      where t.tid like 'test-cs-%' and g < t.participant_count`;
  });
  after(async () => {
    if (!sql) return;
    await cleanup();
    await sql.end();
  });
  // Every test starts with three servers that have a channel and no post yet, no refresh on record, and nothing sent.
  beforeEach(async () => {
    await sql`delete from guild_configs where guild_id like 'cs-guild-%'`;
    guilds.clear();
    for (const g of [A, B, OUT]) guilds.set(g, null);
    await ensureGuilds();
    await clearRuns();
    sent.length = 0;
    edits.length = 0;
  });

  test("nothing is posted before the 7th at 08:00 UTC; from 08:00 the previous month goes to every allowed server, once", async () => {
    await refreshed("2042-04-07T05:50:00Z");
    for (const early of ["2042-04-01T08:00:00Z", "2042-04-06T23:59:59Z", "2042-04-07T00:00:00Z", "2042-04-07T07:59:59Z"]) {
      const s = await run(early);
      assert.deepEqual([s.status, s.target, s.posted], ["before_post_day", "2042-03", []], early);
    }
    assert.equal(sent.length, 0);
    assert.equal(await lastPosted(A), null, "nothing was claimed either");

    const first = await run("2042-04-07T08:00:00Z");
    assert.deepEqual([first.status, first.target, first.posted, first.failed], ["ok", "2042-03", [A, B], []]);
    assert.deepEqual(sent, [{ channelId: `chan-${A}`, title: TITLE.mar }, { channelId: `chan-${B}`, title: TITLE.mar }]);
    assert.deepEqual([await lastPosted(A), await lastPosted(B)], ["2042-03-01", "2042-03-01"]);
    // The allowlist is unchanged: a server outside it has a channel and gets nothing.
    assert.equal(await lastPosted(OUT), null);

    // Later runs the same day and the next days post nothing more.
    for (const later of ["2042-04-07T08:40:00Z", "2042-04-08T05:45:00Z", "2042-04-08T08:10:00Z"]) {
      await refreshed(later.replace(/T.*/, "T05:44:00Z"));
      assert.deepEqual((await run(later)).posted, [], later);
    }
    assert.equal(sent.length, 2);
  });

  test("data guard: no post without a fully successful refresh that finished on or after the 7th", async () => {
    const at = "2042-04-07T08:10:00Z";
    const blocked = async (why: string) => {
      const s = await run(at);
      assert.deepEqual([s.status, s.posted, sent.length], ["data_not_ready", [], 0], why);
      assert.equal(await lastPosted(A), null, `${why}: nothing claimed`);
    };
    await blocked("no refresh has ever run");

    await refreshed("2042-04-06T05:50:00Z");
    await blocked("the last success was on the 6th, before the settling week ended");
    await refreshed("2042-04-06T23:59:59Z");
    await blocked("one second before the 7th");

    await refreshed("2042-04-07T05:50:00Z", { success: false, failedStep: "backfill" });
    await blocked("the refresh of the 7th failed");
    await refreshed(null, { success: null });
    await blocked("a refresh that is still running, or died, has no outcome");

    await refreshed("2042-04-07T05:50:00Z", { first: "2042-01-01", last: "2042-02-01" });
    await blocked("a success that did not cover March");
    await refreshed("2042-04-07T09:00:00Z");
    await blocked("a refresh that finishes later than now does not count yet");

    // The first second of the 7th is enough.
    await refreshed("2042-04-07T00:00:00Z");
    assert.deepEqual((await run(at)).posted, [A, B]);
  });

  test("data guard: a refresh older than 72 hours can't back a post", async () => {
    // A server that sets its channel on the 11th, with the pipeline broken since the 9th.
    const at = "2042-04-12T08:10:00Z";
    await refreshed("2042-04-07T05:50:00Z");
    await refreshed("2042-04-09T08:09:59Z"); // 72 hours and one second before
    await refreshed("2042-04-10T05:50:00Z", { success: false, failedStep: "standings" });
    await refreshed("2042-04-11T05:50:00Z", { success: false, failedStep: "standings" });
    await refreshed("2042-04-12T05:50:00Z", { success: false, failedStep: "standings" });
    assert.deepEqual([(await run(at)).status, sent.length], ["data_not_ready", 0]);

    // Exactly 72 hours old still counts; so two failed mornings in a row don't stop a post.
    await refreshed("2042-04-09T08:10:00Z");
    assert.deepEqual((await run(at)).posted, [A, B]);
  });

  test("a failed day is made up the next day", async () => {
    await refreshed("2042-04-06T05:50:00Z");
    await refreshed("2042-04-07T05:50:00Z", { success: false, failedStep: "geocode" });
    assert.equal((await run("2042-04-07T08:10:00Z")).status, "data_not_ready");
    assert.equal(sent.length, 0);

    await refreshed("2042-04-08T05:50:00Z");
    const next = await run("2042-04-08T08:10:00Z");
    assert.deepEqual([next.status, next.posted], ["ok", [A, B]]);
    assert.deepEqual(sent.map((s) => s.title), [TITLE.mar, TITLE.mar]);
  });

  test("a server that sets its channel after the 7th gets last month's post at the next run", async () => {
    await refreshed("2042-04-07T05:50:00Z");
    assert.deepEqual((await run("2042-04-07T08:10:00Z")).posted, [A, B]);
    // The 10th: a new server picks a channel. The next morning's refresh calls the cron at about 05:45 UTC.
    guilds.set(LATE, null);
    await refreshed("2042-04-11T05:44:00Z");
    const s = await run("2042-04-11T05:45:00Z");
    assert.deepEqual([s.status, s.posted], ["ok", [LATE]]);
    assert.deepEqual(sent.at(-1), { channelId: `chan-${LATE}`, title: TITLE.mar });
    assert.equal(sent.length, 3, "the servers that already had March get nothing more");
  });

  test("two runs at the same moment post once per server", async () => {
    const { runCron } = await import("../src/server/cron");
    await refreshed("2042-04-07T05:50:00Z");
    await ensureGuilds();
    const deps = { sql, discord, allowlist: ALLOWED, now: new Date("2042-04-07T08:00:30Z") };
    const [x, y] = await Promise.all([runCron(deps), runCron(deps)]);
    assert.deepEqual([...x.posted, ...y.posted].sort(), [A, B], "each server is posted to by exactly one of the two runs");
    assert.deepEqual(sent.map((s) => s.channelId).sort(), [`chan-${A}`, `chan-${B}`]);
    for (const g of [A, B]) guilds.set(g, "2042-03-01");
  });

  test("?month= skips the day and hour check, not the data guard; a dry run posts nothing", async () => {
    // 3 April, before the post time: February can be posted by hand from a refresh that covered it.
    const early = "2042-04-03T12:00:00Z";
    await refreshed("2042-04-02T05:50:00Z");
    assert.equal((await run(early)).status, "before_post_day");
    const dry = await run(early, { monthOverride: "2042-02", dryRun: true });
    assert.deepEqual([dry.status, dry.wouldPost, dry.posted, sent.length], ["ok", [A, B], [], 0]);
    assert.equal(await lastPosted(A), null, "a dry run claims nothing");
    const feb = await run(early, { monthOverride: "2042-02" });
    assert.deepEqual([feb.status, feb.target, feb.posted], ["ok", "2042-02", [A, B]]);
    assert.deepEqual(sent.map((s) => s.title), [TITLE.feb, TITLE.feb]);
    assert.deepEqual((await run(early, { monthOverride: "2042-02" })).posted, [], "and only once");

    // March by hand on the 3rd: the same refresh finished before March's settling week ended.
    assert.equal((await run(early, { monthOverride: "2042-03" })).status, "data_not_ready");
    // A month no recent refresh covered, and one with no refresh at all.
    assert.equal((await run(early, { monthOverride: "2041-11" })).status, "data_not_ready");
    await clearRuns();
    assert.equal((await run(early, { monthOverride: "2042-02" })).status, "data_not_ready");
    // After `npm run refresh -- --months 6` an older month is covered.
    await refreshed("2042-04-03T11:00:00Z", { first: "2041-10-01", last: "2042-03-01" });
    assert.equal((await run(early, { monthOverride: "2041-11", dryRun: true })).status, "ok");
    await assert.rejects(run(early, { monthOverride: "April" }), /month must be YYYY-MM/);
  });

  test("what the commands say: the 7th at 08:00 UTC with the Pacific time, in /preview and /region show", async () => {
    const { handleInteraction } = await import("../src/server/interactions");
    const say = async (now: string, name: string, sub?: string) => {
      const r = await handleInteraction(
        { type: 2, token: "tok", ...SENDER, guild_id: A, data: { name, options: sub ? [{ name: sub, type: 1 }] : undefined } },
        { sql: () => sql, discord, appId: "1", limits: NO_LIMITS, allowlist: ALLOWED, now: () => new Date(now) },
      );
      await r.background?.();
      return edits.at(-1)!.content!;
    };
    await ensureGuilds();
    const WHEN = "08:00 UTC (midnight PST, 1 AM PDT)";

    // Before the post time: the preview says the data is still settling and when the report goes out.
    assert.equal(await say("2042-04-03T12:00:00Z", "preview"),
      `Preview of the March report (only you can see this).\nMarch data is still settling; the report is posted on 7 April at ${WHEN}.`);
    assert.equal(await say("2042-04-07T07:59:59Z", "preview"),
      `Preview of the March report (only you can see this).\nMarch data is still settling; the report is posted on 7 April at ${WHEN}.`);
    assert.equal(await say("2042-04-07T08:00:00Z", "preview"), "Preview of the March report (only you can see this).");

    const next = async (now: string) => (await say(now, "region", "show")).split("\n").at(-1);
    assert.equal(await next("2042-04-03T12:00:00Z"), `Next report: March, on 7 April at ${WHEN}.`);
    assert.equal(await next("2042-04-08T12:00:00Z"), "Next report: March, with the next daily run at 08:00 UTC, once the data has been refreshed.");
    // Once March is posted, the next one is April's, on 7 May; and in early May it is still April's.
    await refreshed("2042-04-08T05:50:00Z");
    assert.deepEqual((await run("2042-04-08T08:10:00Z")).posted, [A, B]);
    assert.equal(await next("2042-04-08T12:00:00Z"), `Next report: April, on 7 May at ${WHEN}.`);
    assert.equal(await next("2042-05-03T12:00:00Z"), `Next report: April, on 7 May at ${WHEN}.`);
    for (const e of edits) assert.doesNotMatch(e.content ?? "", /15|on or after|final/);
  });
});
