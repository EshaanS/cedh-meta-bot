// Environment configuration for the Discord app. Secrets come from env only and are never logged.

/**
 * Guild gate. Fails closed: with no ALLOWED_GUILD_IDS and no ALLOW_ALL_GUILDS=true, no guild is allowed.
 * Returns "all" only when ALLOW_ALL_GUILDS is exactly "true".
 */
export function guildAllowlist(env: Record<string, string | undefined> = process.env): Set<string> | "all" {
  if (env.ALLOW_ALL_GUILDS === "true") return "all";
  return new Set((env.ALLOWED_GUILD_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}

export function isGuildAllowed(allowlist: Set<string> | "all", guildId: string | undefined): boolean {
  return !!guildId && (allowlist === "all" || allowlist.has(guildId));
}

/**
 * The off switch. With BOT_PAUSED exactly "true", every command answers that Field Report is paused and the
 * cron does nothing at all: no posts and no clean-up. The scheduled data refresh is separate and keeps running.
 */
export function isPaused(env: Record<string, string | undefined> = process.env): boolean {
  return env.BOT_PAUSED === "true";
}

/**
 * Limits against abuse and runaway cost. Cooldowns are kept in the database (guild_cooldowns), because
 * serverless instances share nothing else; the caches are per instance.
 */
export const LIMITS = {
  /** /preview: one per server in this many seconds. 0 turns the cooldown off. */
  previewCooldownSeconds: 30,
  /** /region create, add, remove and delete together: this many per server per window. 0 turns the limit off. */
  regionChangesPerWindow: 30,
  regionChangeWindowSeconds: 600,
  /**
   * Ceilings on the whole installation. A server past the ceiling is told "at capacity"; servers that already
   * have settings are unaffected. An unverified Discord bot is limited to 100 servers. Since the posting loop
   * (post.yml) one cron call posts to roughly 20 to 30 servers when each has its own region, and the loop makes
   * as many calls as needed, so 100 servers with 100 regions take 4 or 5 calls. Not raised yet; see
   * CLAUDE.md, "Posting capacity", for what would justify raising them.
   */
  maxServers: 100,
  maxCustomRegions: 200,
  /** /preview keeps a region's post data per instance for this long. 0 turns the cache off. The cron never uses it. */
  postCacheSeconds: 300,
  postCacheEntries: 50,
  /** How long one instance trusts its copy of the blocklist. */
  blocklistCacheSeconds: 60,
  /**
   * Clean-up safety valve: nothing is deleted when Discord reports no servers at all, or when more than this
   * share of the known servers (and at least pruneShareMinServers of them) would go in one run. A wrong token
   * or an outage looks exactly like that.
   */
  pruneMaxShare: 0.5,
  pruneShareMinServers: 5,
  /** Longest value of a picked or typed option, and of the typed list. Discord enforces the same (commands.ts). */
  optionMax: 100,
  listMax: 1500,
  /**
   * The cron composes this many regions at once, on a pool of this many connections, and sends this many posts
   * at once. Measured December 2026 on Supabase: 8 regions took 33 s one at a time (on one connection, starting
   * them together changes nothing), 10 s four at a time and 10 s eight at a time; the database is the limit.
   */
  cronConcurrency: 4,
  /** No region starts composing after this many milliseconds of a cron call. */
  cronBudgetMs: 45_000,
  /** No server is claimed after this many milliseconds; the route's maxDuration (60 s) kills the call after that. */
  cronHardStopMs: 52_000,
  /** One operator alert may take this long (the webhook call, and one wait after a 429). */
  alertTimeoutMs: 5_000,
  /** The heartbeat alert: the last successful refresh is older than this. */
  heartbeatHours: 48,
  /** Rows of ops_alerts older than this are deleted by the cron. */
  alertRetentionDays: 90,
} as const;
export type Limits = { -readonly [K in keyof typeof LIMITS]: number };

export function requireEnv(name: string, env: Record<string, string | undefined> = process.env): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/** "YYYY-MM" of the month before `now` (UTC). */
export function previousMonth(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const monthName = (yyyyMm: string) => MONTHS[Number(yyyyMm.slice(5, 7)) - 1]!;

// ---------- the schedule ----------
// A month's report is posted from the POST_DAY_UTC-th of the following month at POST_HOUR_UTC:00 UTC (the 7th
// at 08:00 UTC, which is midnight PST and 1 AM PDT). These two numbers are the whole schedule: the cron's gate,
// the data guard, the texts and the checks on vercel.json and the refresh workflow all derive from them.
export const POST_DAY_UTC = 7;
export const POST_HOUR_UTC = 8;
/** The cron posts only from a fully successful refresh that finished at most this long ago. */
export const REFRESH_MAX_AGE_HOURS = 72;

/** The UTC instant `day` days and `hour` hours into the month after `month` ("YYYY-MM"). */
const inFollowingMonth = (month: string, day: number, hour: number) =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), day, hour));

/** When the report for `month` ("YYYY-MM") may be posted: the post day of the following month, at the post hour. */
export const postTimeFor = (month: string): Date => inFollowingMonth(month, POST_DAY_UTC, POST_HOUR_UTC);

/** Start of that post day (00:00 UTC). A refresh that finished from here on includes the month's settling week. */
export const settledFrom = (month: string): Date => inFollowingMonth(month, POST_DAY_UTC, 0);

/** Whether the previous month's report may be posted at `now`. */
export const isPostTime = (now: Date): boolean => now.getTime() >= postTimeFor(previousMonth(now)).getTime();

const clock = (hour: number) => {
  const h = ((hour % 24) + 24) % 24;
  return h === 0 ? "midnight" : h === 12 ? "noon" : `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`;
};
/** "08:00 UTC". */
export const postHourText = (): string => `${String(POST_HOUR_UTC).padStart(2, "0")}:00 UTC`;
/** "08:00 UTC (midnight PST, 1 AM PDT)". Pacific time is UTC-8 in winter and UTC-7 in summer. */
export const postTimeText = (): string => `${postHourText()} (${clock(POST_HOUR_UTC - 8)} PST, ${clock(POST_HOUR_UTC - 7)} PDT)`;

/** "7th". */
export const postDayOrdinal = (): string => {
  const n = POST_DAY_UTC;
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
};

/** "7 November at 08:00 UTC (midnight PST, 1 AM PDT)": when the report for `month` ("YYYY-MM") is posted. */
export const postDateText = (month: string): string => {
  const at = postTimeFor(month);
  return `${POST_DAY_UTC} ${MONTHS[at.getUTCMonth()]} at ${postTimeText()}`;
};
