// The checks between Discord and the commands that need no database: who may run a command, the order of the
// refusals, the pause switch, the caps on what a user can send, and what a failure says and logs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeError, errorKind, redact } from "../scripts/lib/errors";
import { cleanReason, isGuildId } from "../scripts/lib/blocklist";
import { COMMANDS } from "../src/server/commands";
import { isPaused, LIMITS } from "../src/server/config";
import { runCron } from "../src/server/cron";
import type { DiscordClient } from "../src/server/discord";
import { canManageServer, limitsWith, NO_LIMITS, REPLIES, waitText } from "../src/server/guard";
import { handleInteraction, type Interaction, type InteractionDeps } from "../src/server/interactions";
import type { Sql } from "../scripts/lib/db";

const APP = "111111111111111111";
const GUILD = "222222222222222222";
const MANAGE_SERVER = "32";
const ADMINISTRATOR = "8";

const noSql = () => assert.fail("should not query");
const edits: string[] = [];
const discord: DiscordClient = {
  createMessage: async () => assert.fail("should not post"),
  editOriginal: async (_app, _token, payload) => { edits.push(payload.content ?? ""); },
  listGuildIds: async () => assert.fail("should not list servers"),
  putCommands: async () => null,
  listAppEmojis: async () => [],
  createAppEmoji: async () => assert.fail("should not upload"),
  deleteAppEmoji: async () => assert.fail("should not delete"),
};
const deps = (over: Partial<InteractionDeps> = {}): InteractionDeps => ({
  sql: noSql, discord, appId: APP, allowlist: new Set([GUILD]), now: () => new Date(Date.UTC(2026, 10, 8)), limits: NO_LIMITS, ...over,
});
const command = (over: Partial<Interaction> = {}): Interaction => ({
  type: 2, token: "interaction-token-for-this-test", application_id: APP, guild_id: GUILD, member: { permissions: MANAGE_SERVER }, data: { name: "preview" }, ...over,
});
const content = (r: { response: unknown }) => (r.response as { data?: { content?: string } }).data?.content;
const DEFERRED = { type: 5, data: { flags: 64 } };

/** Runs `fn` and returns what it wrote with console.error. */
async function errorLog(fn: () => Promise<unknown>): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

test("canManageServer: Administrator or Manage Server, from the permissions Discord sent", () => {
  assert.equal(canManageServer(MANAGE_SERVER), true);
  assert.equal(canManageServer(ADMINISTRATOR), true);
  assert.equal(canManageServer("40"), true, "both");
  assert.equal(canManageServer("1099511627775"), true, "every permission bit up to 2^40");
  assert.equal(canManageServer("562949953421311"), true, "a set too large for a 32-bit number");
  // 16 is Manage Channels; 19456 is what the bot itself is installed with (view, send, embed links).
  for (const no of ["0", "16", "19456", "1", "2147483600"]) assert.equal(canManageServer(no), (BigInt(no) & 40n) !== 0n, no);
  assert.equal(canManageServer("16"), false);
  assert.equal(canManageServer("19456"), false);
  for (const junk of [undefined, null, 32, 8n, "", " 32", "32 ", "0x20", "-1", "32abc", "3.2e1", "9".repeat(41), {}, ["32"]]) {
    assert.equal(canManageServer(junk), false, String(junk));
  }
});

test("a member without Manage Server is refused, although Discord delivered the command", async () => {
  // A server's admins can open a command to everyone in Integration settings; Discord then sends it for any member.
  for (const permissions of ["0", "19456", "16", "2147483600", undefined]) {
    const r = await handleInteraction(command({ member: { permissions } }), deps());
    assert.equal(content(r), REPLIES.needsManageServer, String(permissions));
    assert.equal(r.background, undefined);
    assert.equal((r.response as { data: { flags: number } }).data.flags, 64, "only the member sees it");
  }
  assert.equal(content(await handleInteraction(command({ member: undefined }), deps())), REPLIES.needsManageServer);
  // Every command, not only the ones that write.
  for (const data of [{ name: "preview" }, { name: "region", options: [{ name: "show", type: 1 }] }, { name: "region", options: [{ name: "list", type: 1 }] }, { name: "channel", options: [{ name: "set", type: 1 }] }]) {
    assert.equal(content(await handleInteraction(command({ member: { permissions: "0" }, data }), deps())), REPLIES.needsManageServer, JSON.stringify(data));
  }
  for (const permissions of [MANAGE_SERVER, ADMINISTRATOR]) {
    assert.deepEqual((await handleInteraction(command({ member: { permissions } }), deps())).response, DEFERRED, permissions);
  }
});

