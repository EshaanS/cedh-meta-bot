// A database of a test file's own, on the server TEST_DATABASE_URL points to, created empty, migrated, and
// dropped afterwards. For tests that count rows across the whole installation (the ceilings), delete by what
// Discord lists (the clean-up) or change grants (the roles): in the database the other test files share, those
// would race with them.
//
// The login in TEST_DATABASE_URL must be able to create databases. Never point TEST_DATABASE_URL at Supabase.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import type { Sql } from "../../scripts/lib/db";

const MIGRATIONS = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

/** The same server and options as `base`, with another database and, optionally, another login without a password. */
export function urlFor(base: string, database: string, user?: string): string {
  const u = new URL(base);
  u.pathname = `/${database}`;
  if (user) {
    u.username = user;
    u.password = "";
  }
  return u.toString();
}

export const open = (url: string, options: Record<string, unknown> = {}): Sql =>
  postgres(url, { prepare: false, max: 1, onnotice: () => {}, ...options }) as unknown as Sql;

/**
 * Runs `fn` while holding a lock that every test file takes before it migrates a database of its own. Roles
 * belong to the whole server, not to one database, so two files applying migration 021 (which creates the two
 * roles) at the same moment would collide. The lock is an advisory lock in the database TEST_DATABASE_URL
 * names, which all files share.
 */
export async function withClusterLock<T>(base: string, fn: (admin: Sql) => Promise<T>): Promise<T> {
  const admin = open(base);
  try {
    await admin`select pg_advisory_lock(hashtext('field-report-test-migrate'))`;
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

/**
 * Applies the migrations that are not applied yet, each in its own transaction with its schema_migrations
 * row, as scripts/migrate.ts does. With `until` ("021"), stops after the migration with that number.
 */
export async function migrate(sql: Sql, opts: { until?: string } = {}): Promise<void> {
  await sql`create table if not exists schema_migrations (filename text primary key, applied_at timestamptz not null default now())`;
  const applied = new Set((await sql<{ filename: string }[]>`select filename from schema_migrations`).map((r) => r.filename));
  const files = (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f)).sort();
  for (const file of files) {
    if (opts.until && file.slice(0, 3) > opts.until) break;
    if (applied.has(file)) continue;
    const body = await readFile(join(MIGRATIONS, file), "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(body);
      await tx.unsafe("insert into schema_migrations (filename) values ($1)", [file]);
    });
  }
}

export type OwnDatabase = { name: string; url: string; drop: () => Promise<void> };

/**
 * Creates an empty database named after the label and this process, owned by `owner` when given. It is not
 * migrated: the caller decides which login runs the migrations. `drop` removes it, closing whatever is still
 * connected.
 */
export async function createDatabase(base: string, label: string, owner?: string): Promise<OwnDatabase> {
  const name = `fr_test_${label}_${process.pid}`;
  if (!/^[a-z0-9_]+$/.test(name) || (owner && !/^[a-z0-9_]+$/.test(owner))) throw new Error("database and owner names are lower-case letters, digits and underscores");
  const admin = open(base);
  try {
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    await admin.unsafe(`create database ${name} template template0${owner ? ` owner ${owner}` : ""}`);
    // Sessions on Supabase run in UTC (observed November 2026), whatever this machine's time zone is. It matters:
    // the regions step passes a month back to the database as a timestamp, which a session behind UTC reads as
    // the day before, and then leaves the latest month out.
    await admin.unsafe(`alter database ${name} set timezone to 'UTC'`);
  } finally {
    await admin.end();
  }
  return {
    name,
    url: urlFor(base, name),
    drop: async () => {
      const again = open(base);
      try {
        await again.unsafe(`drop database if exists ${name} with (force)`);
      } finally {
        await again.end();
      }
    },
  };
}
