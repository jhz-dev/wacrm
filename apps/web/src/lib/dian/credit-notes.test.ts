import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";
import { encryptSecret } from "./credentials";
import { FakeDianProvider } from "./provider/fake";
import { handleDianWebhook } from "./webhook";
import { processDianJob } from "./worker";
import {
  confirmInvoiceAndQueue,
  createCreditNoteDraft,
  getInvoiceWithItems,
} from "./invoices";
import {
  createFakeDianDb,
  makeConfigRow,
  makeInvoiceItemRow,
  makeInvoiceRow,
  makeProfileRow,
} from "./fake-db.test-helper";
import type { DianInvoiceRow, DianOutboxRow } from "./types";

const ACC = "acc-1";
const OTHER = "acc-2";
const ORIGINAL_ID = "11111111-1111-4111-8111-111111111111";
const CONTACT_ID = "22222222-2222-4222-8222-222222222222";
const CUFE = "a".repeat(96);

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  __setFeatureFlagForTests("dian_enabled", true);
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
});

function originalInvoice(
  overrides: Partial<DianInvoiceRow> = {},
): DianInvoiceRow {
  return makeInvoiceRow({
    id: ORIGINAL_ID,
    account_id: ACC,
    document_type: "invoice",
    status: "accepted",
    contact_id: CONTACT_ID,
    prefix: "FE",
    number: 7,
    cufe: CUFE,
    accepted_at: "2026-12-15T10:00:00.000Z",
    subtotal_cents: 10_000,
    discounts_cents: 0,
    iva_cents: 1_900,
    tax_total_cents: 1_900,
    withholding_rates: { incomeBp: 0, ivaBp: 0, icaBp: 0 },
    total_cents: 11_900,
    ...overrides,
  });
}

function item(overrides: Record<string, unknown> = {}) {
  return makeInvoiceItemRow({
    id: "orig-item",
    account_id: ACC,
    invoice_id: ORIGINAL_ID,
    line_number: 1,
    description: "Servicio",
    quantity_micros: 1_000_000,
    unit_price_cents: 10_000,
    gross_cents: 10_000,
    discount_cents: 0,
    tax_base_cents: 10_000,
    tax_type: "iva",
    tax_rate_bp: 1900,
    tax_cents: 1900,
    line_total_cents: 11_900,
    ...overrides,
  });
}

function setup(invoiceOverrides: Partial<DianInvoiceRow> = {}) {
  return createFakeDianDb({
    accounts: [{ id: ACC, owner_user_id: "owner-1" }],
    contacts: [{ id: CONTACT_ID, account_id: ACC, name: "Cliente Test" }],
    dian_configs: [
      makeConfigRow({
        id: "cfg-1",
        account_id: ACC,
        status: "validated",
        environment: "test",
        legal_name: "Emisor Test SAS",
        organization_type: "1",
        document_type_issuer: "31",
        nit: "900123456",
        dv: "8",
        tax_level_code: "48",
        tax_responsibilities: ["O-13"],
        municipality_code: "11001",
        address: "Calle 1 # 2-3",
        email: "emisor@example.test",
        prefix: "FE",
        range_from: 1,
        range_to: 1000,
        provider_token_enc: encryptSecret("synthetic-token"),
      }),
    ],
    dian_contact_profiles: [
      makeProfileRow({ account_id: ACC, contact_id: CONTACT_ID }),
    ],
    dian_invoices: [originalInvoice(invoiceOverrides)],
    dian_invoice_items: [item()],
  });
}

