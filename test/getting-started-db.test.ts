// The first-run path in the commands, against a real Postgres: nothing is posted until a channel is set, so
// /region set says what is next while the server has no channel, and /region show points to /channel set.
//
// Skipped unless TEST_DATABASE_URL is set. The test files share one database and run in parallel: this one
// uses the servers "gs-guild-…" (not "test-…", which test/discord-db.test.ts deletes) and creates no events.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Sql } from "../scripts/lib/db";
import { NO_LIMITS } from "../src/server/guard";

/** What Discord sends with every interaction: the application it is for, and the member's permissions (32 is Manage Server). */
const SENDER = { application_id: "1", member: { permissions: "32" } };

const url = process.env.TEST_DATABASE_URL;

describe("getting started in the commands, against Postgres", { skip: url ? false : "TEST_DATABASE_URL not set" }, () => {
  let sql: Sql;
  const [NEW, READY] = ["gs-guild-new", "gs-guild-ready"] as const;
  const HINT = "Next: /channel set to choose where reports are posted.";
  const replies: string[] = [];
  const discord = {
    createMessage: async () => {},
    editOriginal: async (_app: string, _token: string, payload: { content?: string }) => { replies.push(payload.content ?? ""); },
    listGuildIds: async () => [],
    putCommands: async () => null,
    listAppEmojis: async () => [],
    createAppEmoji: async () => assert.fail("should not upload"),
    deleteAppEmoji: async () => assert.fail("should not delete"),
  };
  type Opt = { name: string; type: number; value: string };
  /** Runs a slash command to completion and returns the reply. */
  const say = async (guild: string, name: string, sub?: string, options: Opt[] = [], resolved?: object) => {
    const { handleInteraction } = await import("../src/server/interactions");
    const r = await handleInteraction(
      { type: 2, token: "tok", ...SENDER, guild_id: guild, data: { name, options: sub ? [{ name: sub, type: 1, options }] : undefined, resolved } },
      { sql: () => sql, discord, appId: "1", limits: NO_LIMITS, allowlist: new Set([NEW, READY]), now: () => new Date("2046-05-20T12:00:00Z") },
    );
    await r.background?.();
    return replies.at(-1)!;
  };
  const region = (value: string): Opt[] => [{ name: "region", type: 3, value }];
  const cleanup = async () => {
    await sql`delete from guild_configs where guild_id like 'gs-guild-%'`;
    await sql`delete from regions where owner_guild_id like 'gs-guild-%'`;
  };

  before(async () => {
    process.env.DATABASE_URL = url;
    const { connect } = await import("../scripts/lib/db");
    sql = connect();
    await cleanup();
  });
  after(async () => {
    if (!sql) return;
    await cleanup();
    await sql.end();
  });

  test("/region set says what is next while the server has no channel, and stops once it has one", async () => {
    // A server that has only just added the bot: no settings at all.
    assert.equal(await say(NEW, "region", "set", region("pacific-northwest")), `Region set to Pacific Northwest.\n${HINT}`);
    // Changing the region again, still without a channel: the same pointer.
    assert.equal(await say(NEW, "region", "set", region("global")), `Region set to Global.\n${HINT}`);
    assert.equal((await sql<{ channel_id: string | null }[]>`select channel_id from guild_configs where guild_id = ${NEW}`)[0]!.channel_id, null);

    // /region show points the same way.
    const shown = (await say(NEW, "region", "show")).split("\n");
    assert.deepEqual(shown.slice(0, 2), ["Region: Global", "Channel: not set (use /channel set)"]);
    assert.ok(!shown.some((l) => l.startsWith("Next report:")), "no next report is promised without a channel");
    // A server with no settings row at all gets the same pointer.
    assert.deepEqual((await say(READY, "region", "show")).split("\n").slice(0, 2), ["Region: Global (default)", "Channel: not set (use /channel set)"]);

    // Once a channel is set, the hint is gone.
    assert.equal(
      await say(READY, "channel", "set", [{ name: "channel", type: 7, value: "gs-chan" }], { channels: { "gs-chan": { id: "gs-chan", type: 0 } } }),
      "Reports will be posted in <#gs-chan>. I sent a confirmation message there.",
    );
    assert.equal(await say(READY, "region", "set", region("pacific-northwest")), "Region set to Pacific Northwest.");
    assert.equal(await say(READY, "region", "set", region("global")), "Region set to Global.");
    const ready = (await say(READY, "region", "show")).split("\n");
    assert.equal(ready[1], "Channel: <#gs-chan>");
    assert.ok(ready.some((l) => l.startsWith("Next report:")));
  });

  test("the same for one of the server's own regions", async () => {
    // A custom region with one place (the Pacific Northwest as a member region), owned by each server.
    for (const guild of [NEW, READY]) {
      const id = `g:${guild}:0a1b2c3d`;
      await sql`insert into regions (id, display_name, type, source, selectable, owner_guild_id) values (${id}, 'Home Turf', 'custom', 'guild', false, ${guild})`;
      await sql`insert into region_places (region_id, member_region_id) values (${id}, 'pacific-northwest')`;
    }
    assert.equal(await say(NEW, "region", "set", region("Home Turf")), `Region set to Home Turf.\n${HINT}`);
    assert.equal(await say(READY, "region", "set", region("Home Turf")), "Region set to Home Turf.");
  });

  test("a reply that sets nothing has no hint, and no configuration reply carries the TopDeck attribution", async () => {
    assert.equal(await say(NEW, "region", "set", region("not-a-region")), "That isn't a region I can report on. Start typing and pick one from the list.");
    for (const r of replies) assert.doesNotMatch(r, /Data provided by|TopDeck/i);
    assert.ok(replies.length >= 10);
  });
});