test("an interaction for another application is refused, whatever else is right", async () => {
  for (const application_id of ["999999999999999999", undefined, "", `${APP}0`]) {
    const r = await handleInteraction(command({ application_id }), deps({ allowlist: "all" }));
    assert.equal(content(r), REPLIES.unsupported, String(application_id));
    assert.equal(r.background, undefined);
  }
});

test("a command sent outside a server is refused", async () => {
  const r = await handleInteraction(command({ guild_id: undefined, member: undefined }), deps({ allowlist: "all" }));
  assert.equal(content(r), REPLIES.serversOnly);
  // A DM carries a user and no member; even with permissions made up, there is no server to act on.
  assert.equal(content(await handleInteraction(command({ guild_id: undefined }), deps({ allowlist: "all" }))), REPLIES.serversOnly);
});

test("paused: every command says so and nothing runs, in an allowed server and for an administrator", async () => {
  for (const data of [{ name: "preview" }, { name: "region", options: [{ name: "set", type: 1, options: [{ name: "region", type: 3, value: "global" }] }] }, { name: "channel", options: [{ name: "set", type: 1 }] }]) {
    const r = await handleInteraction(command({ data, member: { permissions: ADMINISTRATOR } }), deps({ paused: true, allowlist: "all" }));
    assert.equal(content(r), REPLIES.paused);
    assert.equal(r.background, undefined);
  }
  const ac = await handleInteraction(command({ type: 4, data: { name: "region", options: [{ name: "set", type: 1, options: [{ name: "region", type: 3, value: "gl", focused: true }] }] } }), deps({ paused: true }));
  assert.deepEqual(ac.response, { type: 8, data: { choices: [] } });
  // A PING is Discord checking the endpoint, not a command: it is still answered.
  assert.deepEqual((await handleInteraction({ type: 1, token: "t" }, deps({ paused: true }))).response, { type: 1 });
});

test("the refusals come in a fixed order: application, server, paused, gate, permissions", async () => {
  const closed = new Set<string>();
  const all = { application_id: "9", guild_id: undefined, member: { permissions: "0" } };
  assert.equal(content(await handleInteraction(command(all), deps({ paused: true, allowlist: closed }))), REPLIES.unsupported);
  assert.equal(content(await handleInteraction(command({ ...all, application_id: APP }), deps({ paused: true, allowlist: closed }))), REPLIES.serversOnly);
  assert.equal(content(await handleInteraction(command({ member: { permissions: "0" } }), deps({ paused: true, allowlist: closed }))), REPLIES.paused);
  assert.equal(content(await handleInteraction(command({ member: { permissions: "0" } }), deps({ allowlist: closed }))), REPLIES.notOpen);
  assert.equal(content(await handleInteraction(command({ member: { permissions: "0" } }), deps())), REPLIES.needsManageServer);
});

test("autocomplete offers nothing to a refused sender and never reaches the database", async () => {
  const ac = (over: Partial<Interaction>, d: Partial<InteractionDeps> = {}) =>
    handleInteraction(command({ type: 4, data: { name: "region", options: [{ name: "set", type: 1, options: [{ name: "region", type: 3, value: "gl", focused: true }] }] }, ...over }), deps(d));
  const none = { type: 8, data: { choices: [] } };
  assert.deepEqual((await ac({ application_id: "9" })).response, none);
  assert.deepEqual((await ac({ guild_id: undefined })).response, none);
  assert.deepEqual((await ac({ member: { permissions: "0" } })).response, none);
  assert.deepEqual((await ac({ member: undefined })).response, none);
  assert.deepEqual((await ac({}, { allowlist: new Set() })).response, none);
  assert.deepEqual((await ac({}, { paused: true })).response, none);
  // Text longer than an option may hold is not looked up either.
  const long = { name: "region", options: [{ name: "set", type: 1, options: [{ name: "region", type: 3, value: "g".repeat(LIMITS.optionMax + 1), focused: true }] }] };
  assert.deepEqual((await ac({ data: long })).response, none);
});

