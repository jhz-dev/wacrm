import { describe, expect, it } from "vitest";

import {
  cancelInvoiceDraft,
  canRetryInvoice,
  canTransitionInvoiceStatus,
  createInvoiceDraft,
  getInvoiceWithItems,
  isInvoiceEditableStatus,
  isInvoiceIssuedStatus,
  isInvoiceTerminalStatus,
  updateInvoiceDraft,
  type CreateInvoiceDraftInput,
} from "./invoices";
import {
  createFakeDianDb,
  makeInvoiceRow,
} from "./fake-db.test-helper";

function baseFake() {
  return createFakeDianDb({
    contacts: [
      { id: "contact-1", account_id: "acc-1" },
      { id: "contact-b", account_id: "acc-2" },
    ],
    deals: [
      { id: "deal-1", account_id: "acc-1", contact_id: "contact-1" },
      { id: "deal-b", account_id: "acc-2", contact_id: "contact-b" },
    ],
    conversations: [
      { id: "conv-1", account_id: "acc-1" },
      { id: "conv-b", account_id: "acc-2" },
    ],
    payment_links: [
      { id: "link-1", account_id: "acc-1" },
      { id: "link-b", account_id: "acc-2" },
    ],
  });
}

const BASE_INPUT: CreateInvoiceDraftInput = {
  idempotencyKey: "draft-key-1",
  contactId: "contact-1",
  items: [
    {
      description: "Consultoría",
      quantity: "2.5",
      unitPriceCents: 9999,
      discountCents: 1000,
      taxType: "iva",
      taxRateBp: 1900,
    },
  ],
};

describe("dian/invoices — create draft", () => {
  it("recomputes totals server-side and stores items/event", async () => {
    const fake = baseFake();
    const result = await createInvoiceDraft(
      fake.db,
      "acc-1",
      "user-1",
      BASE_INPUT,
    );
    expect(result.replayed).toBe(false);
    expect(result.invoice.status).toBe("draft");
    expect(result.invoice.currency).toBe("COP");
    expect(result.invoice.account_id).toBe("acc-1");
    expect(result.invoice.contact_id).toBe("contact-1");
    expect(result.invoice.subtotal_cents).toBe(23_998);
    expect(result.invoice.discounts_cents).toBe(1000);
    expect(result.invoice.iva_cents).toBe(4560);
    expect(result.invoice.tax_total_cents).toBe(4560);
    expect(result.invoice.total_cents).toBe(28_558);
    expect(result.invoice.issue_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].gross_cents).toBe(24_998);
    expect(result.items[0].tax_base_cents).toBe(23_998);
    expect(result.items[0].tax_cents).toBe(4560);
    expect(result.items[0].line_total_cents).toBe(28_558);
    expect(result.items[0].quantity_micros).toBe(2_500_000);

    const events = fake.tableRows("dian_events");
    expect(events.some((event) => event.event_type === "draft_created")).toBe(true);
  });

  it("supports decimal string prices, percent rates and withholdings", async () => {
    const fake = baseFake();
    const result = await createInvoiceDraft(fake.db, "acc-1", "user-1", {
      idempotencyKey: "draft-key-2",
      items: [
        {
          description: "Servicio 5%",
          quantity: "2",
          unitPrice: "100.50",
          taxType: "iva",
          taxRatePercent: "5",
        },
      ],
      withholdingRates: { incomeBp: 250 },
    });
    expect(result.items[0].unit_price_cents).toBe(10_050);
    expect(result.items[0].gross_cents).toBe(20_100);
    expect(result.items[0].tax_cents).toBe(1005);
    expect(result.invoice.withholding_income_cents).toBe(503);
    expect(result.invoice.withholding_rates).toEqual({
      incomeBp: 250,
      ivaBp: 0,
      icaBp: 0,
    });
    expect(result.invoice.total_cents).toBe(20_100 + 1005 - 503);
  });

  it("replays idempotency keys without duplicating the invoice", async () => {
    const fake = baseFake();
    const first = await createInvoiceDraft(fake.db, "acc-1", "user-1", BASE_INPUT);
    const replay = await createInvoiceDraft(fake.db, "acc-1", "user-1", {
      ...BASE_INPUT,
      items: [
        {
          description: "Otro item",
          quantity: 1,
          unitPriceCents: 5000,
          taxType: "iva",
          taxRateBp: 1900,
        },
      ],
    });
    expect(replay.replayed).toBe(true);
    expect(replay.invoice.id).toBe(first.invoice.id);
    expect(replay.items).toHaveLength(1);
    expect(replay.items[0].description).toBe("Consultoría");
    expect(fake.tableRows("dian_invoices")).toHaveLength(1);
  });

  it("validates links inside the account and derives contact from a deal", async () => {
    const fake = baseFake();
    const fromDeal = await createInvoiceDraft(fake.db, "acc-1", "user-1", {
      idempotencyKey: "deal-draft",
      dealId: "deal-1",
      conversationId: "conv-1",
      paymentLinkId: "link-1",
      items: [{ description: "Servicio", quantity: 1, unitPriceCents: 10_000 }],
    });
    expect(fromDeal.invoice.contact_id).toBe("contact-1");

    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "cross-contact",
        contactId: "contact-b",
        items: [{ description: "x", quantity: 1, unitPriceCents: 1 }],
      }),
    ).rejects.toMatchObject({ code: "contact_not_found" });

    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "cross-deal",
        dealId: "deal-b",
        items: [{ description: "x", quantity: 1, unitPriceCents: 1 }],
      }),
    ).rejects.toMatchObject({ code: "deal_not_found" });

    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "cross-conv",
        conversationId: "conv-b",
        items: [{ description: "x", quantity: 1, unitPriceCents: 1 }],
      }),
    ).rejects.toMatchObject({ code: "conversation_not_found" });

    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "cross-link",
        paymentLinkId: "link-b",
        items: [{ description: "x", quantity: 1, unitPriceCents: 1 }],
      }),
    ).rejects.toMatchObject({ code: "payment_link_not_found" });
  });

  it("rejects invalid items, keys and unsupported document types", async () => {
    const fake = baseFake();
    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "",
        items: [],
      }),
    ).rejects.toMatchObject({ code: "invalid_idempotency_key" });
    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "empty-items",
        items: [],
      }),
    ).rejects.toMatchObject({ code: "items_required" });
    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "bad-rate",
        items: [
          {
            description: "x",
            quantity: 1,
            unitPriceCents: 100,
            taxType: "iva",
            taxRateBp: 1000,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid_tax_rate" });
    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "bad-qty",
        items: [
          {
            description: "x",
            quantity: 0,
            unitPriceCents: 100,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid_quantity" });
    await expect(
      createInvoiceDraft(fake.db, "acc-1", "user-1", {
        idempotencyKey: "credit",
        documentType: "credit_note",
        items: [{ description: "x", quantity: 1, unitPriceCents: 100 }],
      }),
    ).rejects.toMatchObject({ code: "unsupported_document_type" });
  });
});

