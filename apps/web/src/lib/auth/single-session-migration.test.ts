/**
 * Static verification of migration 108 (single active session).
 * Migrations are parsed as text because the suite runs without a live DB;
 * functional behavior is covered by supabase/ci/single-session-checks.sql.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "108_single_session.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

function functionBody(sql: string, name: string): string {
  const header = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+public\\.${name}\\s*\\(`,
    "i",
  );
  const start = sql.search(header);
  if (start < 0) throw new Error(`${name} not found`);
  const bodyStart = sql.indexOf("$$", start);
  const bodyEnd = sql.indexOf("$$", bodyStart + 2);
  return sql.slice(bodyStart + 2, bodyEnd).toLowerCase();
}

describe("108_single_session migration", () => {
  const sql = readMigration();
  const n = norm(sql);

  it("exists after 107 (sequential numbering)", () => {
    const names = readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^107_/);
  });

  it("creates user_active_sessions keyed by user with cascade FK and RLS without policies", () => {
    expect(n).toContain("create table if not exists public.user_active_sessions");
    expect(n).toMatch(
      /user_id uuid primary key references auth\.users\(id\) on delete cascade/,
    );
    expect(n).toContain("session_id uuid not null");
    expect(n).toContain("activated_at timestamptz not null default now()");
    expect(n).toContain("updated_at timestamptz not null default now()");
    expect(n).toContain("last_seen_at timestamptz");
    expect(n).toContain("user_agent text");
    expect(n).toContain("ip_hash text");
    expect(n).toContain("alter table public.user_active_sessions enable row level security");
    expect(n).not.toContain("create policy");
  });

  it("revokes direct table access from clients and grants service_role", () => {
    expect(n).toMatch(
      /revoke all on table public\.user_active_sessions from public, anon, authenticated/,
    );
    expect(n).toMatch(
      /grant all on table public\.user_active_sessions to service_role/,
    );
  });

  it("defines activate_user_session as SECURITY DEFINER with pinned search_path and last-wins upsert", () => {
    const body = functionBody(sql, "activate_user_session");
    expect(body).toContain("auth.uid()");
    expect(body).toContain("auth.jwt() ->> 'session_id'");
    expect(body).toContain("invalid session_id claim");
    expect(body).toContain("insert into public.user_active_sessions");
    expect(body).toContain("on conflict (user_id) do update");
    expect(body).toContain("is distinct from excluded.session_id");

    const header = sql.slice(
      sql.search(/create\s+or\s+replace\s+function\s+public\.activate_user_session/i),
      sql.indexOf("$$", sql.search(/create\s+or\s+replace\s+function\s+public\.activate_user_session/i)),
    );
    expect(header).toMatch(/security definer/i);
    expect(header).toMatch(/set search_path = public/i);
    expect(n).toMatch(
      /revoke all on function public\.activate_user_session\(\) from public, anon/,
    );
    expect(n).toMatch(
      /grant execute on function public\.activate_user_session\(\) to authenticated, service_role/,
    );
  });

  it("defines ensure_active_session as SECURITY DEFINER that claims missing rows without overwriting", () => {
    const body = functionBody(sql, "ensure_active_session");
    expect(body).toContain("auth.uid()");
    expect(body).toContain("auth.jwt() ->> 'session_id'");
    expect(body).toContain("on conflict (user_id) do nothing");
    expect(body).toContain("select session_id");
    expect(body).toContain("return v_active");
    expect(body).not.toContain("do update");
    expect(n).toMatch(
      /grant execute on function public\.ensure_active_session\(\) to authenticated, service_role/,
    );
  });

  it("defines release_user_session that only deletes the caller's matching session", () => {
    const body = functionBody(sql, "release_user_session");
    expect(body).toContain("delete from public.user_active_sessions");
    expect(body).toContain("where user_id = v_uid");
    expect(body).toContain("and session_id = v_sid");
    expect(n).toMatch(
      /grant execute on function public\.release_user_session\(\) to authenticated, service_role/,
    );
  });

  it("verify-schema asserts migration 108 inside the DO block", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    expect(verify).toContain("migration 108 did not apply");
    expect(verify).toContain("user_active_sessions");
    expect(verify).toContain("activate_user_session");
    expect(verify).toContain("ensure_active_session");
    // Exactly one top-level statement: no second DO block was appended.
    expect(verify.match(/^\s*DO \$\$/gm)).toHaveLength(1);
  });

  it("functional checks cover isolation, last-wins, ensure and direct access denial", () => {
    const checks = readFileSync(
      join(repoRoot(), "supabase", "ci", "single-session-checks.sql"),
      "utf8",
    );
    for (const needle of [
      "activate_user_session",
      "ensure_active_session",
      "release_user_session",
      "authenticated selected user_active_sessions directly",
      "B changed A active session",
      "last-wins activation did not persist",
      "stale session released A active row",
      "activate accepted a token without session_id",
    ]) {
      expect(checks).toContain(needle);
    }
    expect(checks.toLowerCase()).toContain("rollback;");
  });
});