test("values longer than an option may hold are refused before anything runs", async () => {
  const sub = (name: string, options: { name: string; type: number; value: unknown }[]) => command({ data: { name: "region", options: [{ name, type: 1, options: options as never }] } });
  const at = "x".repeat(LIMITS.optionMax);
  const over = `${at}x`;
  for (const [name, option] of [["set", "region"], ["create", "name"], ["add", "place"], ["add", "place5"], ["add", "around"], ["add", "region"], ["remove", "place3"], ["delete", "region"]] as const) {
    const refused = await handleInteraction(sub(name, [{ name: option, type: 3, value: over }]), deps());
    assert.equal(content(refused), REPLIES.tooLong, `${name} ${option}`);
    assert.equal(refused.background, undefined);
    assert.deepEqual((await handleInteraction(sub(name, [{ name: option, type: 3, value: at }]), deps())).response, DEFERRED, `${name} ${option} at the limit`);
  }
  // The typed list has its own, larger limit.
  for (const name of ["add", "remove"]) {
    assert.deepEqual((await handleInteraction(sub(name, [{ name: "list", type: 3, value: "x".repeat(LIMITS.listMax) }]), deps())).response, DEFERRED);
    assert.equal(content(await handleInteraction(sub(name, [{ name: "list", type: 3, value: "x".repeat(LIMITS.listMax + 1) }]), deps())), REPLIES.tooLong);
  }
  // A value that is not text, a number or a flag, and more options than a command can have.
  assert.equal(content(await handleInteraction(sub("set", [{ name: "region", type: 3, value: { toString: () => "global" } }]), deps())), REPLIES.tooLong);
  assert.equal(content(await handleInteraction(sub("add", Array.from({ length: 26 }, (_, k) => ({ name: `p${k}`, type: 3, value: "a" }))), deps())), REPLIES.tooLong);
});

test("the command definitions cap every text option at the same limits", () => {
  const texts: { path: string; max_length?: number }[] = [];
  const walk = (path: string, options: readonly { name: string; type: number; max_length?: number; options?: readonly unknown[] }[] | undefined) => {
    for (const o of options ?? []) {
      if (o.type === 3) texts.push({ path: `${path} ${o.name}`, max_length: o.max_length });
      walk(`${path} ${o.name}`, o.options as never);
    }
  };
  for (const c of COMMANDS) walk(c.name, (c as { options?: never }).options);
  assert.ok(texts.length >= 18, `found ${texts.length} text options`);
  for (const t of texts) assert.equal(t.max_length, t.path.endsWith(" list") ? LIMITS.listMax : LIMITS.optionMax, t.path);
});

test("a failed command answers with a generic message and logs the kind of error, never its text", async () => {
  const typed = "Bobby Tables; drop table players";
  const failing = () => { throw Object.assign(new Error(`invalid input syntax for type bigint: "${typed}"`), { name: "PostgresError", code: "22P02", severity: "ERROR", detail: `Key (name)=(${typed})`, query: `select '${typed}'`, parameters: [typed] }); };
  edits.length = 0;
  const log = await errorLog(async () => {
    const r = await handleInteraction(command({ data: { name: "region", options: [{ name: "create", type: 1, options: [{ name: "name", type: 3, value: typed }] }] } }), deps({ sql: failing as never }));
    assert.deepEqual(r.response, DEFERRED);
    await r.background!();
  });
  assert.deepEqual(edits, [REPLIES.failed]);
  assert.match(log, new RegExp(`^command region create failed in server ${GUILD}: PostgresError code=22P02 severity=ERROR`));
  assert.match(log, /\n\s+at /, "the stack frames are kept");
  for (const part of [typed, "Bobby", "drop table", "invalid input syntax", "Key (name)", "interaction-token-for-this-test"]) assert.ok(!log.includes(part), `the log must not contain ${part}`);

  // Names in the log come from fixed lists: an unknown subcommand or a made-up server id is not echoed.
  const odd = await errorLog(async () => {
    const r = await handleInteraction(command({ guild_id: "evil\nserver", data: { name: "region", options: [{ name: "show", type: 1 }] } }), deps({ sql: failing as never, allowlist: "all" }));
    await r.background!();
  });
  assert.match(odd, /^command region show failed in server \?: /);
  assert.ok(!odd.includes("evil"));

  // Autocomplete has no reply to give: it logs the same way and offers nothing.
  const acLog = await errorLog(async () => {
    const r = await handleInteraction(command({ type: 4, data: { name: "region", options: [{ name: "set", type: 1, options: [{ name: "region", type: 3, value: typed, focused: true }] }] } }), deps({ sql: failing as never }));
    assert.deepEqual(r.response, { type: 8, data: { choices: [] } });
  });
  assert.match(acLog, /^autocomplete failed: PostgresError code=22P02/);
  assert.ok(!acLog.includes(typed));
});

