/**
 * Verificación estática de 104_crm_qualification (misma convención que
 * 082_lead_qualification_unique.test.ts: la suite corre sin DB viva y
 * parsea la migración como texto). Fija:
 *  - columnas estructuradas + CHECKs en deals,
 *  - tabla lead_qualifications con RLS member SELECT, writes service_role,
 *    same-account trigger e índices,
 *  - seed_key + unique partial indexes para el pipeline/stages default
 *    server-side race-safe,
 *  - redeem_invitation guard y asserts en verify-schema/tenant-write.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migration = readFileSync(
  join(repoRoot(), "supabase", "migrations", "104_crm_qualification.sql"),
  "utf8",
);
const verifySchema = readFileSync(
  join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
  "utf8",
);
const tenantChecks = readFileSync(
  join(repoRoot(), "supabase", "ci", "tenant-write-checks.sql"),
  "utf8",
);

describe("104_crm_qualification — deals structured fields", () => {
  it("adds lead_score / lead_temperature / ai_qualified_at idempotently", () => {
    expect(migration).toMatch(
      /ALTER TABLE public\.deals\s+ADD COLUMN IF NOT EXISTS lead_score integer,\s+ADD COLUMN IF NOT EXISTS lead_temperature text,\s+ADD COLUMN IF NOT EXISTS ai_qualified_at timestamptz/,
    );
  });

  it("adds guarded CHECK constraints for 0-100 score and temperature enum", () => {
    expect(migration).toContain("deals_lead_score_range_check");
    expect(migration).toMatch(/lead_score >= 0 AND lead_score <= 100/);
    expect(migration).toContain("deals_lead_temperature_check");
    expect(migration).toMatch(
      /lead_temperature IN \('lead_caliente', 'lead_tibio', 'lead_frio'\)/,
    );
  });

  it("creates the lead temperature lookup index", () => {
    expect(migration).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_deals_account_lead_temperature\s+ON public\.deals \(account_id, lead_temperature\)\s+WHERE lead_temperature IS NOT NULL/,
    );
  });
});

describe("104_crm_qualification — lead_qualifications history", () => {
  it("creates the account-scoped history table with checks", () => {
    expect(migration).toMatch(
      /CREATE TABLE IF NOT EXISTS public\.lead_qualifications/,
    );
    expect(migration).toMatch(/account_id\s+uuid NOT NULL REFERENCES accounts\(id\) ON DELETE CASCADE/);
    expect(migration).toMatch(/contact_id\s+uuid NOT NULL REFERENCES contacts\(id\) ON DELETE CASCADE/);
    expect(migration).toMatch(/deal_id\s+uuid REFERENCES deals\(id\) ON DELETE SET NULL/);
    expect(migration).toMatch(/conversation_id uuid REFERENCES conversations\(id\) ON DELETE SET NULL/);
    expect(migration).toMatch(/score\s+integer NOT NULL CHECK \(score >= 0 AND score <= 100\)/);
    expect(migration).toMatch(
      /temperature\s+text NOT NULL\s+CHECK \(temperature IN \('lead_caliente', 'lead_tibio', 'lead_frio'\)\)/,
    );
    expect(migration).toMatch(
      /suggestion\s+text NOT NULL\s+CHECK \(suggestion IN \('crear_deal', 'actualizar_deal', 'tag'\)\)/,
    );
  });

  it("enables RLS with member SELECT only and service_role writes", () => {
    expect(migration).toContain(
      "ALTER TABLE public.lead_qualifications ENABLE ROW LEVEL SECURITY",
    );
    expect(migration).toContain("CREATE POLICY lead_qualifications_select");
    expect(migration).toContain(
      "FOR SELECT USING (is_account_member(account_id))",
    );
    expect(migration).toContain(
      "REVOKE ALL ON TABLE public.lead_qualifications FROM PUBLIC, anon, authenticated",
    );
    expect(migration).toContain(
      "GRANT SELECT ON TABLE public.lead_qualifications TO authenticated",
    );
    expect(migration).toContain(
      "GRANT ALL ON TABLE public.lead_qualifications TO service_role",
    );
    expect(migration).not.toMatch(
      /CREATE POLICY[^;]+ON public\.lead_qualifications[^;]+FOR\s+(INSERT|UPDATE|DELETE|ALL)/i,
    );
  });

  it("installs same-account trigger and indexes", () => {
    expect(migration).toContain(
      "CREATE OR REPLACE FUNCTION public.lead_qualifications_enforce_same_account()",
    );
    expect(migration).toContain(
      "CREATE TRIGGER lead_qualifications_same_account",
    );
    for (const index of [
      "idx_lead_qualifications_account_contact_created",
      "idx_lead_qualifications_account_created",
      "idx_lead_qualifications_deal",
    ]) {
      expect(migration).toContain(index);
    }
  });
});

describe("104_crm_qualification — race-safe default pipeline seed", () => {
  it("adds seed_key columns and partial unique indexes", () => {
    expect(migration).toMatch(
      /ALTER TABLE public\.pipelines\s+ADD COLUMN IF NOT EXISTS seed_key text/,
    );
    expect(migration).toMatch(
      /ALTER TABLE public\.pipeline_stages\s+ADD COLUMN IF NOT EXISTS seed_key text/,
    );
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_pipelines_account_seed_key\s+ON public\.pipelines \(account_id, seed_key\)\s+WHERE seed_key IS NOT NULL/,
    );
    expect(migration).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_pipeline_stages_seed_key\s+ON public\.pipeline_stages \(pipeline_id, seed_key\)\s+WHERE seed_key IS NOT NULL/,
    );
  });
});

describe("104_crm_qualification — redeem guard and CI assertions", () => {
  it("redeclares redeem_invitation guarding lead_qualifications", () => {
    expect(migration).toContain(
      "CREATE OR REPLACE FUNCTION public.redeem_invitation(",
    );
    expect(migration).toMatch(
      /UNION ALL SELECT 1 FROM lead_qualifications WHERE account_id = v_old_account_id/i,
    );
    expect(migration).toContain(
      "ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres",
    );
  });

  it("asserts tables, grants, constraints and guard in verify-schema", () => {
    expect(verifySchema).toContain("migration 104 did not apply");
    expect(verifySchema).toContain("lead_qualifications");
    expect(verifySchema).toContain("deals_lead_score_range_check");
    expect(verifySchema).toContain("uq_pipelines_account_seed_key");
    expect(verifySchema).toContain(
      "redeem_invitation data-guard is missing lead_qualifications",
    );
  });

  it("exercises RLS isolation, same-account trigger and CHECKs in tenant checks", () => {
    expect(tenantChecks).toContain("lead_qualifications");
    expect(tenantChecks).toContain("account B saw");
    expect(tenantChecks).toContain("cross-tenant lead qualification was inserted");
    expect(tenantChecks).toContain("deal lead_score above 100 was accepted");
    expect(tenantChecks).toContain("invalid deal lead_temperature was accepted");
  });
});
