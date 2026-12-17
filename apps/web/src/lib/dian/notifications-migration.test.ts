import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migration = readFileSync(
  join(repoRoot(), "supabase", "migrations", "103_dian_notification_types.sql"),
  "utf8",
);
const verifySchema = readFileSync(
  join(repoRoot(), "supabase", "ci", "verify-schema.sql"),
  "utf8",
);

describe("103_dian_notification_types.sql", () => {
  it("expands the notifications CHECK preserving all previous types", () => {
    expect(migration).toMatch(/DROP CONSTRAINT IF EXISTS notifications_type_check/i);
    expect(migration).toMatch(/ADD CONSTRAINT notifications_type_check/i);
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
    ]) {
      expect(migration).toContain(`'${type}'`);
    }
  });

  it("is expand-only and asserted in verify-schema.sql", () => {
    expect(migration).not.toMatch(/DROP\s+TABLE/i);
    expect(migration).not.toMatch(/DROP\s+COLUMN/i);
    expect(migration).not.toMatch(/DELETE\s+FROM/i);
    expect(verifySchema).toContain("migration 103 did not apply");
    expect(verifySchema).toContain("dian_invoice_accepted");
    expect(verifySchema).toContain("dian_invoice_uncertain");
  });
});
