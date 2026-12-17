/**
 * Static verification of migration 110 (AI conversation pack 1-month
 * term). Functional behavior is covered by
 * supabase/ci/ai-addon-packs-checks.sql.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "110_ai_pack_term.sql";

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

function functionHeader(raw: string, name: string): string {
  const start = raw.search(
    new RegExp(
      `create\\s+or\\s+replace\\s+function\\s+public\\.${name}\\s*\\(`,
      "i",
    ),
  );
  expect(start, `${name} must be defined`).toBeGreaterThanOrEqual(0);
  return raw.slice(start, raw.indexOf("AS $$", start));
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

describe("migration 110 — AI pack 1-month term", () => {
  const raw = stripLineComments(readMigration());
  const sql = norm(raw);

  it("exists and is sequential after 109", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^109_/);
  });

  it("is expand-only and idempotent", () => {
    const lower = sql.toLowerCase();
    expect(lower).not.toMatch(/drop\s+table/);
    expect(lower).not.toMatch(/drop\s+column/);
    expect(lower).not.toMatch(/create\s+table/);
    expect(lower).not.toMatch(/create\s+policy/);
    expect(lower).not.toMatch(/create\s+index/);
  });

  it("updates the catalog copy and pending default expiry", () => {
    expect(sql).toMatch(
      /UPDATE ai_addon_packs SET description = '10 conversaciones adicionales con IA, válidas por 1 mes desde la fecha de compra\.' WHERE id = 'ai_conv_10'/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE ai_addon_purchases ALTER COLUMN expires_at SET DEFAULT \(now\(\) \+ interval '1 month'\);/i,
    );
  });

  it("backfills paid purchases to COALESCE(paid_at, created_at) + 1 month", () => {
    expect(sql).toMatch(
      /UPDATE ai_addon_purchases SET expires_at = COALESCE\(paid_at, created_at\) \+ interval '1 month' WHERE status = 'paid'/i,
    );
    expect(sql).toMatch(
      /AND expires_at IS DISTINCT FROM \(COALESCE\(paid_at, created_at\) \+ interval '1 month'\)/i,
    );
  });

  it("grant_ai_addon_purchase starts expiry at payment and drops the old expiry guard", () => {
    const header = norm(functionHeader(raw, "grant_ai_addon_purchase"));
    expect(header).toMatch(/SECURITY DEFINER/i);
    expect(header).toMatch(/SET search_path = public/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.grant_ai_addon_purchase\(uuid, uuid, text\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.grant_ai_addon_purchase\(uuid, uuid, text\) TO service_role;/i,
    );
    const body = functionBody(raw, "grant_ai_addon_purchase");
    expect(body).toMatch(/SET status = 'paid'/i);
    expect(body).toMatch(/remaining = quantity/i);
    expect(body).toMatch(/paid_at = now\(\)/i);
    expect(body).toMatch(/expires_at = now\(\) \+ interval '1 month'/i);
    expect(body).toMatch(
      /WHERE id = p_purchase_id AND account_id = p_account_id AND status = 'pending';/i,
    );
    expect(body).not.toMatch(/AND expires_at > now\(\)/i);
    expect(body).toMatch(/RETURN FOUND/i);
  });

  it("claim_ai_reply_quota keeps signature/grants and decouples pack eligibility from purchase period", () => {
    const header = norm(functionHeader(raw, "claim_ai_reply_quota"));
    expect(header).toMatch(/SECURITY DEFINER/i);
    expect(header).toMatch(/SET search_path = public/i);
    expect(header).toMatch(
      /RETURNS TABLE \( allowed boolean, reason text, period date, messages_used integer, messages_limit integer, conversations_used integer, conversations_limit integer, conversation_replies integer, conversation_limit integer, conversation_counted boolean \)/i,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.claim_ai_reply_quota\(uuid, uuid\) TO service_role;/i,
    );
    const body = functionBody(raw, "claim_ai_reply_quota");
    expect(body).toMatch(/FROM ai_addon_purchases p WHERE p\.account_id = p_account_id/i);
    expect(body).toMatch(/p\.status = 'paid'/i);
    expect(body).toMatch(/p\.expires_at > now\(\)/i);
    expect(body).toMatch(/p\.remaining > 0/i);
    expect(body).not.toMatch(/p\.period = v_period/i);
    expect(body).toMatch(
      /ORDER BY p\.expires_at ASC, p\.paid_at ASC NULLS LAST, p\.id ASC LIMIT 1 FOR UPDATE/i,
    );
    expect(body).toMatch(/AND u\.source = 'plan'/i);
    expect(body).toMatch(/u\.period = v_period/i);
    expect(body).toMatch(/v_quota_paused_period <= v_period/i);
  });

  it("release_ai_reply_quota keeps signature/grants and skips refunds for expired packs", () => {
    const header = norm(functionHeader(raw, "release_ai_reply_quota"));
    expect(header).toMatch(/SECURITY DEFINER/i);
    expect(header).toMatch(/SET search_path = public/i);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) FROM PUBLIC, anon, authenticated;/i,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.release_ai_reply_quota\(uuid, uuid, boolean\) TO service_role;/i,
    );
    const body = functionBody(raw, "release_ai_reply_quota");
    expect(body).toMatch(
      /UPDATE ai_addon_purchases SET remaining = LEAST\(quantity, remaining \+ 1\)/i,
    );
    expect(body).toMatch(/AND status = 'paid'/i);
    expect(body).toMatch(/AND expires_at > now\(\)/i);
    expect(body).toMatch(/AND remaining < quantity/i);
    expect(body).not.toMatch(/AND status = 'paid' AND period = v_period/i);
    expect(body).toMatch(
      /DELETE FROM ai_conversation_usage .*RETURNING source, pack_purchase_id INTO v_released_source, v_released_pack_id/i,
    );
  });

  it("verify-schema.sql asserts migration 110 and functional checks cover the new term", () => {
    const verify = readFileSync(
      join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
      "utf8",
    );
    for (const needle of [
      "migration 110 did not apply",
      "expires_at = now() + interval ''1 month''",
      "p.period = v_period",
      "expires_at > now()",
    ]) {
      expect(verify).toContain(needle);
    }
    const checksPath = join(
      repoRoot(),
      "supabase",
      "ci",
      "ai-addon-packs-checks.sql",
    );
    expect(existsSync(checksPath)).toBe(true);
    const checks = readFileSync(checksPath, "utf8");
    for (const needle of [
      "grant expiry must be paid_at + 1 month",
      "previous-period valid pack should be consumed first",
      "expired pack must not be refunded on release",
      "double release must not refund expired pack",
      "ROLLBACK;",
    ]) {
      expect(checks).toContain(needle);
    }
  });
});