describe("dian/credit notes — draft creation", () => {
  it("creates a full credit note draft copying items/reference server-side", async () => {
    const fake = setup();
    const result = await createCreditNoteDraft(
      fake.db,
      ACC,
      "user-1",
      ORIGINAL_ID,
      {
        reason: "  Devolución total  ",
        idempotencyKey: "cn-key-1",
      },
    );
    expect(result.replayed).toBe(false);
    expect(result.invoice).toMatchObject({
      account_id: ACC,
      document_type: "credit_note",
      status: "draft",
      contact_id: CONTACT_ID,
      referred_invoice_id: ORIGINAL_ID,
      referred_cufe: CUFE,
      credit_note_reason: "Devolución total",
      total_cents: 11_900,
      subtotal_cents: 10_000,
      iva_cents: 1_900,
      idempotency_key: "cn-key-1",
    });
    expect(result.invoice.id).not.toBe(ORIGINAL_ID);
    expect(result.invoice.cufe).toBeNull();
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      invoice_id: result.invoice.id,
      description: "Servicio",
      line_total_cents: 11_900,
    });
    const event = fake
      .tableRows("dian_events")
      .find((row) => row.invoice_id === result.invoice.id);
    expect(event).toMatchObject({ event_type: "draft_created" });
  });

  it("supports a partial credit note with a lower server-calculated total", async () => {
    const fake = setup();
    const result = await createCreditNoteDraft(
      fake.db,
      ACC,
      "user-1",
      ORIGINAL_ID,
      {
        reason: "Ajuste parcial",
        items: [
          {
            description: "Servicio parcial",
            quantity: 1,
            unitPriceCents: 5_000,
            taxType: "iva",
            taxRateBp: 1900,
          },
        ],
        idempotencyKey: "cn-partial",
      },
    );
    expect(result.invoice.subtotal_cents).toBe(5_000);
    expect(result.invoice.iva_cents).toBe(950);
    expect(result.invoice.total_cents).toBe(5_950);
  });

  it("replays idempotency keys and rejects duplicated documents", async () => {
    const fake = setup();
    const first = await createCreditNoteDraft(
      fake.db,
      ACC,
      "user-1",
      ORIGINAL_ID,
      { reason: "Devolución", idempotencyKey: "cn-replay" },
    );
    const replay = await createCreditNoteDraft(
      fake.db,
      ACC,
      "user-1",
      ORIGINAL_ID,
      { reason: "Otro motivo", idempotencyKey: "cn-replay" },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.invoice.id).toBe(first.invoice.id);
    expect(fake.tableRows("dian_invoices")).toHaveLength(2);
  });

  it("requires an accepted invoice of type invoice and validates reason/amounts", async () => {
    for (const status of ["draft", "queued", "rejected", "failed", "cancelled"] as const) {
      const fake = setup({ status });
      await expect(
        createCreditNoteDraft(fake.db, ACC, "user-1", ORIGINAL_ID, {
          reason: "x",
          idempotencyKey: `cn-${status}`,
        }),
      ).rejects.toMatchObject({ code: "credit_note_requires_accepted_invoice" });
    }

    const creditAsOriginal = setup({ document_type: "credit_note" });
    await expect(
      createCreditNoteDraft(
        creditAsOriginal.db,
        ACC,
        "user-1",
        ORIGINAL_ID,
        { reason: "x", idempotencyKey: "cn-from-cn" },
      ),
    ).rejects.toMatchObject({ code: "credit_note_requires_accepted_invoice" });

    const cross = setup();
    await expect(
      createCreditNoteDraft(cross.db, OTHER, "user-1", ORIGINAL_ID, {
        reason: "x",
        idempotencyKey: "cn-cross",
      }),
    ).rejects.toMatchObject({ code: "invoice_not_found" });

    const fake = setup();
    await expect(
      createCreditNoteDraft(fake.db, ACC, "user-1", ORIGINAL_ID, {
        reason: "   ",
        idempotencyKey: "cn-no-reason",
      }),
    ).rejects.toMatchObject({ code: "credit_note_reason_required" });

    await expect(
      createCreditNoteDraft(fake.db, ACC, "user-1", ORIGINAL_ID, {
        reason: "x".repeat(501),
        idempotencyKey: "cn-long-reason",
      }),
    ).rejects.toMatchObject({ code: "credit_note_reason_too_long" });

    await expect(
      createCreditNoteDraft(fake.db, ACC, "user-1", ORIGINAL_ID, {
        reason: "Excede",
        items: [
          {
            description: "Monto mayor",
            quantity: 1,
            unitPriceCents: 20_000,
            taxType: "iva",
            taxRateBp: 1900,
          },
        ],
        idempotencyKey: "cn-exceed",
      }),
    ).rejects.toMatchObject({ code: "credit_note_exceeds_original" });

    await expect(
      createCreditNoteDraft(fake.db, ACC, "user-1", ORIGINAL_ID, {
        reason: "Cero",
        items: [
          {
            description: "Cero",
            quantity: 1,
            unitPriceCents: 0,
            taxType: "exempt",
            taxRateBp: 0,
          },
        ],
        idempotencyKey: "cn-zero",
      }),
    ).rejects.toMatchObject({ code: "invalid_amount" });

    await expect(
      createCreditNoteDraft(fake.db, ACC, "user-1", ORIGINAL_ID, {
        reason: "Sin items",
        items: [],
        idempotencyKey: "cn-no-items",
      }),
    ).rejects.toMatchObject({ code: "items_required" });
  });
});

