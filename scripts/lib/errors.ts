// Top-level error reporting for scripts. Prints the stack trace, with secrets redacted.
// Only the stack string is printed, never the error object: util.inspect would also print
// extra properties such as a URL error's `input`, which can hold the full DATABASE_URL.

const MIN_SECRET_LENGTH = 3;

/** DATABASE_URL, its password (raw and percent-decoded), TOPDECK_API_KEY, DISCORD_BOT_TOKEN, CRON_SECRET and OPS_WEBHOOK_URL, when set. */
function secrets(): string[] {
  const found: string[] = [];
  const url = process.env.DATABASE_URL;
  if (url) {
    found.push(url);
    // Parsed by hand so a malformed URL can still be redacted: userinfo ends at the last "@"
    // before any query string, and the password is everything after the first ":" in it.
    const rest = url.slice(url.indexOf("://") + 3).split("?")[0] ?? "";
    const at = rest.lastIndexOf("@");
    const colon = at > 0 ? rest.indexOf(":") : -1;
    if (colon >= 0 && colon < at) {
      const password = rest.slice(colon + 1, at);
      found.push(password);
      try {
        found.push(decodeURIComponent(password));
      } catch {
        // Malformed percent-encoding: the raw form is already redacted.
      }
    }
  }
  for (const name of ["TOPDECK_API_KEY", "DISCORD_BOT_TOKEN", "CRON_SECRET", "OPS_WEBHOOK_URL"]) {
    const value = process.env[name];
    if (value) found.push(value);
  }
  // The webhook's token on its own (the last part of its path), in case a path is printed without the host.
  const token = /\/webhooks\/\d+\/([^/?#]+)/.exec(process.env.OPS_WEBHOOK_URL ?? "")?.[1];
  if (token) found.push(token);
  // Longest first, so a password inside the URL doesn't break redaction of the whole URL.
  return found.filter((s) => s.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
}

export function redact(text: string): string {
  return secrets().reduce((t, s) => t.split(s).join("[redacted]"), text);
}

/**
 * What the app logs about an error: its kind and where it happened, never what it said. An error's message,
 * detail, query and parameters can quote a value a user typed (Postgres does: `value "…" is out of range`),
 * so none of them is included. Kept: the error's name; for a database error its code, severity, table,
 * constraint and routine; for a Discord error its HTTP status and code; and the first stack frames (file and
 * line), with secrets redacted.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return errorKind(err);
  const frames = (err.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)).slice(0, 8);
  return redact([errorKind(err), ...frames].join("\n"));
}

/** The first line of describeError: the error's name and codes, e.g. "DiscordError code=50001 status=403". */
export function errorKind(err: unknown): string {
  if (!(err instanceof Error)) return "an error that is not an Error object";
  const fields = err as unknown as Record<string, unknown>;
  const parts = [(err.name || "Error").replace(/[^\w.:-]/g, "_").slice(0, 80)];
  for (const key of ["code", "status", "severity", "table_name", "constraint_name", "routine"]) {
    const value = fields[key];
    if (typeof value === "string" || typeof value === "number") parts.push(`${key}=${String(value).replace(/[^\w.:-]/g, "_").slice(0, 80)}`);
  }
  return redact(parts.join(" "));
}

/** Prints `<script> failed:` and the redacted stack trace to stderr, then exits with code 1. */
export function exitWithError(script: string, err: unknown): never {
  const detail = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
  process.stderr.write(`${script} failed:\n${redact(detail)}\n`);
  process.exit(1);
}
