// Why the last post to a server failed, as a code name: what guild_configs.last_post_error stores (migration 023),
// what /region show explains to the server's admins, and how operator alerts group failures. Never Discord's
// message text: only these names and Discord's numeric codes.
import { DISCORD_ERRORS, DiscordError } from "./discord";

export const POST_ERRORS = ["missing_permissions", "missing_access", "channel_gone", "rate_limited", "discord_error"] as const;
export type PostError = (typeof POST_ERRORS)[number];

/**
 * The code name for an error from posting a report. Unknown guild (10004) is not one: the cron deletes that
 * server's data at once, so there is nothing to store. Anything that is not a Discord error is ours, not the
 * server's, and gets null (it is alerted to the operator, never shown to the server).
 */
export function postErrorName(err: unknown): PostError | null {
  if (!(err instanceof DiscordError)) return null;
  if (err.code === DISCORD_ERRORS.unknownGuild) return null;
  if (err.code === DISCORD_ERRORS.missingPermissions) return "missing_permissions";
  if (err.code === DISCORD_ERRORS.missingAccess) return "missing_access";
  if (err.code === DISCORD_ERRORS.unknownChannel) return "channel_gone";
  if (err.status === 429) return "rate_limited";
  return "discord_error";
}

/** The line /region show adds while the last attempt failed. It shows no TopDeck data, so no attribution. */
export function postErrorLine(name: string | null | undefined): string | null {
  switch (name) {
    case "missing_permissions":
    case "missing_access":
      return "Last report could not be posted: the bot can't send messages in the report channel. Check its permissions there (View Channel, Send Messages, Embed Links), then run /channel set again or wait for the next run.";
    case "channel_gone":
      return "Last report could not be posted: the report channel no longer exists. Choose one with /channel set.";
    case "rate_limited":
    case "discord_error":
      return "Last report could not be posted because Discord returned an error. It will be tried again at the next run.";
    default:
      return null;
  }
}
