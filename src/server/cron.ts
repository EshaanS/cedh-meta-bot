// Daily cron, also called in a loop by the Post workflow until nothing is left. In this order:
//   1. Paused (BOT_PAUSED): nothing at all happens. No posts, no clean-up and no alerts.
//   2. Clean-up: delete what belongs to servers the bot is no longer in. It runs on every call, before the day
//      gate and the data guard, so a server that removed the bot is cleaned up within about a day.
//   3. From the post day and hour (the 7th at 08:00 UTC, config.ts), and only on data from a fully successful
//      refresh that covered the month, finished after the month had its week to settle, and is recent
//      (refresh_runs): post the previous month's report to every allowed, unblocked server with a channel that
//      hasn't had it yet. A server whose post failed today is tried again tomorrow, not in every call.
//   4. Operator alerts (ops-alerts.ts): the refresh is stale, the month is waiting for data, posts failed,
//      servers are still waiting a day after the post time, the clean-up held back, the month is finished.
// Several regions are composed at once (LIMITS.cronConcurrency), and several posts go out at once. A region is
// composed before any of its servers is claimed, so a compose that fails or runs out of time leaves its servers
// unclaimed for the next call. At most one post per server and month: each server is claimed atomically before
// posting, and the claim is reverted only when Discord rejects the post. A crash between claim and post skips
// that server's month rather than risking a double post.
import type { Sql } from "../../scripts/lib/db";
import { describeError, errorKind } from "../../scripts/lib/errors";
import { composePost, loadPostData, POST_CONFIG, type Embed, type PostData } from "../../scripts/lib/post";
import { loadColorEmoji } from "./color-emoji";
import { isGuildAllowed, isPostTime, postTimeFor, previousMonth, REFRESH_MAX_AGE_HOURS, settledFrom, type Limits } from "./config";
import { deleteGuildData } from "./custom-regions";
import { DISCORD_ERRORS, DiscordError, type DiscordClient } from "./discord";
import { limitsWith } from "./guard";
import { dayOf, pruneAlerts, sendAlert, shortKind, texts, type Alert, type RefreshState } from "./ops-alerts";
import { postErrorName } from "./post-errors";

export type CronOptions = { dryRun?: boolean; monthOverride?: string; timeBudgetMs?: number };
/**
 * `appId` is the Discord application id: with it, posts use the application's color pie emoji. `paused` is
 * the off switch (BOT_PAUSED). `limits` overrides LIMITS (config.ts); tests use it. `alerts` is where operator
 * alerts go (OPS_WEBHOOK_URL); without a URL none is sent. `loadPost` reads a region's post data (tests replace
 * it). `sql` should have LIMITS.cronConcurrency connections: with one, the regions are composed one at a time.
 */
export type CronDeps = {
  sql: Sql; discord: DiscordClient; allowlist: Set<string> | "all"; now: Date; appId?: string; paused?: boolean; limits?: Partial<Limits>;
  alerts?: { url?: string; fetchImpl?: typeof fetch };
  loadPost?: (sql: Sql, regionId: string, month: string) => Promise<PostData>;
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
  /** Posts Discord rejected (on a dry run: regions that could not be composed). `error` is the kind of error, never its message. */
  failed: { guildId: string; error: string }[];
  /** Servers left for the next call: not reached within the time budget, or their region could not be composed. */
  deferred: string[];
  /** Regions whose post could not be composed in this call; their servers are in `deferred`. */
  composeFailures: number;
  /** Servers waiting for the month, and the distinct regions among them. */
  counts: { candidates: number; regions: number };
  /** Milliseconds: the whole call, all composing added up and the slowest region, all Discord posts added up. */
  timing: { totalMs: number; composeMs: number; slowestComposeMs: number; postMs: number };
  /** Operator alerts sent by this call. */
  alertsSent: number;
};

/** For the summary: what kind of error. The log gets the same plus where it happened; neither gets the message. */
const report = (what: string, err: unknown): string => {
  console.error(`cron: ${what} failed: ${describeError(err)}`);
  return errorKind(err);
};