describe("dian/credit notes — confirm and issue flow", () => {
  it("confirms through the atomic RPC with issue_credit_note and issues via provider", async () => {
    const fake = setup();
    const created = await createCreditNoteDraft(
      fake.db,
      ACC,
      "user-1",
      ORIGINAL_ID,
      { reason: "Devolución", idempotencyKey: "cn-flow" },
    );
    const creditId = created.invoice.id;
    const holder: { fake: ReturnType<typeof createFakeDianDb> | null } = {
      fake: null,
    };
    const rpcHandler = (name: string, args: Record<string, unknown>) => {
      if (name !== "dian_confirm_invoice") return null;
      const helper = holder.fake;
      if (!helper) return [{ ok: false, error_code: "not_found", status: null }];
      const invoice = helper
        .tableRows("dian_invoices")
        .find((row) => row.id === args.p_invoice_id);
      if (!invoice) return [{ ok: false, error_code: "not_found", status: null }];
      if (invoice.status === "draft") {
        invoice.status = "queued";
        helper.tableRows("dian_outbox").push({
          id: "job-issue-cn",
          account_id: ACC,
          invoice_id: invoice.id,
          job_type: args.p_job_type,
          dedupe_key: `issue:${invoice.id}`,
          payload: {},
          status: "pending",
          attempts: 0,
          max_attempts: 5,
          next_attempt_at: "2026-12-15T00:00:00.000Z",
          created_at: "2026-12-15T00:00:00.000Z",
          updated_at: "2026-12-15T00:00:00.000Z",
        });
        return [{ ok: true, error_code: null, status: "queued" }];
      }
      return [{ ok: true, error_code: null, status: invoice.status }];
    };
    const fakeWithRpc = createFakeDianDb({
      accounts: [{ id: ACC, owner_user_id: "owner-1" }],
      contacts: [{ id: CONTACT_ID, account_id: ACC, name: "Cliente Test" }],
      dian_configs: fake.tableRows("dian_configs"),
      dian_contact_profiles: fake.tableRows("dian_contact_profiles"),
      dian_invoices: fake.tableRows("dian_invoices"),
      dian_invoice_items: fake.tableRows("dian_invoice_items"),
      dian_outbox: [],
      dian_events: [],
      rpcHandler,
    });
    holder.fake = fakeWithRpc;

    const confirmed = await confirmInvoiceAndQueue(
      fakeWithRpc.db,
      ACC,
      "user-1",
      creditId,
    );
    expect(confirmed.invoice.status).toBe("queued");
    expect(fakeWithRpc.rpcCalls[0]).toMatchObject({
      name: "dian_confirm_invoice",
      args: {
        p_account_id: ACC,
        p_invoice_id: creditId,
        p_job_type: "issue_credit_note",
      },
    });
    const issueJob = fakeWithRpc
      .tableRows("dian_outbox")
      .find((row) => row.invoice_id === creditId) as unknown as DianOutboxRow;
    expect(issueJob.job_type).toBe("issue_credit_note");

    const provider = new FakeDianProvider();
    const outcome = await processDianJob(fakeWithRpc.db, issueJob, {
      providerFactory: () => provider,
      hasModule: async () => true,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(outcome).toEqual({ outcome: "ok" });
    expect(provider.calls[0]).toMatchObject({
      method: "issueCreditNote",
      externalId: creditId,
      documentType: "credit_note",
    });
    const updated = await getInvoiceWithItems(
      fakeWithRpc.db,
      ACC,
      creditId,
    );
    expect(updated?.invoice).toMatchObject({
      document_type: "credit_note",
      status: "accepted",
      referred_invoice_id: ORIGINAL_ID,
      referred_cufe: CUFE,
    });
    expect(updated?.invoice.cufe).toMatch(/^[0-9a-f]{96}$/);
    expect(
      fakeWithRpc
        .tableRows("dian_outbox")
        .some((row) => row.dedupe_key === `docs:${creditId}`),
    ).toBe(true);
    expect(fakeWithRpc.tableRows("notifications")).toHaveLength(1);
  });

  it("supports provider rejection for credit notes", async () => {
    const fake = setup();
    const created = await createCreditNoteDraft(
      fake.db,
      ACC,
      "user-1",
      ORIGINAL_ID,
      { reason: "Rechazo", idempotencyKey: "cn-reject" },
    );
    const credit = fake
      .tableRows("dian_invoices")
      .find((row) => row.id === created.invoice.id);
    if (!credit) throw new Error("credit note missing");
    credit.status = "queued";
    const job = {
      id: "job-reject-cn",
      account_id: ACC,
      invoice_id: created.invoice.id,
      job_type: "issue_credit_note" as const,
      dedupe_key: `issue:${created.invoice.id}`,
      payload: {},
      status: "processing" as const,
      attempts: 1,
      max_attempts: 5,
      next_attempt_at: "2026-12-15T00:00:00.000Z",
      locked_at: null,
      locked_by: "test",
      lease_until: null,
      last_error_code: null,
      last_error_message: null,
      completed_at: null,
      created_at: "2026-12-15T00:00:00.000Z",
      updated_at: "2026-12-15T00:00:00.000Z",
    } satisfies DianOutboxRow;
    fake
      .tableRows("dian_outbox")
      .push(job as unknown as Record<string, unknown>);
    const provider = new FakeDianProvider({
      creditNoteQueue: [
        { status: "rejected", rejectionReason: "Referencia inválida" },
      ],
    });
    const outcome = await processDianJob(fake.db, job, {
      providerFactory: () => provider,
      hasModule: async () => true,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(outcome).toEqual({ outcome: "ok" });
    const updated = fake
      .tableRows("dian_invoices")
      .find((row) => row.id === created.invoice.id);
    expect(updated?.status).toBe("rejected");
    expect(updated?.error_code).toBe("provider_rejected");
  });

  it("webhook provider acceptance updates an issued credit note and enqueues its documents", async () => {
    const secret = "synthetic-webhook-secret";
    const creditId = "55555555-5555-4555-8555-555555555555";
    const creditCufe = "d".repeat(96);
    const fake = setup();
    const credit = makeInvoiceRow({
      id: creditId,
      account_id: ACC,
      document_type: "credit_note",
      status: "submitted",
      contact_id: CONTACT_ID,
      referred_invoice_id: ORIGINAL_ID,
      referred_cufe: CUFE,
      credit_note_reason: "Devolución",
      provider: "matias",
      provider_environment: "test",
      provider_document_id: "doc-credit",
      submitted_at: "2026-12-15T10:00:00.000Z",
    });
    fake.tableRows("dian_invoices").push(credit as unknown as Record<string, unknown>);
    const config = fake.tableRows("dian_configs")[0];
    config.provider_account_ref = "sub-1";
    config.provider_webhook_secret_enc = encryptSecret(secret);
    const payload = JSON.stringify({
      event_id: "evt-cn-1",
      event_type: "credit_note.accepted",
      provider_account_ref: "sub-1",
      provider_document_id: "doc-credit",
      external_id: creditId,
      status: "accepted",
      cufe: creditCufe,
    });
    const signature = createHmac("sha256", secret)
      .update(payload)
      .digest("hex");
    const result = await handleDianWebhook(
      new Request("http://t/api/dian/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-matias-signature": `sha256=${signature}`,
        },
        body: payload,
      }),
      {
        db: fake.db,
        providerFactory: () => new FakeDianProvider(),
        now: () => new Date("2026-12-15T12:00:00.000Z"),
      },
    );
    expect(result.status).toBe(200);
    await result.process?.();
    const updated = fake
      .tableRows("dian_invoices")
      .find((row) => row.id === creditId);
    expect(updated?.status).toBe("accepted");
    expect(updated?.cufe).toBe(creditCufe);
    expect(
      fake
        .tableRows("dian_outbox")
        .some(
          (row) =>
            row.dedupe_key === `docs:${creditId}` &&
            row.job_type === "fetch_documents",
        ),
    ).toBe(true);
    expect(
      fake
        .tableRows("notifications")
        .some((row) => row.type === "dian_invoice_accepted"),
    ).toBe(true);
  });
});
