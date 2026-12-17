import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migration = readFileSync(
  join(repoRoot(), "supabase", "migrations", "102_dian_core.sql"),
  "utf8",
);
const verifySchema = readFileSync(
  join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
  "utf8",
);
const dianChecks = readFileSync(
  join(repoRoot(), "supabase", "ci", "dian-checks.sql"),
  "utf8",
);

const DIAN_TABLES = [
  "dian_configs",
  "dian_contact_profiles",
  "dian_invoices",
  "dian_invoice_items",
  "dian_events",
  "dian_outbox",
];

describe("102_dian_core.sql — schema and security", () => {
  it("creates the six DIAN tables idempotently with no destructive changes", () => {
    for (const table of DIAN_TABLES) {
      expect(migration).toMatch(
        new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}`, "i"),
      );
    }
    expect(migration).not.toMatch(/DROP\s+TABLE/i);
    expect(migration).not.toMatch(/DROP\s+COLUMN/i);
    expect(migration).not.toMatch(/ALTER\s+TABLE\s+public\.(?!dian_)/i);
  });

  it("defines expected statuses, job types, currency and arithmetic checks", () => {
    for (const fragment of [
      "'matias'",
      "'gravamenex'",
      "'alanube'",
      "'test'",
      "'prod'",
      "'validated'",
      "'ready'",
      "'suspended'",
      "'queued'",
      "'submitted'",
      "'accepted'",
      "'rejected'",
      "'cancelled'",
      "'failed'",
      "'credit_note'",
      "'iva'",
      "'inc'",
      "'ica'",
      "'exempt'",
      "'excluded'",
      "'issue_invoice'",
      "'issue_credit_note'",
      "'fetch_documents'",
      "'refresh_status'",
      "'reconcile_uncertain'",
      "CHECK (currency = 'COP')",
      "dian_invoices_total_check",
      "dian_invoices_tax_total_check",
      "dian_invoices_withholding_total_check",
      "dian_invoice_items_tax_base_check",
      "dian_invoice_items_line_total_check",
      "dian_invoice_items_exempt_rate_check",
      "uq_dian_invoices_account_idempotency",
      "uq_dian_invoices_account_number",
      "uq_dian_invoices_provider_doc",
      "uq_dian_events_provider_event",
      "uq_dian_outbox_dedupe",
      "uq_dian_configs_provider_ref",
      "retention_until",
      "interval '5 years'",
    ]) {
      expect(migration).toContain(fragment);
    }
  });

  it("enables RLS with member SELECT policies and service-role-only writes", () => {
    for (const table of DIAN_TABLES) {
      expect(migration).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`,
      );
    }
    for (const table of [
      "dian_configs",
      "dian_contact_profiles",
      "dian_invoices",
      "dian_invoice_items",
      "dian_events",
    ]) {
      expect(migration).toContain(`${table}_select`);
    }
    expect(migration).toContain("is_account_member(account_id)");
    for (const table of DIAN_TABLES) {
      expect(migration).toContain(
        `REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated`,
      );
      expect(migration).toContain(
        `GRANT ALL ON TABLE public.${table} TO service_role`,
      );
    }
    for (const table of [
      "dian_contact_profiles",
      "dian_invoices",
      "dian_invoice_items",
      "dian_events",
    ]) {
      expect(migration).toContain(
        `GRANT SELECT ON TABLE public.${table} TO authenticated`,
      );
    }
    // Outbox stays internal: no authenticated grant.
    expect(migration).not.toMatch(
      /GRANT SELECT ON TABLE public\.dian_outbox TO authenticated/i,
    );
    const writePolicies = migration.match(
      /CREATE POLICY[^;]+FOR\s+(INSERT|UPDATE|DELETE|ALL)/gi,
    );
    expect(writePolicies).toBeNull();
  });

  it("uses column-level grants on dian_configs excluding all secret columns", () => {
    const grantMatch = migration.match(
      /GRANT SELECT \(([\s\S]*?)\) ON TABLE public\.dian_configs TO authenticated/i,
    );
    expect(grantMatch).not.toBeNull();
    const grantColumns = grantMatch?.[1] ?? "";
    for (const secretColumn of [
      "provider_token_enc",
      "provider_webhook_secret_enc",
      "software_pin_enc",
      "certificate_enc",
      "certificate_password_enc",
    ]) {
      expect(grantColumns).not.toContain(secretColumn);
      expect(migration).toContain(secretColumn);
    }
    expect(grantColumns).toContain("status");
    expect(grantColumns).toContain("certificate_expires_at");
  });

  it("creates the private dian-documents bucket without client policies", () => {
    expect(migration).toContain("'dian-documents'");
    expect(migration).toContain("FALSE");
    expect(migration).toContain("10485760");
    expect(migration).toContain("'application/xml', 'text/xml', 'application/pdf'");
    expect(migration).not.toMatch(
      /CREATE POLICY[\s\S]{0,200}storage\.objects/i,
    );
  });

  it("creates same-account/updated_at triggers and accepted-invoice metering", () => {
    for (const table of [
      "dian_configs",
      "dian_contact_profiles",
      "dian_invoices",
      "dian_outbox",
    ]) {
      expect(migration).toContain(
        `CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.${table}`,
      );
    }
    for (const trigger of [
      "dian_contact_profiles_same_account",
      "dian_invoice_items_same_account",
      "dian_events_same_account",
      "dian_outbox_same_account",
      "dian_invoices_meter_accepted",
    ]) {
      expect(migration).toContain(trigger);
    }
    expect(migration).toContain("dian_meter_accepted_invoice");
    expect(migration).toContain("public.increment_usage(NEW.account_id, 'invoices_dian'::public.billing_metric, 1)");
    expect(migration).toContain("NEW.document_type = 'invoice'");
    expect(migration).toContain("EXCEPTION WHEN OTHERS THEN");
  });

  it("creates queue/confirm RPCs with SKIP LOCKED/lease and service_role grants", () => {
    expect(migration).toContain(
      "FUNCTION public.dian_claim_outbox_job(\n  p_worker text,\n  p_lease_seconds integer DEFAULT 120\n)",
    );
    expect(migration).toContain(
      "FUNCTION public.dian_reap_expired_outbox(\n  p_max_attempts integer DEFAULT 5\n)",
    );
    expect(migration).toContain("FUNCTION public.dian_confirm_invoice(");
    expect(migration).toContain("FOR UPDATE SKIP LOCKED");
    expect(migration).toContain("lease_until");
    expect(migration).toContain("attempts = o.attempts + 1");
    expect(migration).toContain("last_error_code = 'lease_expired'");
    expect(migration).toContain("ON CONFLICT (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING");
    expect(migration).toContain("'issue:' || p_invoice_id::text");
    for (const signature of [
      "dian_claim_outbox_job(text, integer)",
      "dian_reap_expired_outbox(integer)",
      "dian_confirm_invoice(uuid, uuid, uuid, text, text)",
    ]) {
      expect(migration).toContain(
        `REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC, anon, authenticated`,
      );
      expect(migration).toContain(
        `GRANT EXECUTE ON FUNCTION public.${signature} TO service_role`,
      );
    }
  });

  it("redeclares redeem_invitation guarding all six DIAN tables", () => {
    expect(migration).toContain(
      "CREATE OR REPLACE FUNCTION public.redeem_invitation(",
    );
    for (const table of DIAN_TABLES) {
      expect(migration).toMatch(
        new RegExp(
          `UNION ALL SELECT 1 FROM ${table} WHERE account_id = v_old_account_id`,
          "i",
        ),
      );
    }
    expect(migration).toContain(
      "ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres",
    );
  });

  it("includes DIAN assertions in verify-schema and functional checks", () => {
    expect(verifySchema).toContain("dian_configs");
    expect(verifySchema).toContain("provider_token_enc");
    expect(verifySchema).toContain("dian_claim_outbox_job(text,integer)");
    expect(verifySchema).toContain("dian_reap_expired_outbox(integer)");
    expect(verifySchema).toContain("dian_confirm_invoice(uuid,uuid,uuid,text,text)");
    expect(verifySchema).toContain("dian-documents");
    expect(verifySchema).toContain("redeem_invitation data-guard is missing a dian table");
    expect(dianChecks).toContain("BEGIN;");
    expect(dianChecks).toContain("ROLLBACK;");
    expect(dianChecks).toContain("dian_claim_outbox_job");
    expect(dianChecks).toContain("dian_reap_expired_outbox");
    expect(dianChecks).toContain("dian_confirm_invoice");
    expect(dianChecks).toContain("invoices_dian");
    expect(dianChecks).toContain("dian-documents");
    expect(dianChecks).toContain("provider_token_enc");
  });
});
