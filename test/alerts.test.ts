// Operator alerts, the posting loop and the stored post errors, without a database: the webhook sender, the alert
// texts, the loop's stop rules, the workflow's failure-alert script (run as a child process against a local
// webhook), the Discord error codes and the /region show lines. The database side (dedupe, every alert condition
// in the cron, the loop against a real cron) is in test/alerts-capacity-db.test.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describeError, errorKind, redact } from "../scripts/lib/errors";
import { callCron, readReply, runPostLoop, type CronReply } from "../scripts/lib/post-loop";
import { DiscordError } from "../src/server/discord";
import { idList, OpsWebhookError, postToWebhook, shortKind, stepName, texts } from "../src/server/ops-alerts";
import { postErrorLine, postErrorName, POST_ERRORS } from "../src/server/post-errors";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOK = "https://discord.com/api/webhooks/1234567890/sEcReT-ToKeN_value";

/** A fake fetch: answers in turn, records what it was sent. */
function fakeFetch(answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; body: string }[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    return next();
  }) as typeof fetch;
  return { fn, calls };
}
const json = (status: number, body: unknown = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ---------- the webhook sender ----------

test("webhook: one POST with wait=true, the text and no mentions", async () => {
  const f = fakeFetch([json(200, { id: "1" })]);
  await postToWebhook(HOOK, "Field Report: hello", 2_000, f.fn);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.url, `${HOOK}?wait=true`);
  assert.deepEqual(JSON.parse(f.calls[0]!.body), { content: "Field Report: hello", allowed_mentions: { parse: [] } });
});

test("webhook: a 429 is honored once; a second 429, a 500 or a 404 is an error that names the status only", async () => {
  const ok = fakeFetch([json(429, { retry_after: 0.05 }), json(200)]);
  await postToWebhook(HOOK, "x", 2_000, ok.fn);
  assert.equal(ok.calls.length, 2);

  for (const answers of [[json(429, { retry_after: 0.01 }), json(429, { retry_after: 0.01 })], [json(500)], [json(404)]]) {
    const f = fakeFetch(answers);
    const err = await postToWebhook(HOOK, "x", 2_000, f.fn).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof OpsWebhookError);
    assert.ok(!describeError(err).includes("sEcReT") && !String((err as Error).message).includes("webhooks"));
  }
  // A 429 asking for longer than the alert has is not waited for.
  const long = fakeFetch([json(429, { retry_after: 30 })]);
  const started = Date.now();
  assert.ok((await postToWebhook(HOOK, "x", 500, long.fn).catch((e: unknown) => e)) instanceof OpsWebhookError);
  assert.ok(Date.now() - started < 400);
});

