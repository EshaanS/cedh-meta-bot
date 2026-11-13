// Daily cron: from the post day and hour (the 7th at 08:00 UTC, config.ts), post the previous month's report to
// every allowed guild with a channel that hasn't had it yet, and only on data from a fully successful refresh
// that covered the month, finished after the month had its week to settle, and is recent (refresh_runs). At most once per guild and month: each guild is claimed atomically before posting,
// and the claim is reverted only when Discord rejects the post. A crash between claim and post skips that
// guild's month rather than risking a double post.
import type { Sql } from "../../scripts/lib/db";
import { redact } from "../../scripts/lib/errors";
import { composePost, loadPostData, POST_CONFIG, type Embed } from "../../scripts/lib/post";
import { loadColorEmoji } from "./color-emoji";
import { isGuildAllowed, isPostTime, previousMonth, REFRESH_MAX_AGE_HOURS, settledFrom } from "./config";
import { deleteGuildData } from "./custom-regions";
import { DISCORD_ERRORS, DiscordError, type DiscordClient } from "./discord";

export type CronOptions = { dryRun?: boolean; monthOverride?: string; timeBudgetMs?: number };
/** `appId` is the Discord application id: with it, posts use the application's color pie emoji. */
export type CronDeps = { sql: Sql; discord: DiscordClient; allowlist: Set<string> | "all"; now: Date; appId?: string };
export type CronSummary = {
  status: "before_post_day" | "data_not_ready" | "ok";
  target: string;
  dryRun: boolean;
  pruned: string[];
  pruneError?: string;
  posted: string[];
  wouldPost: string[];
  alreadyClaimed: string[];
  failed: { guildId: string; error: string }[];
  deferred: string[];
};

const errorText = (err: unknown) => redact(err instanceof Error ? err.message : String(err));

export async function runCron(deps: CronDeps, opts: CronOptions = {}): Promise<CronSummary> {
  const { sql, discord, allowlist, now } = deps;
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 45_000;
  if (opts.monthOverride && !/^\d{4}-\d{2}$/.test(opts.monthOverride)) throw new Error("month must be YYYY-MM");
  const target = opts.monthOverride ?? previousMonth(now);
  const targetDate = `${target}-01`;
  const summary: CronSummary = {
    status: "ok", target, dryRun: !!opts.dryRun, pruned: [], posted: [], wouldPost: [], alreadyClaimed: [], failed: [], deferred: [],
  };

  // A month override skips the day and hour check (for posting a past month by hand), never the data guard.
  if (!opts.monthOverride && !isPostTime(now)) return { ...summary, status: "before_post_day" };

  // Data guard: a fully successful refresh must have covered the month, finished on or after the post day of
  // the following month (so the data includes the settling week), and finished recently (so a pipeline that
  // has stopped working can't post from old data). Otherwise nothing is posted and the next run tries again.
  const oldest = new Date(now.getTime() - REFRESH_MAX_AGE_HOURS * 3_600_000);
  const [fresh] = await sql<{ ok: number }[]>`
    select 1 as ok from refresh_runs
    where success
      and first_month <= ${targetDate}::date and last_month >= ${targetDate}::date
      and finished_at >= ${settledFrom(target)}
      and finished_at >= ${oldest}
      and finished_at <= ${now}
    limit 1`;
  if (!fresh) return { ...summary, status: "data_not_ready" };

  // Prune what belongs to guilds the bot is no longer in (no HTTP event exists for bot removal): the config
  // and the guild's custom regions. A guild can own regions without ever having set a channel or region.
  try {
    const ids = await discord.listGuildIds();
    const gone = await sql<{ guild_id: string }[]>`
      select guild_id from (
        select guild_id from guild_configs
        union
        select owner_guild_id from regions where owner_guild_id is not null
      ) g
      where not (guild_id = any(${sql.array(ids, 1009)}::text[]))
      order by guild_id`;
    summary.pruned = gone.map((g) => g.guild_id);
    if (!opts.dryRun) await deleteGuildData(sql, summary.pruned);
  } catch (err) {
    summary.pruneError = errorText(err);
  }

  const candidates = (
    await sql<{ guild_id: string; region_id: string }[]>`
      select guild_id, region_id from guild_configs
      where channel_id is not null and (last_posted_month is null or last_posted_month < ${targetDate}::date)
      order by guild_id`
  ).filter((c) => isGuildAllowed(allowlist, c.guild_id) && !summary.pruned.includes(c.guild_id));

  // The application's pie emoji, read once per run (none when there is nothing to post, or on any failure).
  const colorEmoji = candidates.length ? await loadColorEmoji(discord, deps.appId) : {};

  // One message per server: every embed of the post goes out together.
  const composed = new Map<string, Promise<Embed[]>>();
  const embedsFor = (regionId: string) => {
    let p = composed.get(regionId);
    if (!p) {
      p = loadPostData(sql, regionId, target).then((data) => composePost(data, POST_CONFIG, { colorEmoji }).embeds);
      composed.set(regionId, p);
    }
    return p;
  };

  if (opts.dryRun) {
    for (const c of candidates) {
      try {
        await embedsFor(c.region_id);
        summary.wouldPost.push(c.guild_id);
      } catch (err) {
        summary.failed.push({ guildId: c.guild_id, error: errorText(err) });
      }
    }
    return summary;
  }

  for (const [index, c] of candidates.entries()) {
    if (Date.now() - started > budget) {
      summary.deferred = candidates.slice(index).map((x) => x.guild_id);
      break;
    }
    const claim = await sql<{ previous: string | null; channel_id: string; region_id: string }[]>`
      with prev as (
        select guild_id, last_posted_month from guild_configs where guild_id = ${c.guild_id} for update
      )
      update guild_configs g set last_posted_month = ${targetDate}::date, updated_at = now()
      from prev
      where g.guild_id = prev.guild_id
        and g.channel_id is not null
        and (prev.last_posted_month is null or prev.last_posted_month < ${targetDate}::date)
      returning prev.last_posted_month::text as previous, g.channel_id, g.region_id`;
    if (claim.length === 0) {
      summary.alreadyClaimed.push(c.guild_id);
      continue;
    }
    const { previous, channel_id: channelId, region_id: regionId } = claim[0]!;
    try {
      await discord.createMessage(channelId, { embeds: await embedsFor(regionId) });
      summary.posted.push(c.guild_id);
    } catch (err) {
      const code = err instanceof DiscordError ? err.code : undefined;
      if (code === DISCORD_ERRORS.unknownGuild) {
        await deleteGuildData(sql, [c.guild_id]);
      } else if (code === DISCORD_ERRORS.unknownChannel) {
        await sql`
          update guild_configs set channel_id = null, last_posted_month = ${previous}::date, updated_at = now()
          where guild_id = ${c.guild_id} and last_posted_month = ${targetDate}::date`;
      } else {
        await sql`
          update guild_configs set last_posted_month = ${previous}::date, updated_at = now()
          where guild_id = ${c.guild_id} and last_posted_month = ${targetDate}::date`;
      }
      summary.failed.push({ guildId: c.guild_id, error: errorText(err) });
    }
  }
  return summary;
}
