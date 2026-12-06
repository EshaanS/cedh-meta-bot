// Checks that stand between a Discord interaction and the commands: who may run them, which servers may not,
// how often, and how many servers and regions the installation takes. None of this trusts Discord's default
// command permissions, which a server's admins can change in their Integration settings.
import type { Sql } from "../../scripts/lib/db";
import { LIMITS, type Limits } from "./config";

// ---------- who may run commands ----------

const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;

/**
 * Whether the member who sent the interaction may use Field Report: their permissions in the channel, as
 * Discord computed them (`member.permissions`, a decimal bit set), must include Administrator or Manage
 * Server. Anything missing or malformed is a no.
 */
export function canManageServer(permissions: unknown): boolean {
  if (typeof permissions !== "string" || !/^\d{1,40}$/.test(permissions)) return false;
  return (BigInt(permissions) & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n;
}

export const REPLIES = {
  unsupported: "Unsupported interaction.",
  serversOnly: "Field Report commands work in servers only.",
  paused: "Field Report is paused. Please try again later.",
  notOpen: "Field Report isn't open yet.",
  needsManageServer: "You need the Manage Server permission to use Field Report commands.",
  blocked: "Field Report isn't available in this server.",
  atCapacity: "Field Report is at capacity right now. Please try again later.",
  tooLong: "One of the values is too long. Pick from the list, or shorten what you typed.",
  failed: "Something went wrong. Please try again later.",
} as const;

/** The limits in force: the defaults, with whatever a caller (a test) overrides. */
export const limitsWith = (overrides: Partial<Limits> | undefined): Limits => ({ ...LIMITS, ...overrides });

/** Every cooldown and cache off and the ceilings out of reach: for tests that are about something else. */
export const NO_LIMITS: Partial<Limits> = {
  previewCooldownSeconds: 0, regionChangesPerWindow: 0, postCacheSeconds: 0, blocklistCacheSeconds: 0,
  maxServers: Number.MAX_SAFE_INTEGER, maxCustomRegions: Number.MAX_SAFE_INTEGER,
};

// ---------- the blocklist ----------

let blocklistCache: { at: number; ids: Set<string> } | null = null;

/** Whether the server is on the blocklist. One instance reads the (small) list at most once per cache period. */
export async function isBlocked(sql: Sql, guildId: string, now: number, cacheSeconds: number = LIMITS.blocklistCacheSeconds): Promise<boolean> {
  if (!blocklistCache || now - blocklistCache.at >= cacheSeconds * 1000 || now < blocklistCache.at) {
    const rows = await sql<{ guild_id: string }[]>`select guild_id from guild_blocklist`;
    blocklistCache = { at: now, ids: new Set(rows.map((r) => r.guild_id)) };
  }
  return blocklistCache.ids.has(guildId);
}

/** For tests: forget the cached blocklist. */
export const resetBlocklistCache = () => {
  blocklistCache = null;
};

// ---------- cooldowns ----------

export type CooldownAction = "preview" | "region_change";

/** "23 seconds", "1 minute", "4 minutes": how long to wait, rounded up. */
export function waitText(seconds: number): string {
  const s = Math.max(1, Math.ceil(seconds));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.ceil(s / 60);
  return `${m} minute${m === 1 ? "" : "s"}`;
}

/**
 * Counts one use of an action for a server, in a fixed window: at most `limit` uses per `windowSeconds`. One
 * statement, so two commands arriving together can't both take the last slot. Returns null when the use is
 * allowed, or the seconds until the window ends when it is not. A limit or window of 0 means no limit.
 */
export async function takeSlot(sql: Sql, guildId: string, action: CooldownAction, now: Date, limit: number, windowSeconds: number): Promise<number | null> {
  if (limit <= 0 || windowSeconds <= 0) return null;
  const expired = new Date(now.getTime() - windowSeconds * 1000);
  const taken = await sql`
    insert into guild_cooldowns as c (guild_id, action, window_start, uses)
    values (${guildId}, ${action}, ${now}, 1)
    on conflict (guild_id, action) do update set
      window_start = case when c.window_start <= ${expired} then excluded.window_start else c.window_start end,
      uses = case when c.window_start <= ${expired} then 1 else c.uses + 1 end
    where c.window_start <= ${expired} or c.uses < ${limit}
    returning 1`;
  if (taken.length > 0) return null;
  const [row] = await sql<{ window_start: Date }[]>`select window_start from guild_cooldowns where guild_id = ${guildId} and action = ${action}`;
  if (!row) return 1;
  return Math.max(1, Math.ceil((row.window_start.getTime() + windowSeconds * 1000 - now.getTime()) / 1000));
}

// ---------- ceilings ----------

/** Thrown when the installation is full; the handler answers REPLIES.atCapacity. */
export class CapacityError extends Error {}

/**
 * Taken, inside a transaction, by anything that adds a server or a custom region to the installation's totals:
 * the count and the insert that follow can't interleave with another instance's, so the ceilings hold when
 * requests arrive together. A statement of its own, because a statement sees the data as of its own start.
 */
export const lockCapacity = (tx: Sql) => tx`select pg_advisory_xact_lock(hashtext('field-report-capacity'))`;

/**
 * Stores one setting of a server (its region or its channel) and returns the server's channel. A server that
 * already has settings is simply updated. A new one gets its row only while the installation is under the
 * ceiling; otherwise CapacityError.
 */
export async function saveGuildSetting(
  sql: Sql, guildId: string, setting: { region_id: string } | { channel_id: string; last_post_error?: null; last_post_error_at?: null }, maxServers: number,
): Promise<string | null> {
  const updated = await sql<{ channel_id: string | null }[]>`
    update guild_configs set ${sql(setting)}, updated_at = now() where guild_id = ${guildId} returning channel_id`;
  if (updated.length > 0) return updated[0]!.channel_id;
  return sql.begin(async (t) => {
    const tx = t as unknown as Sql;
    await lockCapacity(tx);
    const [room] = await tx<{ ok: boolean }[]>`
      select exists (select 1 from guild_configs where guild_id = ${guildId})
          or (select count(*) from guild_configs) < ${maxServers} as ok`;
    if (!room?.ok) throw new CapacityError();
    // Another command of the same server may have created the row meanwhile: then this is an update.
    const [saved] = await tx<{ channel_id: string | null }[]>`
      insert into guild_configs ${tx({ guild_id: guildId, ...setting })}
      on conflict (guild_id) do update set ${tx(setting)}, updated_at = now()
      returning channel_id`;
    return saved?.channel_id ?? null;
  }) as Promise<string | null>;
}

/**
 * Whether a server may get a settings row: it already has one, or there is room under the ceiling. /channel
 * set asks before it posts its confirmation message, so a full installation doesn't post and then refuse; the
 * write itself checks again under the lock (saveGuildSetting).
 */
export async function hasRoomForServer(sql: Sql, guildId: string, maxServers: number): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    select exists (select 1 from guild_configs where guild_id = ${guildId})
        or (select count(*) from guild_configs) < ${maxServers} as ok`;
  return row?.ok === true;
}
