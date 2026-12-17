/**
 * Verificación estática de 105_collections_hardening:
 *  - columnas expires_at/cancelled_at idempotentes + default 30 días,
 *  - backfill de links open con created_at + 30 días,
 *  - índices de lifecycle/deal,
 *  - notifications_type_check extendido con payment_link_late_paid
 *    preservando todos los tipos de 103,
 *  - sin tablas nuevas (redeem_invitation guard no cambia),
 *  - asserts en verify-schema y tenant-write.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migration = readFileSync(
  join(repoRoot(), "supabase", "migrations", "105_collections_hardening.sql"),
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

describe("105_collections_hardening — ordering & columns", () => {
  it("es la migración siguiente a 104", () => {
    const names = readdirSync(join(repoRoot(), "supabase", "migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort();
    const idx = names.indexOf("105_collections_hardening.sql");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(names[idx - 1]).toMatch(/^104_/);
  });

  it("agrega expires_at y cancelled_at TIMESTAMPTZ con IF NOT EXISTS", () => {
    expect(migration).toMatch(
      /ALTER TABLE public\.payment_links\s+ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;/,
    );
    expect(migration).toMatch(
      /ALTER TABLE public\.payment_links\s+ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;/,
    );
  });

  it("default de expires_at = now() + 30 days y backfill de open links", () => {
    expect(migration).toMatch(
      /ALTER TABLE public\.payment_links\s+ALTER COLUMN expires_at SET DEFAULT \(now\(\) \+ interval '30 days'\);/,
    );
    expect(migration).toMatch(
      /UPDATE public\.payment_links\s+SET expires_at = created_at \+ interval '30 days'\s+WHERE status = 'open'\s+AND expires_at IS NULL;/,
    );
  });

  it("crea los índices de lifecycle/deal con IF NOT EXISTS", () => {
    expect(migration).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_payment_links_account_status_expires\s+ON public\.payment_links \(account_id, status, expires_at\);/,
    );
    expect(migration).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_payment_links_deal_status\s+ON public\.payment_links \(account_id, deal_id, status\)\s+WHERE deal_id IS NOT NULL;/,
    );
  });

  it("no crea tablas nuevas (redeem_invitation guard unchanged)", () => {
    expect(migration).not.toMatch(/CREATE TABLE/i);
  });
});

describe("105_collections_hardening — notifications type", () => {
  it("extiende notifications_type_check preservando los tipos previos y agregando payment_link_late_paid", () => {
    const norm = migration.replace(/\s+/g, " ");
    expect(norm).toMatch(/DROP CONSTRAINT IF EXISTS notifications_type_check/);
    expect(norm).toMatch(/ADD CONSTRAINT notifications_type_check CHECK/);
    for (const type of [
      "conversation_assigned",
      "billing_trial_ended",
      "billing_payment_failed",
      "billing_renewal_paid",
      "payment_link_paid",
      "billing_trial_reminder",
      "ai_quota_exhausted",
      "conversation_quota_exhausted",
      "scheduling_deposit_paid",
      "scheduling_deposit_late",
      "dian_invoice_accepted",
      "dian_invoice_rejected",
      "dian_invoice_failed",
      "dian_invoice_uncertain",
      "payment_link_late_paid",
    ]) {
      expect(migration).toContain(`'${type}'`);
    }
  });
});

describe("105_collections_hardening — CI assertions", () => {
  it("verify-schema afirma columnas, default, índices y notification type", () => {
    expect(verifySchema).toContain("migration 105 did not apply");
    expect(verifySchema).toContain(
      "payment_links lifecycle columns are missing — migration 105 did not apply",
    );
    expect(verifySchema).toContain(
      "payment_links.expires_at default is missing — migration 105 did not apply",
    );
    expect(verifySchema).toContain("idx_payment_links_account_status_expires");
    expect(verifySchema).toContain("idx_payment_links_deal_status");
    expect(verifySchema).toContain(
      "notifications type check lacks payment_link_late_paid — migration 105 did not apply",
    );
  });

  it("tenant checks verifican default de expires_at y que B no cancela el link de A", () => {
    expect(tenantChecks).toContain("payment_links.expires_at default is missing");
    expect(tenantChecks).toContain("account B cancelled account A payment link");
    expect(tenantChecks).toContain("cross-tenant payment link status changed");
  });
});
