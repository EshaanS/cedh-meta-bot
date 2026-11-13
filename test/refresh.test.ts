// The refresh runner: the steps in order, a stop at the first failure, one recorded row per run, and nothing
// in its output or its row but step names. The Postgres part (the real refresh_runs table) runs only when
// TEST_DATABASE_URL is set; nothing here calls TopDeck or Scryfall.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Sql } from "../scripts/lib/db";
import { refreshSteps, refreshStore, runRefresh, spawnStep, type RefreshStep, type RefreshStore } from "../scripts/lib/refresh";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STEP_NAMES = ["backfill", "classify", "geocode", "regions", "standings", "pair-commanders", "color-identity"];

/** A store that keeps rows in memory, a step runner that answers from `codes`, and the lines logged. */
function fakes(codes: Record<string, number | Error> = {}, startAt = "2026-11-07T05:40:00Z") {
  const rows: { id: number; startedAt: Date; firstMonth: string; lastMonth: string; finishedAt?: Date; success?: boolean; failedStep?: string | null }[] = [];
  const ran: RefreshStep[] = [];
  const lines: string[] = [];
  let clock = Date.parse(startAt);
  const store: RefreshStore = {
    start: async (run) => { rows.push({ id: rows.length + 1, ...run }); return rows.length; },
    finish: async (id, result) => { Object.assign(rows[id - 1]!, result); },
  };
  const deps = {
    store,
    runStep: async (step: RefreshStep) => {
      ran.push(step);
      const answer = codes[step.name] ?? 0;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    now: () => new Date((clock += 60_000)), // a minute passes between looks at the clock
    log: (line: string) => { lines.push(line); },
  };
  return { rows, ran, lines, deps };
}

test("refresh: the seven steps in order, each an existing script, with backfill asked for the months", async () => {
  assert.deepEqual(refreshSteps(2).map((s) => s.name), STEP_NAMES);
  assert.deepEqual(refreshSteps(2).map((s) => [s.script, s.args]), [
    ["scripts/backfill.ts", ["--months", "2"]],
    ["scripts/classify.ts", []],
    ["scripts/geocode.ts", []],
    ["scripts/regions.ts", []],
    ["scripts/fetch-standings.ts", []],
    ["scripts/fetch-pair-commanders.ts", []],
    ["scripts/fetch-color-identity.ts", []],
  ]);
  assert.deepEqual(refreshSteps(5)[0]!.args, ["--months", "5"]);
  for (const s of refreshSteps(2)) assert.ok(existsSync(`${ROOT}${s.script}`), s.script);
  // `npm run refresh` is this runner, not a chain of commands that could drift from it.
  const scripts = (JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as { scripts: Record<string, string> }).scripts;
  assert.equal(scripts.refresh, "tsx --env-file-if-exists=.env scripts/refresh.ts");

  const f = fakes();
  const result = await runRefresh(f.deps, { months: 2 });
  assert.deepEqual(f.ran.map((s) => s.name), STEP_NAMES);
  assert.deepEqual(result, { success: true, failedStep: null, firstMonth: "2026-09-01", lastMonth: "2026-10-01", stepsRun: STEP_NAMES });
});

test("refresh: a successful run is recorded with its start, its end and the months it covered", async () => {
  const f = fakes();
  await runRefresh(f.deps, { months: 2 });
  assert.equal(f.rows.length, 1);
  const row = f.rows[0]!;
  assert.deepEqual([row.firstMonth, row.lastMonth, row.success, row.failedStep], ["2026-09-01", "2026-10-01", true, null]);
  assert.ok(row.finishedAt!.getTime() > row.startedAt.getTime());
  assert.equal(f.lines[0], "refresh: run 1 covers 2026-09 to 2026-10");
  assert.equal(f.lines.at(-1), "refresh: run 1 succeeded");
  assert.deepEqual(f.lines.slice(1, -1).map((l) => l.replace(/\(\d+\.\d+s\)/, "(time)")), STEP_NAMES.map((n) => `refresh: ${n} ok (time)`));
});

test("refresh: months covered are full calendar months before the run, across a year end", async () => {
  const months = async (startAt: string, n: number) => {
    const f = fakes({}, startAt);
    const r = await runRefresh(f.deps, { months: n });
    return [r.firstMonth, r.lastMonth];
  };
  assert.deepEqual(await months("2026-11-07T05:40:00Z", 2), ["2026-09-01", "2026-10-01"]);
  assert.deepEqual(await months("2026-11-30T23:00:00Z", 1), ["2026-10-01", "2026-10-01"]);
  assert.deepEqual(await months("2026-11-07T05:40:00Z", 4), ["2026-07-01", "2026-10-01"]);
  assert.deepEqual(await months("2027-01-07T05:40:00Z", 2), ["2026-11-01", "2026-12-01"]);
});

test("refresh: stops at the first step that fails and records that step's name", async () => {
  const f = fakes({ geocode: 3, standings: 1 });
  const result = await runRefresh(f.deps, { months: 2 });
  assert.deepEqual(f.ran.map((s) => s.name), ["backfill", "classify", "geocode"], "nothing after the failed step runs");
  assert.deepEqual([result.success, result.failedStep, result.stepsRun], [false, "geocode", ["backfill", "classify", "geocode"]]);
  const row = f.rows[0]!;
  assert.deepEqual([row.success, row.failedStep], [false, "geocode"]);
  assert.ok(row.finishedAt);
  assert.match(f.lines.at(-2)!, /^refresh: geocode FAILED \(exit 3\) after \d+\.\d+s; the remaining steps were not run$/);
  assert.equal(f.lines.at(-1), "refresh: run 1 failed at geocode");

  // The first step failing runs nothing else; the last step failing still fails the run.
  const first = fakes({ backfill: 1 });
  assert.deepEqual([(await runRefresh(first.deps, { months: 2 })).failedStep, first.ran.length], ["backfill", 1]);
  const last = fakes({ "color-identity": 1 });
  assert.deepEqual([(await runRefresh(last.deps, { months: 2 })).failedStep, last.ran.length], ["color-identity", 7]);
});

test("refresh: an error's text never reaches the output or the row, only the step's name", async () => {
  const secret = "postgres://postgres.abcdefgh:hunter2-password@aws-0.pooler.example:5432/postgres";
  const error = new Error(`connect failed for ${secret} with key td-key-123456; failing row contains (testplayer0000000000000000000, Some Player Name)`);
  const f = fakes({ classify: error });
  const result = await runRefresh(f.deps, { months: 2 });
  assert.deepEqual([result.success, result.failedStep], [false, "classify"]);
  const everything = JSON.stringify([f.lines, f.rows, result]);
  for (const leaked of ["hunter2", "pooler.example", "td-key", "Some Player Name", "testplayer", "connect failed"]) assert.ok(!everything.includes(leaked), leaked);
  assert.deepEqual(Object.keys(f.rows[0]!).sort(), ["failedStep", "finishedAt", "firstMonth", "id", "lastMonth", "startedAt", "success"]);
  assert.match(f.lines.at(-2)!, /^refresh: classify FAILED \(exit -1\)/);
});

test("refresh: bad input and a run that can't be recorded run no step", async () => {
  for (const months of [0, -1, 1.5, 121, Number.NaN]) {
    const f = fakes();
    await assert.rejects(runRefresh(f.deps, { months }), /months must be a whole number/);
    assert.deepEqual([f.rows.length, f.ran.length], [0, 0]);
  }
  const f = fakes();
  f.deps.store.start = async () => { throw new Error("no database"); };
  await assert.rejects(runRefresh(f.deps, { months: 2 }), /no database/);
  assert.equal(f.ran.length, 0, "no step runs unless the run is on record first");
});

// ---------- the real step runner and the command line ----------

/** Runs a little program that uses spawnStep on a script that fails without touching a database or the network. */
const viaSpawnStep = (quiet: boolean, args: string[]) => {
  const program = `
    import { spawnStep } from "./scripts/lib/refresh";
    const code = await spawnStep({ quiet: ${quiet} })({ name: "probe", script: "scripts/optout.ts", args: ${JSON.stringify(args)} });
    process.stdout.write("exit=" + code);`;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], { cwd: ROOT, encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });
};

