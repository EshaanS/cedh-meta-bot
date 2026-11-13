// Refreshes the data: backfill the most recent full months, then classify, geocode, regions, standings,
// pair-commanders and color-identity, in that order, stopping at the first step that fails. Every run is
// recorded in refresh_runs; the cron posts a month only from a fully successful, recent run that covered it.
// Usage: refresh [--months N] [--quiet]
//   --months N  how many full calendar months backfill is asked for (default 2). Use a larger N before posting
//               an older month by hand; backfill still skips months it has already logged as final.
//   --quiet     discard what the steps print and show only each step's name, time and exit code. The scheduled
//               workflow uses it, because its logs are public. Run without it to see why a step failed.
// The steps are the same scripts `npm run backfill` and the others run; each is idempotent, so a failed
// refresh is simply run again.
// Data provided by TopDeck.gg — https://topdeck.gg
import { parseArgs } from "node:util";
import { connect } from "./lib/db";
import { refreshStore, runRefresh, spawnStep } from "./lib/refresh";

async function main() {
  const { values } = parseArgs({ options: { months: { type: "string", default: "2" }, quiet: { type: "boolean", default: false } } });
  const months = Number(values.months);
  if (!Number.isInteger(months) || months < 1 || months > 120) throw new Error("usage: refresh [--months N] [--quiet]   (N from 1 to 120)");

  const quiet = values.quiet;
  // In quiet mode not even the connection's "DB target" line is printed.
  const realWrite = process.stderr.write.bind(process.stderr);
  const withSql = async <T>(fn: (sql: ReturnType<typeof connect>) => Promise<T>): Promise<T> => {
    if (quiet) process.stderr.write = (() => true) as typeof process.stderr.write;
    let sql: ReturnType<typeof connect>;
    try {
      sql = connect();
    } finally {
      process.stderr.write = realWrite;
    }
    try {
      return await fn(sql);
    } finally {
      await sql.end();
    }
  };

  const result = await runRefresh(
    { store: refreshStore(withSql), runStep: spawnStep({ quiet }), now: () => new Date(), log: (line) => console.log(line) },
    { months },
  );
  process.exitCode = result.success ? 0 : 1;
}

// Unlike the other scripts this one prints no stack trace: the workflow's logs are public, and a database
// error can carry connection details or a row. The message names the kind of failure only.
main().catch((err: unknown) => {
  const usage = err instanceof Error && err.message.startsWith("usage:") ? err.message : null;
  process.stderr.write(usage ? `${usage}\n` : "refresh failed before or after its steps (the run could not be recorded). Check DATABASE_URL and that migration 019 is applied.\n");
  process.exit(1);
});