/** Runs at most `n` of the functions passed to it at once. A finished one hands its slot to the next waiting. */
function limiter(n: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * Deletes the data of servers the bot is no longer in (no HTTP event exists for bot removal): the settings,
 * the server's custom regions and its cooldown records. A server can own regions without ever having set a
 * channel or region. Nothing is deleted when the list of servers can't be read, when Discord lists no servers
 * at all, or when more than a set share of the known servers would go at once: a wrong token or an outage
 * looks exactly like that, and the next run tries again. Returns how many servers are known.
 */
async function prune(deps: CronDeps, dryRun: boolean, summary: CronSummary): Promise<number> {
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
    if (gone.length === 0) return known.length;
    if (ids.length === 0) {
      summary.pruneSkipped = "no_servers_listed";
      summary.pruneHeld = gone.length;
      return known.length;
    }
    if (gone.length >= limits.pruneShareMinServers && gone.length > known.length * limits.pruneMaxShare) {
      summary.pruneSkipped = "too_many_at_once";
      summary.pruneHeld = gone.length;
      return known.length;
    }
    if (!dryRun) await deleteGuildData(sql, gone);
    summary.pruned = gone;
    return known.length;
  } catch (err) {
    summary.pruneError = report("clean-up", err);
    return 0;
  }
}

/** The last successful refresh and the latest finished run, for the heartbeat and data-stale alerts. */
async function refreshState(sql: Sql): Promise<RefreshState> {
  const [row] = await sql<{ last_success: Date | null; started_at: Date | null; success: boolean | null; failed_step: string | null }[]>`
    select (select max(finished_at) from refresh_runs where success) as last_success, r.started_at, r.success, r.failed_step
    from (select 1) one
    left join lateral (
      select started_at, success, failed_step from refresh_runs where success is not null order by started_at desc limit 1
    ) r on true`;
  return {
    lastSuccess: row?.last_success ?? null,
    latest: row?.started_at ? { startedAt: row.started_at, success: row.success === true, failedStep: row.failed_step } : null,
  };
}

type Candidate = { guild_id: string; region_id: string };
type PostFailure = { guildId: string; code: string; discordCode: number | null };

export async function runCron(deps: CronDeps, opts: CronOptions = {}): Promise<CronSummary> {
  const started = Date.now();
  const summary: CronSummary = {
    status: "ok", target: "", dryRun: !!opts.dryRun, pruned: [], posted: [], wouldPost: [], alreadyClaimed: [], failed: [], deferred: [],
    composeFailures: 0, counts: { candidates: 0, regions: 0 }, timing: { totalMs: 0, composeMs: 0, slowestComposeMs: 0, postMs: 0 }, alertsSent: 0,
  };
  if (opts.monthOverride && !/^\d{4}-\d{2}$/.test(opts.monthOverride)) throw new Error("month must be YYYY-MM");
  summary.target = opts.monthOverride ?? previousMonth(deps.now);

  // The off switch comes first: a paused bot touches nothing, not even the database.
  if (deps.paused) return { ...summary, status: "paused" };

  const alerts: Alert[] = [];
  await work(deps, opts, summary, alerts, started);

  // Alerts go out at the end, never on a dry run. A failing alert is logged and changes nothing else.
  if (!opts.dryRun && deps.alerts?.url) {
    const limits = limitsWith(deps.limits);
    const alertDeps = { url: deps.alerts.url, fetchImpl: deps.alerts.fetchImpl, timeoutMs: limits.alertTimeoutMs };
    for (const alert of alerts) {
      if ((await sendAlert(deps.sql, alertDeps, alert)) === "sent") summary.alertsSent++;
    }
    await pruneAlerts(deps.sql, deps.now, limits.alertRetentionDays);
  }
  for (const list of [summary.posted, summary.wouldPost, summary.alreadyClaimed, summary.deferred]) list.sort();
  summary.failed.sort((a, b) => (a.guildId < b.guildId ? -1 : a.guildId > b.guildId ? 1 : 0));
  summary.timing.totalMs = Date.now() - started;
  return summary;
}

