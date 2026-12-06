// Operator alerts: short messages to a private Discord channel through an incoming webhook (OPS_WEBHOOK_URL).
//
// - Best effort. A send has a short timeout and honors one 429; a failing alert is logged by kind and never
//   fails a post, the cron or a workflow. Nothing is sent without the URL, on a dry run or while paused.
// - At most once a day. Each alert has a key; a row in ops_alerts (key, day) is inserted before the send, so
//   two runs at once send it once, and deleted again when the send fails, so the next run retries.
// - Only ids, counts, months, step names, error codes and times. Every text is built here from those, never
//   from a name: no player, event, server or region name and nothing a user typed reaches an alert. The webhook
//   URL is a secret: it is never logged (redact() covers it) and never part of an error.
import type { Sql } from "../../scripts/lib/db";
import { errorKind } from "../../scripts/lib/errors";
import { monthName } from "./config";

export type AlertDeps = {
  /** The webhook URL. Without it nothing is sent. */
  url?: string;
  fetchImpl?: typeof fetch;
  /** How long one alert may take in all, including one wait after a 429. */
  timeoutMs: number;
};
export type Alert = { key: string; day: string; text: string };
export type AlertResult = "sent" | "duplicate" | "failed" | "off";

/** Discord's limit for a message's content is 2,000 characters. */
const CONTENT_MAX = 1_900;

export class OpsWebhookError extends Error {
  constructor(readonly status: number) {
    super(`webhook answered HTTP ${status}`);
    this.name = "OpsWebhookError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** POSTs one message to the webhook. Throws OpsWebhookError (status only) or the fetch error; never the URL. */
export async function postToWebhook(url: string, content: string, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const body = JSON.stringify({ content: content.slice(0, CONTENT_MAX), allowed_mentions: { parse: [] } });
  const target = `${url}${url.includes("?") ? "&" : "?"}wait=true`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) throw new OpsWebhookError(408);
    const res = await fetchImpl(target, {
      method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(left),
    });
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    if (res.status === 429 && attempt === 0) {
      const info = (await res.json().catch(() => ({}))) as { retry_after?: number };
      const header = Number(res.headers.get("retry-after"));
      const waitMs = Math.ceil(1000 * (info.retry_after ?? (Number.isFinite(header) ? header : 1)));
      // Honored once, and only if the wait fits in the time this alert has.
      if (waitMs < deadline - Date.now() - 200) {
        await sleep(waitMs);
        continue;
      }
    }
    await res.body?.cancel().catch(() => {});
    throw new OpsWebhookError(res.status);
  }
  throw new OpsWebhookError(429);
}

/**
 * Sends `alert` unless it was already sent on its day. Never throws: a database or webhook failure is logged by
 * kind and returns "failed". The dedupe row is removed after a failed send, so the next run tries again.
 */
export async function sendAlert(sql: Sql, deps: AlertDeps, alert: Alert): Promise<AlertResult> {
  if (!deps.url) return "off";
  try {
    const claimed = await sql`
      insert into ops_alerts (alert_key, day) values (${alert.key}, ${alert.day}::date)
      on conflict do nothing returning alert_key`;
    if (claimed.length === 0) return "duplicate";
  } catch (err) {
    console.error(`alert ${safeKey(alert.key)}: recording it failed: ${errorKind(err)}`);
    return "failed";
  }
  try {
    await postToWebhook(deps.url, alert.text, deps.timeoutMs, deps.fetchImpl);
    return "sent";
  } catch (err) {
    console.error(`alert ${safeKey(alert.key)}: sending it failed: ${errorKind(err)}`);
    await sql`delete from ops_alerts where alert_key = ${alert.key} and day = ${alert.day}::date`.catch(() => {});
    return "failed";
  }
}

/** Deletes alert records older than `days`. Never throws. */
export async function pruneAlerts(sql: Sql, now: Date, days: number): Promise<void> {
  const oldest = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  await sql`delete from ops_alerts where day < ${oldest}::date`.catch((err: unknown) => {
    console.error(`alert records: clean-up failed: ${errorKind(err)}`);
  });
}

// ---------- the texts ----------
// Every value below is a number, a month, a date, a Discord or Postgres code, a fixed word, a step name from
// the refresh runner (checked against a pattern) or a server id (digits only).

