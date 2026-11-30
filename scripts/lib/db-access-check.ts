// Compares the database with scripts/lib/db-access.ts: which tables and views exist, whether row-level security
// is on, and what each of the two roles may do. Read-only (catalog queries). Used by test/roles-db.test.ts on a
// local database and by `npm run db-check` on any database, Supabase included.
import type { Sql } from "./db";
import { APP_ROLE, INGEST_ROLE, ROW_RULE, TABLE_ACCESS, VIEW_ACCESS, type Access } from "./db-access";

const ROLES = [APP_ROLE, INGEST_ROLE];
/** Supabase's Data API roles. Nothing here uses them; migration 022 takes their privileges away. */
export const API_ROLES = ["anon", "authenticated", "service_role"];

/** Every way the database's grants and policies differ from scripts/lib/db-access.ts; empty when they agree. */
export async function accessProblems(q: Sql): Promise<string[]> {
  const problems: string[] = [];
  const relations = await q<{ name: string; kind: string; rls: boolean }[]>`
    select c.relname as name, c.relkind::text as kind, c.relrowsecurity as rls
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f') order by 1`;
  const tables = relations.filter((r) => r.kind !== "v" && r.kind !== "m");
  const views = relations.filter((r) => r.kind === "v" || r.kind === "m");
  for (const t of tables) {
    if (!(t.name in TABLE_ACCESS)) problems.push(`${t.name}: a table that is not classified in scripts/lib/db-access.ts`);
    if (!t.rls) problems.push(`${t.name}: row-level security is off`);
  }
  for (const v of views) if (!(v.name in VIEW_ACCESS)) problems.push(`${v.name}: a view that is not classified in scripts/lib/db-access.ts`);
  for (const name of Object.keys(TABLE_ACCESS)) if (!tables.some((t) => t.name === name)) problems.push(`${name}: classified as a table, but not in the database`);
  for (const name of Object.keys(VIEW_ACCESS)) if (!views.some((v) => v.name === name)) problems.push(`${name}: classified as a view, but not in the database`);

  // Without the roles there is nothing to compare (and asking about a role that does not exist is an error).
  const present = new Set((await q<{ rolname: string }[]>`select rolname from pg_roles where rolname = any(${q.array(ROLES, 1009)}::text[])`).map((r) => r.rolname));
  const missing = ROLES.filter((r) => !present.has(r));
  if (missing.length > 0) {
    for (const role of missing) problems.push(`${role}: the role does not exist (is migration 021 applied?)`);
    return problems;
  }

  const expected = (name: string, role: string): Access => {
    const key = role === APP_ROLE ? "app" : "ingest";
    if (name in TABLE_ACCESS) return TABLE_ACCESS[name]![key];
    return VIEW_ACCESS[name]?.[key] ? { select: "all" } : {};
  };

  // Privileges, however they were given: on the table, on a column, or through PUBLIC.
  const held = await q<{ name: string; role: string; priv: string }[]>`
    select c.relname as name, r.role, p.priv
    from pg_class c join pg_namespace n on n.oid = c.relnamespace,
         unnest(${q.array(ROLES, 1009)}::text[]) as r(role),
         unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) as p(priv)
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and (has_table_privilege(r.role, c.oid, p.priv)
           or (p.priv in ('select', 'insert', 'update', 'references') and has_any_column_privilege(r.role, c.oid, p.priv)))`;
  for (const role of ROLES) {
    for (const rel of relations) {
      const want = new Set(Object.keys(expected(rel.name, role)));
      const have = new Set(held.filter((h) => h.role === role && h.name === rel.name).map((h) => h.priv));
      for (const p of want) if (!have.has(p)) problems.push(`${role} lacks ${p} on ${rel.name}`);
      for (const p of have) if (!want.has(p)) problems.push(`${role} has ${p} on ${rel.name}, which db-access.ts does not list`);
    }
  }

  // Policies: one per role, table and command, saying exactly which rows.
  const policies = await q<{ table: string; name: string; permissive: string; roles: string[]; cmd: string; qual: string | null; check: string | null }[]>`
    select tablename as table, policyname as name, permissive, roles::text[] as roles, lower(cmd) as cmd, qual, with_check as check
    from pg_policies where schemaname = 'public' order by 1, 2`;
  const seen = new Map<string, number>();
  for (const p of policies) {
    const label = `policy ${p.name} on ${p.table}`;
    if (p.roles.length !== 1 || !ROLES.includes(p.roles[0]!)) {
      problems.push(`${label} is for ${p.roles.join(", ")}, not for exactly one of the two roles`);
      continue;
    }
    if (p.permissive !== "PERMISSIVE") problems.push(`${label} is not permissive`);
    const role = p.roles[0]!;
    const rows = (expected(p.table, role) as Record<string, string | undefined>)[p.cmd];
    if (!rows) {
      problems.push(`${label} lets ${role} ${p.cmd}, which db-access.ts does not list`);
      continue;
    }
    const rule = ROW_RULE[rows as keyof typeof ROW_RULE];
    const want = { qual: p.cmd === "insert" ? null : rule, check: p.cmd === "insert" || p.cmd === "update" ? rule : null };
    if (p.qual !== want.qual || p.check !== want.check) problems.push(`${label} says using ${p.qual} with check ${p.check}; db-access.ts says ${rows}`);
    const key = `${p.table}|${role}|${p.cmd}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const role of ROLES) {
    for (const t of tables) {
      for (const cmd of Object.keys(expected(t.name, role))) {
        const n = seen.get(`${t.name}|${role}|${cmd}`) ?? 0;
        if (n !== 1) problems.push(`${role} has ${n} policies for ${cmd} on ${t.name}; exactly one is needed`);
      }
    }
  }

  // Nothing else in the schema: no sequence, and no right to create.
  const sequences = await q<{ name: string; role: string }[]>`
    select c.relname as name, r.role
    from pg_class c join pg_namespace n on n.oid = c.relnamespace, unnest(${q.array(ROLES, 1009)}::text[]) as r(role)
    where n.nspname = 'public' and c.relkind = 'S'
      and (has_sequence_privilege(r.role, c.oid, 'usage') or has_sequence_privilege(r.role, c.oid, 'select') or has_sequence_privilege(r.role, c.oid, 'update'))`;
  for (const s of sequences) problems.push(`${s.role} has a privilege on sequence ${s.name}`);
  const schema = await q<{ role: string; usage: boolean; make: boolean }[]>`
    select r.role, has_schema_privilege(r.role, 'public', 'usage') as usage, has_schema_privilege(r.role, 'public', 'create') as make
    from unnest(${q.array(ROLES, 1009)}::text[]) as r(role)`;
  for (const s of schema) {
    if (!s.usage) problems.push(`${s.role} lacks usage on schema public`);
    if (s.make) problems.push(`${s.role} may create objects in schema public`);
  }
  return problems;
}

/**
 * For each of Supabase's API roles that exists: how many tables and views in the public schema it holds any
 * privilege on. All zeros after migration 022.
 */
export async function apiRolePrivileges(q: Sql): Promise<{ role: string; relations: number }[]> {
  return [...await q<{ role: string; relations: number }[]>`
    select r.rolname as role, count(distinct c.oid) filter (where has_table_privilege(r.oid, c.oid, 'select') or has_table_privilege(r.oid, c.oid, 'insert')
      or has_table_privilege(r.oid, c.oid, 'update') or has_table_privilege(r.oid, c.oid, 'delete') or has_table_privilege(r.oid, c.oid, 'truncate')
      or has_table_privilege(r.oid, c.oid, 'references') or has_table_privilege(r.oid, c.oid, 'trigger'))::int as relations
    from pg_roles r, pg_class c join pg_namespace n on n.oid = c.relnamespace
    where r.rolname = any(${q.array(API_ROLES, 1009)}::text[]) and n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
    group by r.rolname order by r.rolname`];
}
