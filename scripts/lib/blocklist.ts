// The server blocklist: servers Field Report refuses, whether the gate is open or not. A blocked server's
// commands answer "Field Report isn't available in this server.", its autocomplete offers nothing, and the cron
// posts nothing to it. Blocking deletes nothing: the server's settings and regions stay (and are cleaned up as
// usual once the bot is no longer in the server), so removing the block restores the server as it was.
//
// Only the owner login writes this table (npm run blocklist); the app's database role can only read it.
import type { Sql } from "./db";

/** A Discord server id: a snowflake, 17 to 20 digits. */
export const isGuildId = (value: unknown): value is string => typeof value === "string" && /^\d{17,20}$/.test(value);

const REASON_MAX = 500;
/** A reason is a note for the owner: one line, no control characters, at most 500 characters; empty is null. */
export function cleanReason(reason: string | null | undefined): string | null {
  const text = (reason ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
  return text === "" ? null : text;
}

export type Block = { guildId: string; reason: string | null; createdAt: Date };

/** Blocks a server. Safe to repeat: a second call keeps the first date and replaces the reason only when one is given. */
export async function addBlock(sql: Sql, guildId: string, reason: string | null = null): Promise<{ added: boolean }> {
  const note = cleanReason(reason);
  const [row] = await sql<{ added: boolean }[]>`
    insert into guild_blocklist (guild_id, reason) values (${guildId}, ${note})
    on conflict (guild_id) do update set reason = coalesce(excluded.reason, guild_blocklist.reason)
    returning (xmax = 0) as added`;
  return { added: row?.added === true };
}

/** Removes a block. Returns whether there was one. */
export async function removeBlock(sql: Sql, guildId: string): Promise<boolean> {
  const rows = await sql`delete from guild_blocklist where guild_id = ${guildId} returning guild_id`;
  return rows.length > 0;
}

export async function listBlocks(sql: Sql): Promise<Block[]> {
  const rows = await sql<{ guild_id: string; reason: string | null; created_at: Date }[]>`
    select guild_id, reason, created_at from guild_blocklist order by created_at, guild_id`;
  return rows.map((r) => ({ guildId: r.guild_id, reason: r.reason, createdAt: r.created_at }));
}
