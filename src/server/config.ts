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
