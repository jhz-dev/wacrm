/**
 * Static verification of migration 109 (conversation over-limit send
 * block notification copy). Functional behavior is covered by
 * supabase/ci/conversation-quota-checks.sql.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "109_conversation_send_block_notification.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

function stripLineComments(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

function functionBody(sql: string, name: string): string {
  const start = sql.search(
    new RegExp(
      `create\\s+or\\s+replace\\s+function\\s+public\\.${name}\\s*\\(`,
      "i",
    ),
  );
  expect(start, `${name} must be defined`).toBeGreaterThanOrEqual(0);
  const bodyStart = sql.indexOf("$$", start);
  const bodyEnd = sql.indexOf("$$", bodyStart + 2);
  expect(bodyStart).toBeGreaterThanOrEqual(0);
  expect(bodyEnd).toBeGreaterThan(bodyStart);
  return norm(sql.slice(bodyStart + 2, bodyEnd));
}

describe("migration 109 — conversation over-limit notification copy", () => {
  const raw = stripLineComments(readMigration());
  const sql = norm(raw);

  it("exists and is sequential after 108", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^108_/);
  });

  it("only replaces record_inbound_conversation_usage (expand-only, idempotent)", () => {
    const lower = sql.toLowerCase();
    expect(lower).toContain(
      "create or replace function public.record_inbound_conversation_usage(",
    );
    expect(lower).not.toMatch(/drop\s+table/);
    expect(lower).not.toMatch(/drop\s+column/);
    expect(lower).not.toMatch(/alter\s+column/);
    expect(lower).not.toMatch(/alter\s+table/);
    expect(lower).not.toMatch(/create\s+table/);
    expect(lower).not.toMatch(/delete\s+from/);
    expect(lower).not.toMatch(/create\s+index/);
    expect(lower).not.toMatch(/create\s+policy/);
  });

  it("preserves SECURITY DEFINER, pinned search_path and service_role-only grants", () => {
    const start = raw.search(
      /create\s+or\s+replace\s+function\s+public\.record_inbound_conversation_usage/i,
    );
    const header = raw.slice(start, raw.indexOf("AS $$", start));
    expect(norm(header)).toMatch(/SECURITY DEFINER/i);
    expect(norm(header)).toMatch(/SET search_path = public/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.record_inbound_conversation_usage\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_inbound_conversation_usage\(uuid, uuid\) TO service_role;/i,
    );
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.record_inbound_conversation_usage\(uuid, uuid\) TO (authenticated|anon|PUBLIC)/i,
    );
  });

  it("keeps tenancy locks, within_quota logic, dedupe, recipients and error isolation", () => {
    const body = functionBody(raw, "record_inbound_conversation_usage");
    expect(body).toMatch(
      /FROM conversations c WHERE c\.id = p_conversation_id AND c\.account_id = p_account_id FOR UPDATE/i,
    );
    expect(body).toMatch(/IF NOT FOUND THEN RETURN QUERY SELECT false, false/i);
    expect(body).toMatch(/p\.max_conversations_mo/i);
    expect(body).toMatch(
      /INSERT INTO usage_counters \(account_id, period, metric, used\) VALUES \(p_account_id, v_period, 'conversations', 0\) ON CONFLICT \(account_id, period, metric\) DO NOTHING;/i,
    );
    expect(body).toMatch(/FOR UPDATE/i);
    expect(body).toMatch(/v_within := \(v_limit IS NULL OR v_used < v_limit\)/i);
    expect(body).toMatch(/v_within_count < v_limit/i);
    expect(body).toMatch(/UPDATE conversation_quota_usage SET within_quota = true/i);
    expect(body).toMatch(/UPDATE usage_counters SET used = used \+ 1/i);
    expect(body).toMatch(/IF v_limit IS NOT NULL AND NOT v_within THEN/i);
    expect(body).toMatch(/n\.type = 'conversation_quota_exhausted'/i);
    expect(body).toMatch(/n\.created_at >= date_trunc\('month', now\(\)\)/i);
    expect(body).toMatch(/pr\.account_role IN \('owner', 'admin'\)/i);
    expect(body).toMatch(/a\.owner_user_id/i);
    expect(body).toMatch(/EXCEPTION WHEN OTHERS THEN RAISE WARNING/i);
  });

  it("stores the updated notification title/body copy and drops the old copy", () => {
    const body = functionBody(raw, "record_inbound_conversation_usage");
    expect(body).toContain("'Conversation limit reached'");
    expect(body).toContain("You can still receive messages");
    expect(body).toContain(
      "Conversations already counted this month keep working.",
    );
    expect(body).not.toContain("New conversations will not receive AI auto-replies");
    const titleMatches = body.match(/'Conversation limit reached'/g) ?? [];
    expect(titleMatches).toHaveLength(2);
  });

  it("verify-schema.sql asserts migration 109 inside the single DO block", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    expect(verify).toContain("migration 109 did not apply");
    expect(verify).toContain("Conversations already counted this month keep working.");
    expect(verify).toContain("You can still receive messages");
    expect(verify.match(/^\s*DO \$\$/gm)).toHaveLength(1);
  });

  it("local functional checks cover over-limit, notification copy, cross-tenant and upgrade", () => {
    const checksPath = join(
      repoRoot(),
      "supabase",
      "ci",
      "conversation-quota-checks.sql",
    );
    expect(existsSync(checksPath)).toBe(true);
    const checks = readFileSync(checksPath, "utf8");
    for (const needle of [
      "record_inbound_conversation_usage",
      "Conversation limit reached",
      "Conversations already counted this month keep working.",
      "cross-tenant call was not rejected",
      "upgrade did not promote blocked row",
      "ROLLBACK;",
    ]) {
      expect(checks).toContain(needle);
    }
  });

  it("leaves broadcasts on their direct Meta path (no quota helper or bypass)", () => {
    for (const rel of [
      ["src", "lib", "whatsapp", "broadcast-core.ts"],
      ["src", "app", "api", "whatsapp", "broadcast", "route.ts"],
    ]) {
      const content = readFileSync(join(process.cwd(), ...rel), "utf8");
      expect(content).not.toContain("conversation-quota");
      expect(content).not.toContain("bypassConversationQuota");
      expect(content).toContain("sendTemplateMessage");
    }
  });

  it("documents the kill switch as a DB flag (not env) in docs", () => {
    const env = readFileSync(join(repoRoot(), ".env.example"), "utf8");
    expect(env).not.toContain("CONVERSATION_SEND_ENFORCEMENT");
    expect(env).toContain("docs/feature-flags.md");
    const docs = readFileSync(
      join(repoRoot(), "docs", "billing.md"),
      "utf8",
    );
    expect(docs).toContain("conversation_send_enforcement");
    expect(docs).toContain("conversation_quota_exceeded");
    expect(docs).toContain("Broadcasts are unchanged");
    const flagsDocs = readFileSync(
      join(repoRoot(), "docs", "feature-flags.md"),
      "utf8",
    );
    expect(flagsDocs).toContain("conversation_send_enforcement");
    expect(flagsDocs).toContain("GET /api/feature-flags");
  });
});