test("webhook: a hanging webhook is given up after the timeout", async () => {
  const hang = (async (_url: string | URL, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const started = Date.now();
  const err = await postToWebhook(HOOK, "x", 300, hang).catch((e: unknown) => e);
  assert.ok(err instanceof Error);
  assert.ok(Date.now() - started < 1_500);
  assert.ok(!errorKind(err).includes("sEcReT"));
});

test("webhook: the URL and its token are redacted wherever an error could print them", () => {
  const before = process.env.OPS_WEBHOOK_URL;
  process.env.OPS_WEBHOOK_URL = HOOK;
  try {
    assert.equal(redact(`posting to ${HOOK} failed`), "posting to [redacted] failed");
    assert.equal(redact("POST /webhooks/1234567890/sEcReT-ToKeN_value -> 500"), "POST /webhooks/1234567890/[redacted] -> 500");
  } finally {
    if (before === undefined) delete process.env.OPS_WEBHOOK_URL;
    else process.env.OPS_WEBHOOK_URL = before;
  }
});

// ---------- the texts ----------

test("alert texts: ids, counts, months, codes and times only", () => {
  const now = new Date("2026-12-09T08:30:00Z");
  const state = { lastSuccess: new Date("2026-12-06T05:51:00Z"), latest: { startedAt: new Date("2026-12-09T05:40:00Z"), success: false, failedStep: "standings" } };
  assert.equal(texts.dataStale("2026-11", 3, state, now),
    'Field Report: the November 2026 report is waiting for data: 3 servers are waiting. Last successful refresh 2026-12-06 05:51 UTC (74 h ago); latest run 2026-12-09 05:40 UTC failed at step "standings".');
  assert.equal(texts.heartbeat(state, now, 48),
    'Field Report: no successful data refresh for 74 h (last 2026-12-06 05:51 UTC; latest run 2026-12-09 05:40 UTC, failed at step "standings"). Check the Refresh workflow\'s runs in GitHub Actions.');
  assert.match(texts.heartbeat({ lastSuccess: state.lastSuccess, latest: { ...state.latest, startedAt: new Date("2026-12-06T05:40:00Z") } }, now, 48), /may be disabled/);
  assert.match(texts.heartbeat({ lastSuccess: null, latest: null }, now, 48), /^Field Report: no successful data refresh for at least 48 h \(no run recorded\)\. No run has started/);
  assert.equal(texts.postFailed("2026-11", "missing_permissions", 50013, ["111111111111111111", "222222222222222222"]),
    "Field Report: 2 November 2026 posts failed: missing_permissions (Discord 50013). Servers: 111111111111111111, 222222222222222222.");
  assert.equal(texts.composeFailed("2026-11", 1, 2, ["PostgresError 57014"]),
    "Field Report: composing the November 2026 report failed for 1 region (2 servers waiting; PostgresError 57014). Those servers were not claimed and will be tried again.");
  assert.equal(texts.summary("2026-11", 87, { missing_permissions: 2 }, 0),
    "Field Report: November 2026 report finished: 87 servers posted, 2 failed (missing_permissions 2), 0 waiting.");
  assert.match(texts.deferred("2026-11", 12), /^Field Report: 12 servers still haven't had the November 2026 report/);
  assert.match(texts.pruneTooMany(7, 9), /7 of 9 known servers/);
});

test("alert texts: anything that is not an id, a step name or a code is left out", () => {
  assert.equal(idList(["123456789012345678", "Evil Server <@&1>", "@everyone", "987654321098765432"]), "123456789012345678, 987654321098765432");
  assert.match(idList(Array.from({ length: 13 }, (_, i) => String(100000000000000000 + i))), /\+3 more$/);
  assert.equal(stepName("pair-commanders"), "pair-commanders");
  for (const bad of ["Evil Step", "x; rm -rf /", "<@&1>", "", null, undefined]) assert.equal(stepName(bad as string), "?");
  const pg = Object.assign(new Error('value "Evil Player" is out of range'), { name: "PostgresError", code: "57014" });
  assert.equal(shortKind(pg), "PostgresError 57014");
  assert.equal(shortKind(new DiscordError(403, 50013, "Missing Permissions in Evil Channel")), "DiscordError 50013");
  assert.equal(shortKind(Object.assign(new Error("x"), { name: "Evil <@&1> Name", code: "Evil Code!" })), "Evil1Name EvilCode");
});

// ---------- stored post errors ----------

test("post errors: Discord's codes become code names, and /region show explains each", () => {
  assert.equal(postErrorName(new DiscordError(403, 50013, "")), "missing_permissions");
  assert.equal(postErrorName(new DiscordError(403, 50001, "")), "missing_access");
  assert.equal(postErrorName(new DiscordError(404, 10003, "")), "channel_gone");
  assert.equal(postErrorName(new DiscordError(429, undefined, "")), "rate_limited");
  assert.equal(postErrorName(new DiscordError(500, undefined, "")), "discord_error");
  assert.equal(postErrorName(new DiscordError(404, 10004, "")), null, "an unknown server's data is deleted instead");
  assert.equal(postErrorName(new TypeError("fetch failed")), null, "not Discord's answer: nothing is stored");
  for (const name of POST_ERRORS) assert.match(postErrorLine(name)!, /^Last report could not be posted/);
  assert.equal(postErrorLine("missing_permissions"),
    "Last report could not be posted: the bot can't send messages in the report channel. Check its permissions there (View Channel, Send Messages, Embed Links), then run /channel set again or wait for the next run.");
  assert.equal(postErrorLine("channel_gone"), "Last report could not be posted: the report channel no longer exists. Choose one with /channel set.");
  assert.equal(postErrorLine(null), null);
  assert.equal(postErrorLine("something else"), null);
});

// ---------- the posting loop ----------

/** A queue of `servers` servers, `perRound` posted per call; the cron's reply as the loop sees it. */
function queue(servers: number, perRound: number, overrides: Partial<CronReply>[] = []) {
  let left = servers;
  let calls = 0;
  const call = async (): Promise<CronReply> => {
    const o = overrides[calls++] ?? {};
    const posted = Math.min(left, o.posted ?? perRound);
    left -= posted;
    return { http: 200, status: "ok", posted, failed: 0, alreadyClaimed: 0, deferred: left, ...o };
  };
  return { call, calls: () => calls, left: () => left };
}
const quiet = { sleep: async () => {}, log: () => {} };

test("loop: calls until nothing is deferred, and prints counts only", async () => {
  const q = queue(100, 15);
  const lines: string[] = [];
  const r = await runPostLoop({ call: q.call, sleep: async () => {}, log: (l) => lines.push(l) });
  assert.deepEqual([r.outcome, r.ok, r.rounds, r.posted, r.deferred, q.left()], ["done", true, 7, 100, 0, 0]);
  assert.equal(lines[0], "round 1: HTTP 200, status ok, posted 15, failed 0, deferred 85, already claimed 0");
});

test("loop: stops after two rounds without progress, at the round limit, on an error, and when there is nothing to post", async () => {
  // A region that never composes: its servers stay deferred and nothing else moves.
  const stuck = queue(10, 0, [{ posted: 6 }]);
  assert.deepEqual(await runPostLoop({ call: stuck.call, ...quiet }).then((r) => [r.outcome, r.ok, r.rounds, r.deferred]), ["no_progress", false, 3, 4]);

  const slow = queue(100, 1);
  assert.deepEqual(await runPostLoop({ call: slow.call, ...quiet }, { maxRounds: 20 }).then((r) => [r.outcome, r.ok, r.rounds, r.deferred]), ["round_limit", false, 20, 80]);

  for (const http of [401, 500, 504, 0]) {
    const q = queue(10, 1, [{ http }]);
    assert.deepEqual(await runPostLoop({ call: q.call, ...quiet }).then((r) => [r.outcome, r.ok, q.calls()]), ["http_error", false, 1]);
  }
  for (const status of ["before_post_day", "data_not_ready", "paused"]) {
    const q = queue(10, 0, [{ status, deferred: 0 }]);
    assert.deepEqual(await runPostLoop({ call: q.call, ...quiet }).then((r) => [r.outcome, r.ok, q.calls()]), ["nothing_to_post", true, 1]);
  }
  // Another run posting the servers (already claimed) is progress; failed posts alone are not.
  const shared = queue(10, 0, [{ posted: 2 }, { alreadyClaimed: 3 }, { alreadyClaimed: 3 }, { posted: 5, deferred: 0 }]);
  assert.equal((await runPostLoop({ call: shared.call, ...quiet })).outcome, "done");
  const failing = queue(10, 0, [{ posted: 1 }, { failed: 3 }, { failed: 3 }]);
  assert.equal((await runPostLoop({ call: failing.call, ...quiet })).outcome, "no_progress");
});

test("loop: the reply's ids are dropped; an unknown status or a missing answer reads as such", async () => {
  assert.deepEqual(readReply(200, { status: "ok", posted: ["1", "2"], failed: [{ guildId: "3" }], deferred: ["4"], alreadyClaimed: [] }),
    { http: 200, status: "ok", posted: 2, failed: 1, deferred: 1, alreadyClaimed: 0 });
  assert.equal(readReply(200, { status: "Evil <@&1>" }).status, "unknown");
  assert.deepEqual(readReply(200, null), { http: 200, status: "unknown", posted: 0, failed: 0, deferred: 0, alreadyClaimed: 0 });

  const f = fakeFetch([json(200, { status: "ok", posted: ["1"], deferred: [] }), json(401), () => { throw new TypeError("fetch failed"); }]);
  assert.deepEqual(await callCron("https://example.test/", "s3cret", f.fn), { http: 200, status: "ok", posted: 1, failed: 0, deferred: 0, alreadyClaimed: 0 });
  assert.equal(f.calls[0]!.url, "https://example.test/api/cron");
  assert.ok(!f.calls[0]!.url.includes("s3cret"), "the secret goes in a header, not the address");
  assert.equal((await callCron("https://example.test", "s3cret", f.fn)).http, 401);
  assert.equal((await callCron("https://example.test", "s3cret", f.fn)).http, 0);
});

// ---------- the workflows' failure alert ----------

/** Runs scripts/workflow-alert.mjs as the workflow does, against a local webhook that answers `status`. */
async function workflowAlert(env: Record<string, string>, status = 200) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString(); });
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(status, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/api/webhooks/42/hook-token-Secret`;
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ["scripts/workflow-alert.mjs"], {
      cwd: ROOT, env: { PATH: process.env.PATH ?? "", GITHUB_WORKFLOW: "Post", GITHUB_RUN_ID: "987654", ...env, ...(env.OPS_WEBHOOK_URL === "" ? {} : { OPS_WEBHOOK_URL: env.OPS_WEBHOOK_URL ?? url }) } as unknown as NodeJS.ProcessEnv,
    });
    return { bodies: bodies.map((b) => JSON.parse(b) as { content: string; allowed_mentions: unknown }), out: stdout + stderr };
  } finally {
    server.close();
  }
}

test("workflow alert: names the failed step, the loop's outcome and the run, and nothing else", async () => {
  const steps = {
    checkout: { outcome: "success", conclusion: "success", outputs: {} },
    install: { outcome: "success", conclusion: "success", outputs: {} },
    loop: { outcome: "failure", conclusion: "failure", outputs: { outcome: "round_limit", rounds: "20", deferred: "12" } },
  };
  const { bodies, out } = await workflowAlert({ STEPS: JSON.stringify(steps) });
  assert.equal(bodies.length, 1);
  assert.match(bodies[0]!.content, /^Field Report: the Post workflow failed at step "loop" \(round_limit: 20 rounds, 12 servers still deferred\) \(run 987654, \d{4}-\d\d-\d\d \d\d:\d\d UTC\)\.$/);
  assert.deepEqual(bodies[0]!.allowed_mentions, { parse: [] });
  assert.equal(out.trim(), "alert: sent");
});

test("workflow alert: hostile step data is replaced, and the URL is never printed", async () => {
  const steps = { "Evil Step <@&1>": { outcome: "failure", outputs: { outcome: "Evil Outcome", rounds: "many", deferred: "<@&1>" } } };
  const { bodies, out } = await workflowAlert({ STEPS: JSON.stringify(steps), GITHUB_WORKFLOW: "Evil <@&1>", GITHUB_RUN_ID: "1; rm" });
  assert.match(bodies[0]!.content, /^Field Report: the \? workflow failed at step "\?" \(run \?, /);
  assert.ok(!/Evil|<@&1>|rm/.test(bodies[0]!.content));
  assert.ok(!out.includes("hook-token-Secret") && !out.includes("127.0.0.1"));
  // Not JSON at all: still an alert, with "?".
  assert.match((await workflowAlert({ STEPS: "not json" })).bodies[0]!.content, /failed at step "\?"/);
});

test("workflow alert: a failing, unreachable or missing webhook prints one line and exits 0", async () => {
  const failing = await workflowAlert({ STEPS: "{}" }, 500);
  assert.equal(failing.out.trim(), "alert: not sent (HTTP 500)");
  const unreachable = await workflowAlert({ STEPS: "{}", OPS_WEBHOOK_URL: "http://127.0.0.1:1/api/webhooks/1/tok-Secret" });
  assert.match(unreachable.out.trim(), /^alert: not sent \(\w+\)$/);
  assert.ok(!unreachable.out.includes("tok-Secret"));
  const none = await workflowAlert({ STEPS: "{}", OPS_WEBHOOK_URL: "" });
  assert.deepEqual([none.out.trim(), none.bodies.length], ["alert: no webhook configured", 0]);
});

// ---------- who may touch ops_alerts ----------

test("ops_alerts: the app reads, records and releases alerts; it never updates them; the ingest role has no access", async () => {
  const { TABLE_ACCESS } = await import("../scripts/lib/db-access");
  assert.deepEqual(TABLE_ACCESS.ops_alerts!.app, { select: "all", insert: "all", delete: "all" });
  assert.deepEqual(TABLE_ACCESS.ops_alerts!.ingest, {});
});