test("describeError and errorKind: name and codes, no message; redact covers the bot token and the cron secret", () => {
  const err = Object.assign(new Error('duplicate key value violates unique constraint "x" DETAIL: Key (display_name)=(Some Player)'), {
    name: "PostgresError", code: "23505", severity: "ERROR", table_name: "players", constraint_name: "players_pkey", routine: "_bt_check_unique", detail: "Key (display_name)=(Some Player)",
  });
  assert.equal(errorKind(err), "PostgresError code=23505 severity=ERROR table_name=players constraint_name=players_pkey routine=_bt_check_unique");
  const text = describeError(err);
  assert.ok(text.startsWith(errorKind(err)));
  assert.ok(!text.includes("Some Player") && !text.includes("duplicate key"));
  assert.equal(errorKind(Object.assign(new Error("Missing Access"), { name: "DiscordError", status: 403, code: 50001 })), "DiscordError code=50001 status=403");
  assert.equal(errorKind("a string"), "an error that is not an Error object");
  assert.equal(errorKind(Object.assign(new Error("x"), { name: "Odd name\nwith a line", code: "a b\nc" })), "Odd_name_with_a_line code=a_b_c");

  const saved = { token: process.env.DISCORD_BOT_TOKEN, secret: process.env.CRON_SECRET };
  process.env.DISCORD_BOT_TOKEN = "bot-token-for-this-test.abc.def";
  process.env.CRON_SECRET = "cron-secret-for-this-test";
  try {
    const out = redact("Authorization: Bot bot-token-for-this-test.abc.def and Bearer cron-secret-for-this-test");
    assert.ok(!out.includes("bot-token-for-this-test") && !out.includes("cron-secret-for-this-test"), out);
  } finally {
    if (saved.token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = saved.token;
    if (saved.secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved.secret;
  }
});

test("BOT_PAUSED: only the exact word true pauses", () => {
  assert.equal(isPaused({ BOT_PAUSED: "true" }), true);
  for (const value of [undefined, "", "TRUE", "True", "1", "yes", " true", "false"]) assert.equal(isPaused({ BOT_PAUSED: value }), false, String(value));
});

test("a paused cron does nothing at all: no query, no call to Discord, status paused", async () => {
  const untouchable = new Proxy(function () {}, { get: () => assert.fail("should not query"), apply: () => assert.fail("should not query") }) as unknown as Sql;
  const silent: DiscordClient = { ...discord, createMessage: async () => assert.fail("should not post"), listAppEmojis: async () => assert.fail("should not read emoji") };
  for (const opts of [{}, { dryRun: true }, { monthOverride: "2026-10" }]) {
    const summary = await runCron({ sql: untouchable, discord: silent, allowlist: "all", now: new Date("2026-11-07T08:30:00Z"), paused: true }, opts);
    assert.equal(summary.status, "paused");
    assert.deepEqual([summary.pruned, summary.posted, summary.wouldPost, summary.failed, summary.deferred], [[], [], [], [], []]);
    assert.equal(summary.pruneError, undefined);
  }
});

test("waitText rounds up and reads naturally; limitsWith overrides one value at a time", () => {
  assert.deepEqual([0, 0.2, 1, 29.1, 59, 60, 61, 119, 120, 600].map(waitText), ["1 second", "1 second", "1 second", "30 seconds", "59 seconds", "1 minute", "2 minutes", "2 minutes", "2 minutes", "10 minutes"]);
  assert.deepEqual(limitsWith(undefined), { ...LIMITS });
  assert.equal(limitsWith({ maxServers: 3 }).maxServers, 3);
  assert.equal(limitsWith({ maxServers: 3 }).maxCustomRegions, LIMITS.maxCustomRegions);
});

test("the limits as shipped", () => {
  assert.deepEqual(
    [LIMITS.previewCooldownSeconds, LIMITS.regionChangesPerWindow, LIMITS.regionChangeWindowSeconds, LIMITS.maxServers, LIMITS.maxCustomRegions, LIMITS.postCacheSeconds, LIMITS.blocklistCacheSeconds],
    [30, 30, 600, 100, 200, 300, 60],
  );
});

test("blocklist input: a server id is 17 to 20 digits; a reason is one clean line", () => {
  for (const id of ["12345678901234567", "123456789012345678", "12345678901234567890"]) assert.equal(isGuildId(id), true, id);
  for (const id of ["1234567890123456", "123456789012345678901", "12345678901234567a", "", " 123456789012345678", undefined, 123456789012345678n]) assert.equal(isGuildId(id), false, String(id));
  assert.equal(cleanReason("  spam \n and\tabuse \u0007 "), "spam and abuse");
  assert.equal(cleanReason(""), null);
  assert.equal(cleanReason("   "), null);
  assert.equal(cleanReason(null), null);
  assert.equal(cleanReason("x".repeat(900))!.length, 500);
});
