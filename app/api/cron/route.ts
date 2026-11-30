// Daily cron (Vercel sends Authorization: Bearer $CRON_SECRET). Query: ?dry_run=1, ?month=YYYY-MM.
import { describeError } from "../../../scripts/lib/errors";
import { guildAllowlist, isPaused, requireEnv } from "../../../src/server/config";
import { runCron } from "../../../src/server/cron";
import { discordClient } from "../../../src/server/discord";
import { getSql } from "../../../src/server/sql";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request): Promise<Response> {
  if (request.headers.get("authorization") !== `Bearer ${requireEnv("CRON_SECRET")}`) {
    return new Response("unauthorized", { status: 401 });
  }
  const url = new URL(request.url);
  const month = url.searchParams.get("month") ?? undefined;
  if (month !== undefined && !/^\d{4}-\d{2}$/.test(month)) return new Response("month must be YYYY-MM", { status: 400 });
  try {
    const summary = await runCron(
      {
        sql: getSql(), discord: discordClient({ token: requireEnv("DISCORD_BOT_TOKEN") }), allowlist: guildAllowlist(),
        now: new Date(), appId: process.env.DISCORD_APP_ID, paused: isPaused(),
      },
      { dryRun: url.searchParams.get("dry_run") === "1", monthOverride: month },
    );
    console.log(JSON.stringify(summary));
    return Response.json(summary);
  } catch (err) {
    // What kind of error and where, never its message (it can quote data), and nothing in the reply.
    console.error(`cron failed: ${describeError(err)}`);
    return new Response("cron failed", { status: 500 });
  }
}