test("spawnStep: runs the script as its own process and returns its exit code; --quiet discards what it prints", () => {
  // `optout add <bad id>` stops with an error before it connects to anything.
  const loud = viaSpawnStep(false, ["add", "not-an-id"]);
  assert.match(loud.stdout, /exit=1$/);
  assert.match(loud.stderr, /28-character TopDeck account id/, "normally the step's own output passes through");
  const quiet = viaSpawnStep(true, ["add", "not-an-id"]);
  assert.equal(quiet.stdout, "exit=1");
  assert.equal(quiet.stderr, "", "quiet: nothing the step prints is shown");
});

test("the refresh command: usage errors, and a run that can't be recorded fails without a stack trace or secrets", () => {
  const run = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/refresh.ts", ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  const usage = run(["--months", "0"], { DATABASE_URL: "" });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^usage: refresh \[--months N\] \[--quiet\]/);

  // No database: the run can't be put on record, so no step is started (no TopDeck call is made).
  const secret = "postgres://postgres.abcdefgh:hunter2-password@127.0.0.1:1/postgres";
  for (const quiet of [[], ["--quiet"]]) {
    const r = run(quiet, { DATABASE_URL: secret, TOPDECK_API_KEY: "td-key-123456" });
    assert.equal(r.status, 1);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.match(out, /refresh failed before or after its steps \(the run could not be recorded\)/);
    for (const leaked of ["hunter2", "abcdefgh", "td-key", "    at ", "ECONNREFUSED"]) assert.ok(!out.includes(leaked), `${leaked} in: ${out}`);
    assert.ok(!/refresh: backfill/.test(out), "no step ran");
    if (quiet.length) assert.ok(!out.includes("DB target"), "quiet: not even the connection line");
  }
});