describe("dian/invoices — update/cancel/get and state helpers", () => {
  it("updates a draft, replaces items and recalculates totals", async () => {
    const fake = baseFake();
    const created = await createInvoiceDraft(fake.db, "acc-1", "user-1", BASE_INPUT);
    const updated = await updateInvoiceDraft(
      fake.db,
      "acc-1",
      "user-1",
      created.invoice.id,
      {
        notes: "Actualizada",
        items: [
          {
            description: "Servicio actualizado",
            quantity: 1,
            unitPriceCents: 10_000,
            taxType: "iva",
            taxRateBp: 500,
          },
        ],
      },
    );
    expect(updated.invoice.notes).toBe("Actualizada");
    expect(updated.invoice.subtotal_cents).toBe(10_000);
    expect(updated.invoice.iva_cents).toBe(500);
    expect(updated.invoice.total_cents).toBe(10_500);
    expect(updated.items).toHaveLength(1);
    expect(updated.items[0].description).toBe("Servicio actualizado");
    expect(
      fake
        .tableRows("dian_events")
        .some((event) => event.event_type === "draft_updated"),
    ).toBe(true);
  });

  it("rejects editing non-drafts and cross-tenant invoices", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [
        makeInvoiceRow({ id: "inv-accepted", status: "accepted" }),
        makeInvoiceRow({
          id: "inv-b",
          account_id: "acc-2",
          idempotency_key: "b",
        }),
      ],
    });
    await expect(
      updateInvoiceDraft(fake.db, "acc-1", "user-1", "inv-accepted", {
        notes: "x",
      }),
    ).rejects.toMatchObject({ code: "invoice_not_draft" });
    await expect(
      updateInvoiceDraft(fake.db, "acc-1", "user-1", "inv-b", { notes: "x" }),
    ).rejects.toMatchObject({ code: "invoice_not_found" });
    await expect(
      getInvoiceWithItems(fake.db, "acc-1", "inv-b"),
    ).resolves.toBeNull();
  });

  it("cancels drafts only", async () => {
    const fake = baseFake();
    const created = await createInvoiceDraft(fake.db, "acc-1", "user-1", BASE_INPUT);
    const cancelled = await cancelInvoiceDraft(
      fake.db,
      "acc-1",
      "user-1",
      created.invoice.id,
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelled_at).toBeTruthy();
    await expect(
      cancelInvoiceDraft(fake.db, "acc-1", "user-1", created.invoice.id),
    ).rejects.toMatchObject({ code: "invoice_not_draft" });
  });

  it("exposes status predicates and monotonic transition helpers", () => {
    expect(isInvoiceEditableStatus("draft")).toBe(true);
    expect(isInvoiceEditableStatus("queued")).toBe(false);
    expect(isInvoiceIssuedStatus("queued")).toBe(true);
    expect(isInvoiceIssuedStatus("accepted")).toBe(true);
    expect(isInvoiceIssuedStatus("draft")).toBe(false);
    expect(isInvoiceTerminalStatus("accepted")).toBe(true);
    expect(isInvoiceTerminalStatus("rejected")).toBe(true);
    expect(isInvoiceTerminalStatus("cancelled")).toBe(true);
    expect(isInvoiceTerminalStatus("failed")).toBe(false);

    expect(canRetryInvoice({ status: "failed", error_code: "timeout" })).toBe(true);
    expect(
      canRetryInvoice({ status: "failed", error_code: "submission_uncertain" }),
    ).toBe(false);
    expect(
      canRetryInvoice(
        { status: "failed", error_code: "submission_uncertain" },
        { isAdmin: true },
      ),
    ).toBe(true);
    expect(canRetryInvoice({ status: "accepted", error_code: null })).toBe(false);

    expect(canTransitionInvoiceStatus("draft", "queued")).toBe(true);
    expect(canTransitionInvoiceStatus("queued", "accepted")).toBe(true);
    expect(canTransitionInvoiceStatus("accepted", "submitted")).toBe(false);
    expect(canTransitionInvoiceStatus("accepted", "accepted")).toBe(true);
    expect(canTransitionInvoiceStatus("cancelled", "draft")).toBe(false);
  });
});
