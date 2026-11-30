// Daily cron. In this order:
//   1. Paused (BOT_PAUSED): nothing at all happens. No posts and no clean-up.
//   2. Clean-up: delete what belongs to servers the bot is no longer in. It runs on every call, before the day
//      gate and the data guard, so a server that removed the bot is cleaned up within about a day.
//   3. From the post day and hour (the 7th at 08:00 UTC, config.ts), and only on data from a fully successful
//      refresh that covered the month, finished after the month had its week to settle, and is recent
//      (refresh_runs): post the previous month's report to every allowed, unblocked server with a channel that
//      hasn't had it yet.
// At most one post per server and month: each server is claimed atomically before posting, and the claim is
// reverted only when Discord rejects the post. A crash between claim and post skips that server's month rather
// than risking a double post.
import type { Sql } from "../../scripts/lib/db";
import { describeError, errorKind } from "../../scripts/lib/errors";
import { composePost, loadPostData, POST_CONFIG, type Embed } from "../../scripts/lib/post";
import { loadColorEmoji } from "./color-emoji";
import { isGuildAllowed, isPostTime, previousMonth, REFRESH_MAX_AGE_HOURS, settledFrom, type Limits } from "./config";
import { deleteGuildData } from "./custom-regions";
import { DISCORD_ERRORS, DiscordError, type DiscordClient } from "./discord";
import { limitsWith } from "./guard";

export type CronOptions = { dryRun?: boolean; monthOverride?: string; timeBudgetMs?: number };
/**
 * `appId` is the Discord application id: with it, posts use the application's color pie emoji. `paused` is
 * the off switch (BOT_PAUSED). `limits` overrides LIMITS (config.ts); tests use it.
 */
export type CronDeps = {
  sql: Sql; discord: DiscordClient; allowlist: Set<string> | "all"; now: Date; appId?: string; paused?: boolean; limits?: Partial<Limits>;
};
export type CronSummary = {
  status: "paused" | "before_post_day" | "data_not_ready" | "ok";
  target: string;
  dryRun: boolean;
  /** Servers the bot has left whose data was deleted (on a dry run: would be). */
  pruned: string[];
  /** The clean-up could not run (Discord's server list could not be read, or a query failed). Nothing was deleted. */
  pruneError?: string;
  /** The clean-up found servers to delete and held back: the list looked like an outage, not like departures. */
  pruneSkipped?: "no_servers_listed" | "too_many_at_once";
  /** How many servers the held-back clean-up would have deleted. */
  pruneHeld?: number;
  posted: string[];
  wouldPost: string[];
  alreadyClaimed: string[];
  /** `error` is the kind of error (its name and codes), never its message. */
  failed: { guildId: string; error: string }[];
  deferred: string[];
};

/** For the summary: what kind of error. The log gets the same plus where it happened; neither gets the message. */
const report = (what: string, err: unknown): string => {
  console.error(`cron: ${what} failed: ${describeError(err)}`);
  return errorKind(err);
};

/**
 * Deletes the data of servers the bot is no longer in (no HTTP event exists for bot removal): the settings,
 * the server's custom regions and its cooldown records. A server can own regions without ever having set a
 * channel or region. Nothing is deleted when the list of servers can't be read, when Discord lists no servers
 * at all, or when more than a set share of the known servers would go at once: a wrong token or an outage
 * looks exactly like that, and the next run tries again.
 */
async function prune(deps: CronDeps, dryRun: boolean, summary: CronSummary): Promise<void> {
  const { sql, discord } = deps;
  const limits = limitsWith(deps.limits);
  try {
    const ids = await discord.listGuildIds();
    const known = await sql<{ guild_id: string; gone: boolean }[]>`
      select guild_id, not (guild_id = any(${sql.array(ids, 1009)}::text[])) as gone from (
        select guild_id from guild_configs
        union
        select owner_guild_id from regions where owner_guild_id is not null
        union
        select guild_id from guild_cooldowns
      ) g
      order by guild_id`;
    const gone = known.filter((g) => g.gone).map((g) => g.guild_id);
    if (gone.length === 0) return;
    if (ids.length === 0) {
      summary.pruneSkipped = "no_servers_listed";
      summary.pruneHeld = gone.length;
      return;
    }
    if (gone.length >= limits.pruneShareMinServers && gone.length > known.length * limits.pruneMaxShare) {
      summary.pruneSkipped = "too_many_at_once";
      summary.pruneHeld = gone.length;
      return;
    }
    if (!dryRun) await deleteGuildData(sql, gone);
    summary.pruned = gone;
  } catch (err) {
    summary.pruneError = report("clean-up", err);
  }
}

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

  // The off switch comes first: a paused bot touches nothing, not even the database.
  if (deps.paused) return { ...summary, status: "paused" };

  // Clean-up runs on every call, whatever the day and whatever the state of the data.
  await prune(deps, !!opts.dryRun, summary);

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

  // A blocked server gets no post, whether the gate is open or not. Read fresh on every run, never cached.
  const candidates = (
    await sql<{ guild_id: string; region_id: string }[]>`
      select guild_id, region_id from guild_configs
      where channel_id is not null and (last_posted_month is null or last_posted_month < ${targetDate}::date)
        and not exists (select 1 from guild_blocklist b where b.guild_id = guild_configs.guild_id)
      order by guild_id`
  ).filter((c) => isGuildAllowed(allowlist, c.guild_id) && !summary.pruned.includes(c.guild_id));

  // The application's pie emoji, read once per run (none when there is nothing to post, or on any failure).
  const colorEmoji = candidates.length ? await loadColorEmoji(discord, deps.appId) : {};

  // One message per server: every embed of the post goes out together. Always from fresh data: the cron never
  // uses the preview cache.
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
        summary.failed.push({ guildId: c.guild_id, error: report("composing a post", err) });
      }
    }
    return summary;
  }

  for (const [index, c] of candidates.entries()) {
    if (Date.now() - started > budget) {
      summary.deferred = candidates.slice(index).map((x) => x.guild_id);
      break;
    }
    // The claim checks the blocklist again, so a server blocked while this run was under way is not posted to.
    const claim = await sql<{ previous: string | null; channel_id: string; region_id: string }[]>`
      with prev as (
        select guild_id, last_posted_month from guild_configs where guild_id = ${c.guild_id} for update
      )
      update guild_configs g set last_posted_month = ${targetDate}::date, updated_at = now()
      from prev
      where g.guild_id = prev.guild_id
        and g.channel_id is not null
        and (prev.last_posted_month is null or prev.last_posted_month < ${targetDate}::date)
        and not exists (select 1 from guild_blocklist b where b.guild_id = g.guild_id)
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
        // Discord says the server is gone: its data goes at once, without waiting for the next clean-up.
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
      summary.failed.push({ guildId: c.guild_id, error: report("posting", err) });
    }
  }
  return summary;
}