// ---------- refresh_runs in Postgres ----------

const url = process.env.TEST_DATABASE_URL;

describe("refresh_runs against Postgres", { skip: url ? false : "TEST_DATABASE_URL not set" }, () => {
  let sql: Sql;
  // This file's rows: runs that cover months of the year 2044.
  const cleanup = () => sql`delete from refresh_runs where first_month >= '2044-01-01' and last_month <= '2044-12-01'`;
  const mine = () => sql<{ success: boolean | null; failed_step: string | null; first_month: string; last_month: string; started: string; finished: string | null }[]>`
    select success, failed_step, first_month::text, last_month::text, started_at::text as started, finished_at::text as finished
    from refresh_runs where first_month >= '2044-01-01' and last_month <= '2044-12-01' order by id`;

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

  test("a run is on record before its first step, and its outcome replaces the open row", async () => {
    const store = refreshStore((fn) => fn(sql));
    let clock = Date.parse("2044-06-07T05:40:00Z");
    const seen: (boolean | null)[] = [];
    const deps = {
      store,
      runStep: async (step: RefreshStep) => {
        if (step.name === "backfill") seen.push((await mine()).at(-1)!.success);
        return step.name === "regions" ? 2 : 0;
      },
      now: () => new Date((clock += 60_000)),
      log: () => {},
    };
    const failed = await runRefresh(deps, { months: 2 });
    assert.deepEqual(seen, [null], "while the steps run the row has no outcome");
    assert.deepEqual([failed.success, failed.failedStep], [false, "regions"]);
    deps.runStep = async () => 0;
    const ok = await runRefresh(deps, { months: 3 });
    assert.equal(ok.success, true);

    const rows = await mine();
    assert.deepEqual(rows.map((r) => [r.success, r.failed_step, r.first_month, r.last_month]), [
      [false, "regions", "2044-04-01", "2044-05-01"],
      [true, null, "2044-03-01", "2044-05-01"],
    ]);
    for (const r of rows) assert.ok(r.finished !== null && new Date(r.finished) > new Date(r.started));
    const columns = await sql<{ column_name: string }[]>`select column_name from information_schema.columns where table_name = 'refresh_runs' and table_schema = current_schema() order by 1`;
    assert.deepEqual(columns.map((c) => c.column_name), ["failed_step", "finished_at", "first_month", "id", "last_month", "started_at", "success"], "nothing else can be stored: no message, no output");
  });

  test("the table refuses an outcome that contradicts itself", async () => {
    const insert = (finished: string | null, success: boolean | null, failedStep: string | null, first = "2044-08-01", last = "2044-09-01") => sql`
      insert into refresh_runs (started_at, finished_at, success, failed_step, first_month, last_month)
      values ('2044-10-07T05:40:00Z', ${finished}, ${success}, ${failedStep}, ${first}::date, ${last}::date)`;
    await assert.rejects(insert("2044-10-07T05:50:00Z", true, "backfill"), /refresh_runs_outcome/, "a success with a failed step");
    await assert.rejects(insert("2044-10-07T05:50:00Z", false, null), /refresh_runs_outcome/, "a failure without its step");
    await assert.rejects(insert(null, true, null), /refresh_runs_outcome/, "a success that never finished");
    await assert.rejects(insert("2044-10-07T05:50:00Z", null, null), /refresh_runs_outcome/, "finished without an outcome");
    await assert.rejects(insert(null, null, null, "2044-09-01", "2044-08-01"), /refresh_runs_months/, "months the wrong way round");
  });
});
