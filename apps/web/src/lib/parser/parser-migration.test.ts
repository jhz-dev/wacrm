import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migration = readFileSync(
  join(repoRoot(), "supabase", "migrations", "101_parser_core.sql"),
  "utf8",
);
const verifySchema = readFileSync(
  join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
  "utf8",
);
const parserChecks = readFileSync(
  join(repoRoot(), "supabase", "ci", "parser-checks.sql"),
  "utf8",
);

describe("101_parser_core.sql", () => {
  it("creates the three parser tables with idempotent DDL and no destructive changes", () => {
    for (const table of [
      "parser_documents",
      "parser_document_lines",
      "parser_exports",
    ]) {
      expect(migration).toMatch(
        new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}`, "i"),
      );
    }
    expect(migration).not.toMatch(/DROP\s+TABLE/i);
    expect(migration).not.toMatch(/DROP\s+COLUMN/i);
    expect(migration).not.toMatch(/ALTER\s+TABLE\s+public\.(?!parser_)/i);
  });

  it("defines expected constraints, indexes and status/kind checks", () => {
    for (const fragment of [
      "queued",
      "processing",
      "parsed",
      "needs_review",
      "approved",
      "exported",
      "failed",
      "web_upload",
      "whatsapp_media",
      "llm_text",
      "llm_vision",
    ]) {
      expect(migration).toContain(fragment);
    }
    expect(migration).toContain("uq_parser_documents_account_cufe");
    expect(migration).toContain("uq_parser_documents_account_message");
    expect(migration).toContain("idx_parser_documents_queue");
    expect(migration).toContain("idx_parser_documents_account_sha256");
    expect(migration).toContain("idx_parser_document_lines_account_doc");
    expect(migration).toContain("idx_parser_exports_account_created");
  });

  it("enables RLS with member SELECT policies and service-role-only writes", () => {
    for (const table of [
      "parser_documents",
      "parser_document_lines",
      "parser_exports",
    ]) {
      expect(migration).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
      expect(migration).toContain(`${table}_select`);
    }
    expect(migration).toContain("is_account_member(account_id)");
    for (const table of [
      "parser_documents",
      "parser_document_lines",
      "parser_exports",
    ]) {
      expect(migration).toContain(
        `REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated`,
      );
      expect(migration).toContain(
        `GRANT SELECT ON TABLE public.${table} TO authenticated`,
      );
      expect(migration).toContain(
        `GRANT ALL ON TABLE public.${table} TO service_role`,
      );
    }
    const writePolicies = migration.match(/CREATE POLICY[^;]+FOR\s+(INSERT|UPDATE|DELETE|ALL)/gi);
    expect(writePolicies).toBeNull();
  });

  it("creates the private parser-documents bucket without client policies", () => {
    expect(migration).toContain("'parser-documents'");
    expect(migration).toContain("FALSE");
    expect(migration).toContain("20971520");
    expect(migration).toContain("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(migration).not.toMatch(/CREATE POLICY[\s\S]{0,200}storage\.objects/i);
  });

  it("creates the queue RPCs with SKIP LOCKED/lease and service_role-only grants", () => {
    expect(migration).toContain("FUNCTION public.parser_claim_document");
    expect(migration).toContain("FUNCTION public.parser_reap_expired_leases");
    expect(migration).toContain("FOR UPDATE SKIP LOCKED");
    expect(migration).toContain("lease_until");
    expect(migration).toContain("attempts = d.attempts + 1");
    expect(migration).toContain("error_code = 'lease_expired'");
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION public.parser_claim_document(text, integer) FROM PUBLIC, anon, authenticated",
    );
    expect(migration).toContain(
      "GRANT EXECUTE ON FUNCTION public.parser_claim_document(text, integer) TO service_role",
    );
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION public.parser_reap_expired_leases(integer) FROM PUBLIC, anon, authenticated",
    );
    expect(migration).toContain(
      "GRANT EXECUTE ON FUNCTION public.parser_reap_expired_leases(integer) TO service_role",
    );
  });

  it("redeclares redeem_invitation guarding the parser tables", () => {
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.redeem_invitation(");
    for (const table of [
      "parser_documents",
      "parser_document_lines",
      "parser_exports",
    ]) {
      expect(migration).toMatch(
        new RegExp(
          `UNION ALL SELECT 1 FROM ${table} WHERE account_id = v_old_account_id`,
          "i",
        ),
      );
    }
    expect(migration).toContain("ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres");
  });

  it("includes parser assertions in verify-schema and functional checks", () => {
    expect(verifySchema).toContain("parser_documents");
    expect(verifySchema).toContain("parser_claim_document(text,integer)");
    expect(verifySchema).toContain("parser_reap_expired_leases(integer)");
    expect(verifySchema).toContain("parser-documents");
    expect(verifySchema).toContain("redeem_invitation data-guard is missing a parser table");
    expect(parserChecks).toContain("BEGIN;");
    expect(parserChecks).toContain("ROLLBACK;");
    expect(parserChecks).toContain("parser_claim_document");
    expect(parserChecks).toContain("parser_reap_expired_leases");
  });
});
