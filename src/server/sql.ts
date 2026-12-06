// One postgres.js client per warm serverless instance. DATABASE_URL should be the Supabase transaction
// pooler (port 6543); connect() already sets prepare: false and max: 1.
import { connect, type Sql } from "../../scripts/lib/db";
import { LIMITS } from "./config";

let client: Sql | null = null;

export function getSql(): Sql {
  client ??= connect();
  return client;
}

/**
 * The cron's own client, with LIMITS.cronConcurrency connections: it composes several regions at once. Kept apart from
 * the interactions' client so a command on the same warm instance never waits behind the cron's queries.
 */
let cronClient: Sql | null = null;

export function getCronSql(): Sql {
  cronClient ??= connect({ max: LIMITS.cronConcurrency });
  return cronClient;
}