async function work(deps: CronDeps, opts: CronOptions, summary: CronSummary, alerts: Alert[], started: number): Promise<void> {
  const { sql, discord, allowlist, now } = deps;
  const limits = limitsWith(deps.limits);
  const budget = opts.timeBudgetMs ?? limits.cronBudgetMs;
  const hardStop = Math.max(budget, limits.cronHardStopMs - (limits.cronBudgetMs - budget));
  const target = summary.target;
  const targetDate = `${target}-01`;
  const today = dayOf(now);
  const dayStart = new Date(`${today}T00:00:00Z`);
  const alerting = !opts.dryRun && !!deps.alerts?.url;
  const elapsed = () => Date.now() - started;

  // Clean-up runs on every call, whatever the day and whatever the state of the data.
  const known = await prune(deps, !!opts.dryRun, summary);
  if (alerting) {
    if (summary.pruneError) alerts.push({ key: "prune:list_failed", day: today, text: texts.pruneListFailed(summary.pruneError.split(" ").slice(0, 3).join(" ")) });
    if (summary.pruneSkipped === "no_servers_listed") alerts.push({ key: "prune:no_servers_listed", day: today, text: texts.pruneNoServers(summary.pruneHeld ?? 0) });
    if (summary.pruneSkipped === "too_many_at_once") alerts.push({ key: "prune:too_many_at_once", day: today, text: texts.pruneTooMany(summary.pruneHeld ?? 0, known) });
  }

  // Heartbeat: the Vercel cron runs every day whatever happens to the refresh workflow, so it notices when the
  // data stops being refreshed (a disabled workflow, a failing step, an expired secret).
  const refresh = alerting ? await refreshState(sql) : null;
  if (refresh && (!refresh.lastSuccess || now.getTime() - refresh.lastSuccess.getTime() > limits.heartbeatHours * 3_600_000)) {
    alerts.push({ key: "refresh_stale", day: today, text: texts.heartbeat(refresh, now, limits.heartbeatHours) });
  }

  // A month override skips the day and hour check (for posting a past month by hand), never the data guard.
  if (!opts.monthOverride && !isPostTime(now)) {
    summary.status = "before_post_day";
    return;
  }

  // Who is waiting: allowed, unblocked servers with a channel that haven't had the month, minus those whose post
  // failed today (tried again tomorrow, or as soon as /channel set clears the error). A blocked server gets no
  // post, whether the gate is open or not; the blocklist is read fresh on every run, never cached.
  const candidates = (
    await sql<Candidate[]>`
      select guild_id, region_id from guild_configs
      where channel_id is not null and (last_posted_month is null or last_posted_month < ${targetDate}::date)
        and (last_post_error_at is null or last_post_error_at < ${dayStart})
        and not exists (select 1 from guild_blocklist b where b.guild_id = guild_configs.guild_id)
      order by guild_id`
  ).filter((c) => isGuildAllowed(allowlist, c.guild_id) && !summary.pruned.includes(c.guild_id));
  const regionIds = [...new Set(candidates.map((c) => c.region_id))];
  summary.counts = { candidates: candidates.length, regions: regionIds.length };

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
  if (!fresh) {
    summary.status = "data_not_ready";
    if (refresh && candidates.length > 0 && now.getTime() >= postTimeFor(target).getTime()) {
      alerts.push({ key: `data_stale:${target}`, day: today, text: texts.dataStale(target, candidates.length, refresh, now) });
    }
    return;
  }

  // The application's pie emoji, read once per run (none when there is nothing to post, or on any failure).
  const colorEmoji = candidates.length ? await loadColorEmoji(discord, deps.appId) : {};
  const load = deps.loadPost ?? loadPostData;
  const byRegion = new Map<string, Candidate[]>();
  for (const c of candidates) byRegion.set(c.region_id, [...(byRegion.get(c.region_id) ?? []), c]);

  /** Composes a region's post. Always from fresh data: the cron never uses the preview cache. */
  const compose = async (regionId: string): Promise<Embed[]> => {
    const t = Date.now();
    try {
      return composePost(await load(sql, regionId, target), POST_CONFIG, { colorEmoji }).embeds;
    } finally {
      const ms = Date.now() - t;
      summary.timing.composeMs += ms;
      summary.timing.slowestComposeMs = Math.max(summary.timing.slowestComposeMs, ms);
    }
  };

  const postFailures: PostFailure[] = [];
  const composeKinds: string[] = [];
  const posting = limiter(limits.cronConcurrency);

  /** Claims one server for the month, posts to it and records the outcome. */
  const postTo = async (c: Candidate, regionId: string, embeds: Embed[]): Promise<void> => {
    if (elapsed() > hardStop) {
      summary.deferred.push(c.guild_id);
      return;
    }
    // The claim checks the channel, the month and the blocklist again, so a server blocked or posted to while
    // this run was under way is not posted to; and the region, so a post is never for a region the server has
    // just left (that server waits for the next call).
    const claim = await sql<{ previous: string | null; channel_id: string }[]>`
      with prev as (
        select guild_id, last_posted_month from guild_configs where guild_id = ${c.guild_id} for update
      )
      update guild_configs g set last_posted_month = ${targetDate}::date, updated_at = now()
      from prev
      where g.guild_id = prev.guild_id
        and g.channel_id is not null
        and g.region_id = ${regionId}
        and (prev.last_posted_month is null or prev.last_posted_month < ${targetDate}::date)
        and not exists (select 1 from guild_blocklist b where b.guild_id = g.guild_id)
      returning prev.last_posted_month::text as previous, g.channel_id`;
    if (claim.length === 0) {
      const [moved] = await sql<{ one: number }[]>`
        select 1 as one from guild_configs
        where guild_id = ${c.guild_id} and region_id <> ${regionId} and channel_id is not null
          and (last_posted_month is null or last_posted_month < ${targetDate}::date)`;
      (moved ? summary.deferred : summary.alreadyClaimed).push(c.guild_id);
      return;
    }
    const { previous, channel_id: channelId } = claim[0]!;
    const t = Date.now();
    let error: unknown = null;
    try {
      await discord.createMessage(channelId, { embeds });
    } catch (err) {
      error = err;
    } finally {
      summary.timing.postMs += Date.now() - t;
    }

    if (error === null) {
      summary.posted.push(c.guild_id);
      // Bookkeeping only: a failure here must never revert the claim of a post that went out.
      await sql`
        update guild_configs set last_post_at = ${now}, last_post_error = null, last_post_error_at = null
        where guild_id = ${c.guild_id}`.catch((err: unknown) => { report("recording a post", err); });
      return;
    }

    const discordCode = error instanceof DiscordError ? (error.code ?? null) : null;
    const name = postErrorName(error);
    if (discordCode === DISCORD_ERRORS.unknownGuild) {
      // Discord says the server is gone: its data goes at once, without waiting for the next clean-up.
      await deleteGuildData(sql, [c.guild_id]);
    } else if (discordCode === DISCORD_ERRORS.unknownChannel) {
      await sql`
        update guild_configs set channel_id = null, last_posted_month = ${previous}::date, updated_at = now(),
          last_post_error = 'channel_gone', last_post_error_at = ${now}
        where guild_id = ${c.guild_id} and last_posted_month = ${targetDate}::date`;
    } else if (name) {
      await sql`
        update guild_configs set last_posted_month = ${previous}::date, updated_at = now(),
          last_post_error = ${name}, last_post_error_at = ${now}
        where guild_id = ${c.guild_id} and last_posted_month = ${targetDate}::date`;
    } else {
      // Not Discord's answer (a network failure): nothing is stored, and the next call tries again.
      await sql`
        update guild_configs set last_posted_month = ${previous}::date, updated_at = now()
        where guild_id = ${c.guild_id} and last_posted_month = ${targetDate}::date`;
    }
    summary.failed.push({ guildId: c.guild_id, error: report("posting", error) });
    postFailures.push({ guildId: c.guild_id, code: name ?? (discordCode === DISCORD_ERRORS.unknownGuild ? "server_gone" : "other_error"), discordCode });
  };

  // Workers take regions in candidate order. No region starts composing after the time budget, and no server
  // is claimed after the hard stop; whatever is left is deferred to the next call.
  let next = 0;
  const worker = async () => {
    while (next < regionIds.length) {
      const regionId = regionIds[next++]!;
      const servers = byRegion.get(regionId)!;
      if (elapsed() > budget) {
        summary.deferred.push(...servers.map((c) => c.guild_id));
        continue;
      }
      let embeds: Embed[];
      try {
        embeds = await compose(regionId);
      } catch (err) {
        const kind = report("composing a post", err);
        if (opts.dryRun) {
          summary.failed.push(...servers.map((c) => ({ guildId: c.guild_id, error: kind })));
        } else {
          // Nothing was claimed: the servers wait for the next call.
          summary.composeFailures++;
          composeKinds.push(shortKind(err));
          summary.deferred.push(...servers.map((c) => c.guild_id));
        }
        continue;
      }
      if (opts.dryRun) {
        summary.wouldPost.push(...servers.map((c) => c.guild_id));
        continue;
      }
      await Promise.all(servers.map((c) => posting(() => postTo(c, regionId, embeds))));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, limits.cronConcurrency) }, worker));

  if (!alerting) return;

  // Failed posts, one alert per kind of error and month (at most once a day each).
  const byCode = new Map<string, PostFailure[]>();
  for (const f of postFailures) byCode.set(f.code, [...(byCode.get(f.code) ?? []), f]);
  for (const [code, list] of [...byCode].sort(([a], [b]) => (a < b ? -1 : 1))) {
    alerts.push({
      key: `post_failed:${target}:${code}`, day: today,
      text: texts.postFailed(target, code, list[0]!.discordCode, list.map((f) => f.guildId).sort()),
    });
  }
  if (summary.composeFailures > 0) {
    const servers = summary.deferred.length;
    alerts.push({ key: `compose_failed:${target}`, day: today, text: texts.composeFailed(target, summary.composeFailures, servers, composeKinds) });
  }

  // Where the month stands now, across every call so far: posted, failed (and not tried again today) and waiting.
  const rows = await sql<{ guild_id: string; posted: boolean; error: string | null; has_channel: boolean; retry_today: boolean; blocked: boolean }[]>`
    select g.guild_id, coalesce(g.last_posted_month >= ${targetDate}::date, false) as posted, g.last_post_error as error,
           g.channel_id is not null as has_channel, coalesce(g.last_post_error_at >= ${dayStart}, false) as retry_today,
           exists (select 1 from guild_blocklist b where b.guild_id = g.guild_id) as blocked
    from guild_configs g`;
  const mine = rows.filter((r) => isGuildAllowed(allowlist, r.guild_id) && !r.blocked);
  const posted = mine.filter((r) => r.posted).length;
  const failedByCode: Record<string, number> = {};
  for (const r of mine) if (!r.posted && r.error) failedByCode[r.error] = (failedByCode[r.error] ?? 0) + 1;
  const waiting = mine.filter((r) => !r.posted && r.has_channel && !r.retry_today).length;

  if (waiting > 0 && now.getTime() >= postTimeFor(target).getTime() + 24 * 3_600_000) {
    alerts.push({ key: `deferred:${target}`, day: today, text: texts.deferred(target, waiting) });
  }
  // The monthly summary, once per month (its day is fixed to the month), after the last server is done, so
  // that silence after the post day means something is wrong.
  const failedCount = Object.values(failedByCode).reduce((a, b) => a + b, 0);
  if (waiting === 0 && posted + failedCount > 0) {
    alerts.push({ key: `summary:${target}`, day: targetDate, text: texts.summary(target, posted, failedByCode, 0) });
  }
}
