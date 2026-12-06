// Calls the site's cron until every server waiting for last month's report has had it (scripts/lib/post-loop.ts).
// The Post workflow runs it daily at 08:10 UTC; run it by hand with CRON_SECRET and SITE_URL set:
//   npm run post-loop
// Prints one line per round (HTTP code, status and counts; never the reply, which lists server ids) and exits
// with 1 when the site did not answer 200, when two rounds in a row made no progress, or at the round limit. In
// GitHub Actions it also writes the outcome, the number of rounds and the servers still deferred to the step's
// outputs, for the workflow's failure alert.
import { appendFileSync } from "node:fs";
import { exitWithError } from "./lib/errors";
import { callCron, runPostLoop } from "./lib/post-loop";

async function main() {
  const siteUrl = process.env.SITE_URL;
  const secret = process.env.CRON_SECRET;
  if (!siteUrl || !secret) throw new Error("SITE_URL and CRON_SECRET must be set");
  const result = await runPostLoop({
    call: () => callCron(siteUrl, secret),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
  });
  console.log(`loop: ${result.outcome} after ${result.rounds} ${result.rounds === 1 ? "round" : "rounds"}, posted ${result.posted}, still deferred ${result.deferred}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `outcome=${result.outcome}\nrounds=${result.rounds}\ndeferred=${result.deferred}\n`);
  }
  if (!result.ok) process.exitCode = 1;
}

main().catch((err: unknown) => exitWithError("post-loop", err));
