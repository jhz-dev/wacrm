import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDianDb } from "./fake-db.test-helper";
import { DIAN_NOTIFICATION_TYPES, notifyDianInvoiceEvent } from "./notifications";

const ACC = "acc-1";
const INVOICE_ID = "inv-1";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("dian/notifications", () => {
  it("notifies owner and admin profiles without leaking secrets or full PII", async () => {
    const fake = createFakeDianDb({
      profiles: [
        { user_id: "owner-1", account_id: ACC, account_role: "owner" },
        { user_id: "admin-1", account_id: ACC, account_role: "admin" },
        { user_id: "agent-1", account_id: ACC, account_role: "agent" },
      ],
    });
    const ok = await notifyDianInvoiceEvent(fake.db, {
      accountId: ACC,
      invoiceId: INVOICE_ID,
      event: "rejected",
      prefix: "FE",
      number: 42,
      reason: "NIT inválido\ncon salto",
    });
    expect(ok).toBe(true);
    const rows = fake.tableRows("notifications");
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.user_id).sort()).toEqual(["admin-1", "owner-1"]);
    expect(rows[0]).toMatchObject({
      account_id: ACC,
      type: DIAN_NOTIFICATION_TYPES.rejected,
    });
    expect(String(rows[0].body)).toContain("FE-42");
    expect(String(rows[0].body)).toContain(`/facturacion/${INVOICE_ID}`);
    expect(String(rows[0].body)).not.toContain("\n");
  });

  it("falls back to the account owner when no admin profile rows exist", async () => {
    const fake = createFakeDianDb({
      accounts: [{ id: ACC, owner_user_id: "owner-9" }],
    });
    const ok = await notifyDianInvoiceEvent(fake.db, {
      accountId: ACC,
      invoiceId: INVOICE_ID,
      event: "accepted",
    });
    expect(ok).toBe(true);
    expect(fake.tableRows("notifications")[0]).toMatchObject({
      user_id: "owner-9",
      type: "dian_invoice_accepted",
    });
  });

  it("is best-effort: insert failures return false and never throw", async () => {
    const fake = createFakeDianDb({
      accounts: [{ id: ACC, owner_user_id: "owner-9" }],
      insertError: { message: "db down" },
    });
    await expect(
      notifyDianInvoiceEvent(fake.db, {
        accountId: ACC,
        invoiceId: INVOICE_ID,
        event: "submission_uncertain",
      }),
    ).resolves.toBe(false);
  });

  it("maps all four event types to migrated notification types", () => {
    expect(Object.values(DIAN_NOTIFICATION_TYPES).sort()).toEqual([
      "dian_invoice_accepted",
      "dian_invoice_failed",
      "dian_invoice_rejected",
      "dian_invoice_uncertain",
    ]);
  });
});
