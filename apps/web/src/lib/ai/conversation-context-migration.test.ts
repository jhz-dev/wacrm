/**
 * Static verification of 117_conversation_order_context.sql (same
 * convention as the other migration tests: no live DB needed).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migration = readFileSync(
  join(repoRoot(), "supabase", "migrations", "117_conversation_order_context.sql"),
  "utf8",
);
const verifySchema = readFileSync(
  join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
  "utf8",
);

describe("117_conversation_order_context", () => {
  it("adds the conversation order-context cache columns idempotently", () => {
    for (const column of [
      "ai_order_context jsonb",
      "ai_order_context_message_id uuid",
      "ai_order_context_at timestamptz",
      "ai_order_context_version integer NOT NULL DEFAULT 1",
    ]) {
      expect(migration).toMatch(
        new RegExp(
          `ALTER TABLE public\\.conversations[\\s\\S]*ADD COLUMN IF NOT EXISTS ${column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
        ),
      );
    }
  });

  it("adds lead_qualifications.context jsonb", () => {
    expect(migration).toMatch(
      /ALTER TABLE public\.lead_qualifications\s+ADD COLUMN IF NOT EXISTS context jsonb;/,
    );
  });

  it("widens ai_usage_log.mode to include template_prefill", () => {
    expect(migration).toContain(
      "DROP CONSTRAINT IF EXISTS ai_usage_log_mode_check",
    );
    expect(migration).toMatch(
      /CHECK \(mode IN \('auto_reply', 'draft', 'template_prefill'\)\)/,
    );
  });

  it("does not add new tables or weaken RLS", () => {
    expect(migration).not.toMatch(/CREATE TABLE/i);
    expect(migration).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
    expect(migration).not.toMatch(/CREATE POLICY/i);
  });

  it("asserts the migration in verify-schema", () => {
    expect(verifySchema).toContain("migration 117 did not apply");
    expect(verifySchema).toContain("ai_order_context_message_id");
    expect(verifySchema).toContain("template_prefill");
  });
});
