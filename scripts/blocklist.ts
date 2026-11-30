// Manages the server blocklist (servers Field Report refuses), by Discord server id.
// Usage: blocklist add <guild_id> [--reason "text"] | blocklist remove <guild_id> | blocklist list
// add    blocks the server: its commands answer "Field Report isn't available in this server." and the cron
//        posts nothing to it, whether the gate is open or not. Nothing is deleted. A running instance sees the
//        change within a minute (LIMITS.blocklistCacheSeconds); the cron reads the list fresh on every run.
// remove lifts the block; the server's settings are as they were.
// Run with the owner login (the local .env): the app's database role can only read this table.
// add, remove and list are safe to repeat.
import { parseArgs } from "node:util";
import { addBlock, isGuildId, listBlocks, removeBlock } from "./lib/blocklist";
import { connect } from "./lib/db";
import { exitWithError } from "./lib/errors";

const USAGE = 'usage: blocklist add <guild_id> [--reason "text"] | blocklist remove <guild_id> | blocklist list';

async function main() {
  const { values, positionals } = parseArgs({ options: { reason: { type: "string" } }, allowPositionals: true });
  const [command, rawArg] = positionals;
  const arg = rawArg?.trim();
  if (!command || !["add", "remove", "list"].includes(command) || (command !== "list" && !arg) || positionals.length > 2) {
    throw new Error(USAGE);
  }
  if (command !== "list" && !isGuildId(arg)) throw new Error("guild_id must be a Discord server id (17 to 20 digits).");

  const sql = connect();
  try {
    if (command === "list") {
      const rows = await listBlocks(sql);
      for (const r of rows) console.log(`${r.guildId}\t${r.createdAt.toISOString().slice(0, 10)}\t${r.reason ?? ""}`);
      console.log(`${rows.length} blocked server(s).`);
    } else if (command === "add") {
      const { added } = await addBlock(sql, arg!, values.reason ?? null);
      console.log(added ? `Blocked ${arg}. Running instances see it within a minute.` : `${arg} was already blocked.${values.reason ? " The reason was updated." : ""}`);
    } else {
      console.log((await removeBlock(sql, arg!)) ? `Removed the block on ${arg}. Running instances see it within a minute.` : `No block found for ${arg}.`);
    }
  } finally {
    await sql.end();
  }
}

main().catch((err: unknown) => exitWithError("blocklist", err));