const PREFIX = "Field Report: ";
const safeKey = (key: string) => key.replace(/[^a-z0-9_:-]/g, "?").slice(0, 100);
/** A step name of the refresh runner or a workflow ("pair-commanders", "refresh"); anything else is "?". */
export const stepName = (name: string | null | undefined) => (name && /^[a-z][a-z0-9_-]{0,39}$/.test(name) ? name : "?");
/** "2026-12-05 05:51 UTC". */
export const timeText = (d: Date) => `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
/** "October 2026". */
export const monthText = (month: string) => `${monthName(month)} ${month.slice(0, 4)}`;
/** The UTC day of `d` ("2026-12-05"), the day an alert is counted on. */
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const hoursSince = (then: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - then.getTime()) / 3_600_000));
/** Server ids are digits; anything else is left out. At most `max`, then "+N more". */
export function idList(ids: string[], max = 10): string {
  const clean = ids.filter((id) => /^\d{1,22}$/.test(id));
  return clean.length > max ? `${clean.slice(0, max).join(", ")} +${clean.length - max} more` : clean.join(", ");
}
/** The kind of an error for an alert: its name and code only ("PostgresError 57014", "DiscordError 50013"). */
export function shortKind(err: unknown): string {
  if (!(err instanceof Error)) return "Error";
  const name = (err.name || "Error").replace(/[^\w]/g, "").slice(0, 40) || "Error";
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? `${name} ${String(code).replace(/[^\w]/g, "").slice(0, 20)}` : name;
}

export type RefreshState = {
  /** When the last fully successful refresh finished, or null if there never was one. */
  lastSuccess: Date | null;
  /** The latest refresh run that has an outcome: when it started, and the step it failed at (null if it succeeded). */
  latest: { startedAt: Date; success: boolean; failedStep: string | null } | null;
};

const refreshDetail = (s: RefreshState, now: Date) => {
  const parts = [s.lastSuccess ? `last successful refresh ${timeText(s.lastSuccess)} (${hoursSince(s.lastSuccess, now)} h ago)` : "no successful refresh recorded"];
  if (s.latest && !s.latest.success) parts.push(`latest run ${timeText(s.latest.startedAt)} failed at step "${stepName(s.latest.failedStep)}"`);
  return parts.join("; ");
};

export const texts = {
  dataStale: (month: string, waiting: number, s: RefreshState, now: Date) =>
    `${PREFIX}the ${monthText(month)} report is waiting for data: ${waiting} ${waiting === 1 ? "server is" : "servers are"} waiting. ${capital(refreshDetail(s, now))}.`,
  heartbeat: (s: RefreshState, now: Date, hours: number) => {
    const age = s.lastSuccess ? `${hoursSince(s.lastSuccess, now)} h` : `at least ${hours} h`;
    const attempt = s.latest ? `latest run ${timeText(s.latest.startedAt)}${s.latest.success ? "" : `, failed at step "${stepName(s.latest.failedStep)}"`}` : "no run recorded";
    const noRecent = !s.latest || now.getTime() - s.latest.startedAt.getTime() > hours * 3_600_000;
    return `${PREFIX}no successful data refresh for ${age} (${s.lastSuccess ? `last ${timeText(s.lastSuccess)}; ` : ""}${attempt}).` +
      (noRecent ? " No run has started in that time: the Refresh workflow may be disabled (GitHub disables scheduled workflows after 60 days without repository activity)." : " Check the Refresh workflow's runs in GitHub Actions.");
  },
  postFailed: (month: string, code: string, discordCode: number | null, guildIds: string[]) =>
    `${PREFIX}${guildIds.length} ${monthText(month)} ${guildIds.length === 1 ? "post" : "posts"} failed: ${code}${discordCode ? ` (Discord ${discordCode})` : ""}. Servers: ${idList(guildIds)}.`,
  composeFailed: (month: string, regions: number, servers: number, kinds: string[]) =>
    `${PREFIX}composing the ${monthText(month)} report failed for ${regions} ${regions === 1 ? "region" : "regions"} (${servers} ${servers === 1 ? "server" : "servers"} waiting; ${[...new Set(kinds)].join(", ")}). Those servers were not claimed and will be tried again.`,
  deferred: (month: string, waiting: number) =>
    `${PREFIX}${waiting} ${waiting === 1 ? "server still hasn't" : "servers still haven't"} had the ${monthText(month)} report, a day or more after the post time. The posting loop (Post workflow) may not be running.`,
  pruneListFailed: (kind: string) =>
    `${PREFIX}clean-up of departed servers skipped: Discord's server list could not be read (${kind}). Nothing was deleted.`,
  pruneNoServers: (known: number) =>
    `${PREFIX}clean-up of departed servers held back: Discord listed no servers (${known} known servers kept). Check the bot token.`,
  pruneTooMany: (held: number, known: number) =>
    `${PREFIX}clean-up of departed servers held back: ${held} of ${known} known servers are missing from Discord's list at once. Nothing was deleted.`,
  summary: (month: string, posted: number, failedByCode: Record<string, number>, waiting: number) => {
    const failed = Object.values(failedByCode).reduce((a, b) => a + b, 0);
    const detail = failed ? ` (${Object.entries(failedByCode).sort().map(([code, n]) => `${code} ${n}`).join(", ")})` : "";
    return `${PREFIX}${monthText(month)} report finished: ${posted} ${posted === 1 ? "server" : "servers"} posted, ${failed} failed${detail}, ${waiting} waiting.`;
  },
};

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
