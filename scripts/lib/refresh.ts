// The refresh: the pipeline's steps in order, stopping at the first failure, with one row in refresh_runs per
// run (migration 019). The cron posts only from a fully successful, recent run (src/server/cron.ts), so the
// row is written by this one code path whether the run is started by hand or by the scheduled workflow.
//
// Nothing here prints or stores an error message: a failure is recorded as the name of the step that failed.
// Each step is one of the existing scripts, run as its own process, so the scripts stay as they are.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Sql } from "./db";
import { fullMonthWindows } from "./topdeck";

export type RefreshStep = { name: string; script: string; args: string[] };

/** The steps of one refresh, in order, for the `months` most recent full calendar months. */
export const refreshSteps = (months: number): RefreshStep[] => [
  { name: "backfill", script: "scripts/backfill.ts", args: ["--months", String(months)] },
  { name: "classify", script: "scripts/classify.ts", args: [] },
  { name: "geocode", script: "scripts/geocode.ts", args: [] },
  { name: "regions", script: "scripts/regions.ts", args: [] },
  { name: "standings", script: "scripts/fetch-standings.ts", args: [] },
  { name: "pair-commanders", script: "scripts/fetch-pair-commanders.ts", args: [] },
  { name: "color-identity", script: "scripts/fetch-color-identity.ts", args: [] },
];

/** Runs one step and resolves to its exit code (anything but 0 is a failure). */
export type StepRunner = (step: RefreshStep) => Promise<number>;

/** Where a run is recorded. `start` returns the run's id. */
export type RefreshStore = {
  start(run: { startedAt: Date; firstMonth: string; lastMonth: string }): Promise<number>;
  finish(id: number, result: { finishedAt: Date; success: boolean; failedStep: string | null }): Promise<void>;
};

export type RefreshResult = {
  success: boolean;
  failedStep: string | null;
  /** First day of the first and last month covered, "YYYY-MM-01". */
  firstMonth: string;
  lastMonth: string;
  stepsRun: string[];
};

export type RefreshDeps = { store: RefreshStore; runStep: StepRunner; now: () => Date; log: (line: string) => void };

/**
 * One refresh. The run is recorded before the first step and again at the end; a run that dies in between
 * leaves a row with no outcome, which never counts as successful. A step fails when it exits with anything
 * but 0 or can't be started; the steps after it are not run.
 */
export async function runRefresh(deps: RefreshDeps, opts: { months: number }): Promise<RefreshResult> {
  if (!Number.isInteger(opts.months) || opts.months < 1 || opts.months > 120) throw new Error("months must be a whole number from 1 to 120");
  const windows = fullMonthWindows(opts.months, deps.now());
  const firstMonth = `${windows[0]!.label}-01`;
  const lastMonth = `${windows.at(-1)!.label}-01`;
  const id = await deps.store.start({ startedAt: deps.now(), firstMonth, lastMonth });
  deps.log(`refresh: run ${id} covers ${windows[0]!.label} to ${windows.at(-1)!.label}`);

  const stepsRun: string[] = [];
  let failedStep: string | null = null;
  for (const step of refreshSteps(opts.months)) {
    const began = Date.now();
    stepsRun.push(step.name);
    let code: number;
    try {
      code = await deps.runStep(step);
    } catch {
      code = -1; // the step could not be started; what went wrong is deliberately not printed or stored
    }
    const seconds = ((Date.now() - began) / 1000).toFixed(1);
    if (code !== 0) {
      failedStep = step.name;
      deps.log(`refresh: ${step.name} FAILED (exit ${code}) after ${seconds}s; the remaining steps were not run`);
      break;
    }
    deps.log(`refresh: ${step.name} ok (${seconds}s)`);
  }

  const success = failedStep === null;
  await deps.store.finish(id, { finishedAt: deps.now(), success, failedStep });
  deps.log(success ? `refresh: run ${id} succeeded` : `refresh: run ${id} failed at ${failedStep}`);
  return { success, failedStep, firstMonth, lastMonth, stepsRun };
}

/** refresh_runs in Postgres. `withSql` opens a connection for one statement, so none is held while the steps run. */
export function refreshStore(withSql: <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>): RefreshStore {
  return {
    start: ({ startedAt, firstMonth, lastMonth }) =>
      withSql(async (sql) => {
        const [row] = await sql<{ id: string }[]>`
          insert into refresh_runs (started_at, first_month, last_month)
          values (${startedAt}, ${firstMonth}::date, ${lastMonth}::date)
          returning id`;
        return Number(row!.id);
      }),
    finish: (id, { finishedAt, success, failedStep }) =>
      withSql(async (sql) => {
        await sql`
          update refresh_runs set finished_at = ${finishedAt}, success = ${success}, failed_step = ${failedStep}
          where id = ${id}`;
      }),
  };
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Runs a step's script the way `npm run` does, as a child process with this process's environment. With
 * `quiet`, everything the script prints is discarded: the scheduled workflow's logs are public, and an error
 * from the database can quote the row it failed on.
 */
export const spawnStep = (opts: { quiet: boolean }): StepRunner => (step) =>
  new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", step.script, ...step.args], {
      cwd: ROOT,
      env: process.env,
      stdio: opts.quiet ? "ignore" : "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? -1)); // null means killed by a signal
  });
