// The posting loop of the Post workflow: calls the site's cron until no server is deferred any more.
//
// One cron call posts what fits in its time budget and defers the rest. The loop calls again a few seconds later,
// until nothing is deferred, the cron has nothing to post (before the post day, no fresh data, paused), two rounds
// in a row make no progress, or the round limit is reached. Extra calls are safe: the cron claims each server
// atomically, so a server is never posted twice, even with two loops (or Vercel's own run) at once.
//
// Only the HTTP code, the status word and counts are read from a reply, and only they are printed: the reply
// lists server ids, and the logs of a public repository are public.

export const LOOP = {
  /** Calls at most. Each takes up to about a minute (the route's maxDuration). */
  maxRounds: 20,
  /** Pause between calls. */
  pauseSeconds: 5,
  /** Stop after this many rounds in a row without progress. */
  stallRounds: 2,
} as const;

/** What the loop reads from one cron reply. */
export type CronReply = { http: number; status: string; posted: number; failed: number; deferred: number; alreadyClaimed: number };
export type LoopOutcome = "done" | "nothing_to_post" | "no_progress" | "round_limit" | "http_error";
export type LoopResult = { outcome: LoopOutcome; rounds: number; deferred: number; posted: number; ok: boolean };
export type LoopDeps = { call: () => Promise<CronReply>; sleep: (ms: number) => Promise<void>; log: (line: string) => void };

const KNOWN_STATUSES = ["ok", "paused", "before_post_day", "data_not_ready"];
const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);

/** The counts of a cron reply's JSON. Anything unexpected reads as zero or "unknown"; ids are dropped. */
export function readReply(http: number, body: unknown): CronReply {
  const s = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const status = typeof s.status === "string" && KNOWN_STATUSES.includes(s.status) ? s.status : "unknown";
  return { http, status, posted: count(s.posted), failed: count(s.failed), deferred: count(s.deferred), alreadyClaimed: count(s.alreadyClaimed) };
}

export async function runPostLoop(deps: LoopDeps, opts: { maxRounds?: number; pauseSeconds?: number; stallRounds?: number } = {}): Promise<LoopResult> {
  const maxRounds = opts.maxRounds ?? LOOP.maxRounds;
  const stallRounds = opts.stallRounds ?? LOOP.stallRounds;
  const pauseMs = (opts.pauseSeconds ?? LOOP.pauseSeconds) * 1000;
  let previous = Number.POSITIVE_INFINITY;
  let stalled = 0;
  let posted = 0;
  let last: CronReply | null = null;
  for (let round = 1; round <= maxRounds; round++) {
    const r = await deps.call();
    last = r;
    posted += r.posted;
    deps.log(`round ${round}: HTTP ${r.http}, status ${r.status}, posted ${r.posted}, failed ${r.failed}, deferred ${r.deferred}, already claimed ${r.alreadyClaimed}`);
    const end = (outcome: LoopOutcome, ok: boolean): LoopResult => ({ outcome, rounds: round, deferred: r.deferred, posted, ok });
    if (r.http !== 200) return end("http_error", false);
    if (r.status !== "ok") return end("nothing_to_post", true);
    if (r.deferred === 0) return end("done", true);
    // Progress: something was posted (here or by another run), or fewer servers are left than before. A failed
    // post is not deferred (the server is tried again tomorrow), so failures alone never keep the loop going.
    const progress = r.posted > 0 || r.alreadyClaimed > 0 || r.deferred < previous;
    stalled = progress ? 0 : stalled + 1;
    previous = r.deferred;
    if (stalled >= stallRounds) return end("no_progress", false);
    if (round < maxRounds) await deps.sleep(pauseMs);
  }
  return { outcome: "round_limit", rounds: maxRounds, deferred: last?.deferred ?? 0, posted, ok: false };
}

/** One call to the site's cron. The secret goes in a header; the reply is parsed and only counts are kept. */
export async function callCron(siteUrl: string, secret: string, fetchImpl: typeof fetch = fetch, timeoutMs = 90_000): Promise<CronReply> {
  try {
    const res = await fetchImpl(`${siteUrl.replace(/\/+$/, "")}/api/cron`, {
      headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    const body = res.ok ? await res.json().catch(() => null) : (await res.body?.cancel().catch(() => {}), null);
    return readReply(res.status, body);
  } catch {
    // No answer at all (timeout, DNS, refused): reported as HTTP 0, like curl's 000.
    return readReply(0, null);
  }
}
