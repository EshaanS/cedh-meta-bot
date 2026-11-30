// Read-only check of a database login: who it is, and whether the database's grants and row-level-security
// policies equal scripts/lib/db-access.ts. Run it after `npm run migrate`, and with each role's connection
// string before that string goes to Vercel or GitHub (docs/deploy.md, "Database roles").
//
// Usage: npm run db-check
//   With the owner login (the local .env) it compares every table, view, grant and policy with db-access.ts
//   and shows what Supabase's API roles (anon, authenticated, service_role) still hold.
//   With field_report_app or field_report_ingest in DATABASE_URL it does the same, and then tries the role
//   out: it reads every table and view the role may read and expects to be refused on every other one.
//
// It runs SELECT statements and catalog queries only and changes nothing. It prints table names, row counts
// and role names: never the connection string, a password or any data. Exit code 1 when something differs.
import { connect, type Sql } from "./lib/db";
import { APP_ROLE, INGEST_ROLE, TABLE_ACCESS, VIEW_ACCESS } from "./lib/db-access";
import { accessProblems, apiRolePrivileges } from "./lib/db-access-check";
import { exitWithError } from "./lib/errors";

/** Tries every table and view as the connected role: readable ones must answer, the others must refuse. */
async function tryOut(sql: Sql, role: "app" | "ingest"): Promise<string[]> {
  const problems: string[] = [];
  const relations: [string, boolean][] = [
    ...Object.entries(TABLE_ACCESS).map(([name, t]) => [name, t[role].select !== undefined] as [string, boolean]),
    ...Object.entries(VIEW_ACCESS).map(([name, v]) => [name, v[role]] as [string, boolean]),
  ];
  let read = 0;
  let refused = 0;
  for (const [name, mayRead] of relations) {
    try {
      await sql.unsafe(`select 1 from ${name} limit 1`);
      if (mayRead) read++;
      else problems.push(`${name}: this login can read it and should not`);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (!mayRead && code === "42501") refused++;
      else problems.push(mayRead ? `${name}: this login should read it and got error ${code ?? "?"}` : `${name}: expected "permission denied" (42501), got ${code ?? "?"}`);
    }
  }
  console.log(`Tried out: read ${read} tables and views, refused on ${refused}.`);
  return problems;
}

async function main() {
  const sql = connect();
  try {
    const [me] = await sql<{ login: string; timezone: string; timeout: string; version: string; superuser: boolean; bypass: boolean }[]>`
      select current_user as login, current_setting('TimeZone') as timezone, current_setting('statement_timeout') as timeout,
             current_setting('server_version') as version,
             (select rolsuper from pg_roles where rolname = current_user) as superuser,
             (select rolbypassrls from pg_roles where rolname = current_user) as bypass`;
    console.log(`Login: ${me!.login} (Postgres ${me!.version}, time zone ${me!.timezone}, statement timeout ${me!.timeout})`);
    const problems: string[] = [];
    if (me!.timezone !== "UTC") problems.push(`the session time zone is ${me!.timezone}; the pipeline expects UTC, as on Supabase`);

    const role = me!.login === APP_ROLE ? "app" : me!.login === INGEST_ROLE ? "ingest" : null;
    if (role && (me!.superuser || me!.bypass)) problems.push(`${me!.login} is a superuser or bypasses row-level security`);
    if (role === "app" && me!.timeout !== "20s") problems.push(`${me!.login} has statement timeout ${me!.timeout}, expected 20s`);

    problems.push(...await accessProblems(sql));
    const api = await apiRolePrivileges(sql);
    if (api.length === 0) console.log("API roles (anon, authenticated, service_role): none exist here.");
    for (const a of api) {
      console.log(`API role ${a.role}: privileges on ${a.relations} tables and views.`);
      if (a.relations > 0) problems.push(`${a.role} holds privileges on ${a.relations} tables and views (is migration 022 applied?)`);
    }
    if (role) problems.push(...await tryOut(sql, role));

    if (problems.length === 0) {
      console.log(`OK: ${Object.keys(TABLE_ACCESS).length} tables and ${Object.keys(VIEW_ACCESS).length} views match scripts/lib/db-access.ts.`);
      return;
    }
    console.log(`${problems.length} difference(s):`);
    for (const p of problems) console.log(`- ${p}`);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

main().catch((err: unknown) => exitWithError("db-check", err));
