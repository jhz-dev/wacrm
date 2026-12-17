import { describe, expect, it } from "vitest";

import { encryptSecret } from "./credentials";
import {
  applyProviderStatus,
  confirmInvoiceAndQueue,
  deleteInvoiceDraft,
  getInvoiceDetail,
  listInvoices,
  requestInvoiceReconcile,
  retryFailedInvoice,
} from "./invoices";
import {
  createFakeDianDb,
  makeConfigRow,
  makeInvoiceItemRow,
  makeInvoiceRow,
  makeProfileRow,
} from "./fake-db.test-helper";
import type { DianInvoiceRow } from "./types";

const ACC = "acc-1";
const OTHER = "acc-2";
const INVOICE_ID = "inv-1";
const CONTACT_ID = "contact-1";
const CUFE = "a".repeat(96);

function validConfig(overrides: Record<string, unknown> = {}) {
  return makeConfigRow({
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
    ...overrides,
  });
}

function validProfile(overrides: Record<string, unknown> = {}) {
  return makeProfileRow({
    account_id: ACC,
    contact_id: CONTACT_ID,
    ...overrides,
  });
}

function draftInvoice(overrides: Partial<DianInvoiceRow> = {}): DianInvoiceRow {
  return makeInvoiceRow({
    id: INVOICE_ID,
    account_id: ACC,
    status: "draft",
    contact_id: CONTACT_ID,
    subtotal_cents: 10_000,
    discounts_cents: 0,
    iva_cents: 1_900,
    inc_cents: 0,
    ica_cents: 0,
    tax_total_cents: 1_900,
    withholding_income_cents: 0,
    withholding_iva_cents: 0,
    withholding_ica_cents: 0,
    withholding_total_cents: 0,
    total_cents: 11_900,
    ...overrides,
  });
}

function draftItem(overrides: Record<string, unknown> = {}) {
  return makeInvoiceItemRow({
    account_id: ACC,
    invoice_id: INVOICE_ID,
    ...overrides,
  });
}

describe("dian/invoices D3 — list/detail/delete", () => {
  it("lists account-scoped with filters, pagination and next_offset", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [
        makeInvoiceRow({ id: "inv-1", account_id: ACC, status: "draft", issue_date: "2026-01-10" }),
        makeInvoiceRow({ id: "inv-2", account_id: ACC, status: "queued", issue_date: "2026-02-10", prefix: "FE" }),
        makeInvoiceRow({ id: "inv-3", account_id: ACC, status: "draft", issue_date: "2026-03-10" }),
        makeInvoiceRow({ id: "inv-4", account_id: OTHER, status: "draft", issue_date: "2026-02-10" }),
      ],
    });
    const page = await listInvoices(fake.db, ACC, {
      status: ["draft"],
      from: "2026-01-01",
      to: "2026-12-31",
      limit: 1,
      offset: 1,
    });
    expect(page.invoices.map((row) => row.id)).toHaveLength(1);
    expect(page.invoices[0].account_id).toBe(ACC);
    expect(page.limit).toBe(1);
    expect(page.offset).toBe(1);
    expect(page.next_offset).toBeNull();

    const search = await listInvoices(fake.db, ACC, { q: "FE" });
    expect(search.invoices.map((row) => row.id)).toContain("inv-2");
    await expect(
      listInvoices(fake.db, ACC, { status: ["nope" as never] }),
    ).rejects.toMatchObject({ code: "invalid_filters" });
  });

  it("returns detail with items/events scoped to account", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [draftInvoice()],
      dian_invoice_items: [draftItem()],
      dian_events: [
        { id: "ev-1", account_id: ACC, invoice_id: INVOICE_ID, event_type: "draft_created", payload: {} },
        { id: "ev-2", account_id: OTHER, invoice_id: INVOICE_ID, event_type: "draft_created", payload: {} },
      ],
    });
    const detail = await getInvoiceDetail(fake.db, ACC, INVOICE_ID);
    expect(detail?.items).toHaveLength(1);
    expect(detail?.events.map((e) => e.id)).toEqual(["ev-1"]);
    await expect(getInvoiceDetail(fake.db, OTHER, INVOICE_ID)).resolves.toBeNull();
  });

  it("deletes only draft invoices and their items", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [draftInvoice()],
      dian_invoice_items: [draftItem()],
    });
    await deleteInvoiceDraft(fake.db, ACC, "user-1", INVOICE_ID);
    expect(fake.rows("dian_invoices")).toEqual([]);
    expect(fake.rows("dian_invoice_items")).toEqual([]);

    const accepted = createFakeDianDb({
      dian_invoices: [draftInvoice({ status: "accepted", cufe: CUFE, accepted_at: "2026-01-01T00:00:00.000Z" })],
    });
    await expect(
      deleteInvoiceDraft(accepted.db, ACC, "user-1", INVOICE_ID),
    ).rejects.toMatchObject({ code: "invoice_not_draft" });
  });
});

describe("dian/invoices D3 — confirm", () => {
  it("validates config/profile/totals then calls the atomic RPC and returns queued", async () => {
    const holder: {
      fake: ReturnType<typeof createFakeDianDb> | null;
    } = { fake: null };
    const fake = createFakeDianDb({
      contacts: [{ id: CONTACT_ID, account_id: ACC }],
      dian_configs: [validConfig()],
      dian_contact_profiles: [validProfile()],
      dian_invoices: [draftInvoice()],
      dian_invoice_items: [draftItem()],
      rpcHandler: (name, args) => {
        if (name !== "dian_confirm_invoice") return null;
        const helper = holder.fake;
        if (!helper) return [{ ok: false, error_code: "not_found", status: null }];
        const invoice = helper
          .tableRows("dian_invoices")
          .find((row) => row.id === args.p_invoice_id);
        if (!invoice) return [{ ok: false, error_code: "not_found", status: null }];
        if (invoice.status === "draft") {
          invoice.status = "queued";
          invoice.confirmed_by = args.p_actor_id;
          invoice.confirmed_at = "2026-12-15T00:00:00.000Z";
          helper.tableRows("dian_outbox").push({
            id: "job-1",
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
      },
    });
    holder.fake = fake;
    const result = await confirmInvoiceAndQueue(
      fake.db,
      ACC,
      "user-1",
      INVOICE_ID,
    );
    expect(result.replayed).toBe(false);
    expect(result.invoice.status).toBe("queued");
    expect(fake.rpcCalls[0]).toMatchObject({
      name: "dian_confirm_invoice",
      args: {
        p_account_id: ACC,
        p_invoice_id: INVOICE_ID,
        p_actor_id: "user-1",
        p_job_type: "issue_invoice",
      },
    });
    expect(fake.rows("dian_outbox")).toHaveLength(1);

    const replay = await confirmInvoiceAndQueue(fake.db, ACC, "user-1", INVOICE_ID);
    expect(replay.replayed).toBe(true);
    expect(fake.rpcCalls).toHaveLength(1);
    expect(fake.rows("dian_outbox")).toHaveLength(1);
  });

  it("rejects config/profile/status problems with 409 before touching the RPC", async () => {
    const suspended = createFakeDianDb({
      dian_configs: [validConfig({ status: "suspended" })],
      dian_contact_profiles: [validProfile()],
      dian_invoices: [draftInvoice()],
      dian_invoice_items: [draftItem()],
    });
    await expect(
      confirmInvoiceAndQueue(suspended.db, ACC, "user-1", INVOICE_ID),
    ).rejects.toMatchObject({ code: "config_not_ready", httpStatus: 409 });
    expect(suspended.rpcCalls).toEqual([]);

    const noProfile = createFakeDianDb({
      dian_configs: [validConfig()],
      dian_invoices: [draftInvoice()],
      dian_invoice_items: [draftItem()],
    });
    await expect(
      confirmInvoiceAndQueue(noProfile.db, ACC, "user-1", INVOICE_ID),
    ).rejects.toMatchObject({ code: "contact_profile_incomplete", httpStatus: 409 });
    expect(noProfile.rpcCalls).toEqual([]);

    const badTotals = createFakeDianDb({
      dian_configs: [validConfig()],
      dian_contact_profiles: [validProfile()],
      dian_invoices: [draftInvoice({ total_cents: 500 })],
      dian_invoice_items: [draftItem()],
    });
    await expect(
      confirmInvoiceAndQueue(badTotals.db, ACC, "user-1", INVOICE_ID),
    ).rejects.toMatchObject({ code: "total_mismatch", httpStatus: 409 });
    expect(badTotals.rpcCalls).toEqual([]);
  });

  it("rejects cancelled/rejected statuses and cross-tenant invoices", async () => {
    for (const status of ["cancelled", "rejected"] as const) {
      const fake = createFakeDianDb({
        dian_invoices: [draftInvoice({ status })],
      });
      await expect(
        confirmInvoiceAndQueue(fake.db, ACC, "user-1", INVOICE_ID),
      ).rejects.toMatchObject({ code: "invalid_status", httpStatus: 409 });
    }
    const other = createFakeDianDb({
      dian_invoices: [draftInvoice({ account_id: OTHER })],
    });
    await expect(
      confirmInvoiceAndQueue(other.db, ACC, "user-1", INVOICE_ID),
    ).rejects.toMatchObject({ code: "invoice_not_found" });
  });
});

describe("dian/invoices D3 — retry/reconcile", () => {
  it("requeues retryable failed invoices and resets the issue job", async () => {
    const failed = draftInvoice({
      status: "failed",
      error_code: "provider_error",
      error_message: "boom",
    });
    const fake = createFakeDianDb({
      dian_invoices: [failed],
      dian_outbox: [
        {
          id: "job-1",
          account_id: ACC,
          invoice_id: INVOICE_ID,
          job_type: "issue_invoice",
          dedupe_key: `issue:${INVOICE_ID}`,
          payload: {},
          status: "failed",
          attempts: 5,
          max_attempts: 5,
          next_attempt_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const result = await retryFailedInvoice(fake.db, ACC, "user-1", INVOICE_ID, {
      isAdmin: false,
    });
    expect(result.mode).toBe("issue");
    expect(result.invoice.status).toBe("queued");
    expect(result.invoice.error_code).toBeNull();
    const job = fake.tableRows("dian_outbox")[0];
    expect(job.status).toBe("pending");
    expect(job.attempts).toBe(0);
  });

  it("gates submission_uncertain retries behind admin + reconcile lookup", async () => {
    const uncertain = draftInvoice({
      status: "failed",
      error_code: "submission_uncertain",
    });
    const fake = createFakeDianDb({
      dian_invoices: [uncertain],
      dian_outbox: [
        {
          id: "job-1",
          account_id: ACC,
          invoice_id: INVOICE_ID,
          job_type: "issue_invoice",
          dedupe_key: `issue:${INVOICE_ID}`,
          payload: {},
          status: "failed",
          attempts: 1,
          max_attempts: 5,
          next_attempt_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    await expect(
      retryFailedInvoice(fake.db, ACC, "agent-1", INVOICE_ID, { isAdmin: false }),
    ).rejects.toMatchObject({ code: "admin_required", httpStatus: 403 });

    const admin = await retryFailedInvoice(
      fake.db,
      ACC,
      "admin-1",
      INVOICE_ID,
      { isAdmin: true },
    );
    expect(admin.mode).toBe("reconcile");
    expect(admin.invoice.status).toBe("failed");
    const jobs = fake.tableRows("dian_outbox");
    const issueJob = jobs.find((row) => row.dedupe_key === `issue:${INVOICE_ID}`);
    const reconcileJob = jobs.find(
      (row) => row.dedupe_key === `reconcile:${INVOICE_ID}`,
    );
    expect(issueJob?.status).toBe("failed");
    expect(reconcileJob?.status).toBe("pending");
    expect(reconcileJob?.payload).toMatchObject({ relaunch: true });
  });

  it("enqueues explicit reconcile for submitted/uncertain only", async () => {
    const submitted = createFakeDianDb({
      dian_invoices: [draftInvoice({ status: "submitted", submitted_at: "2026-01-01T00:00:00.000Z" })],
    });
    const res = await requestInvoiceReconcile(
      submitted.db,
      ACC,
      "admin-1",
      INVOICE_ID,
    );
    expect(res.job.job_type).toBe("reconcile_uncertain");
    const accepted = createFakeDianDb({
      dian_invoices: [
        draftInvoice({ status: "accepted", cufe: CUFE, accepted_at: "2026-01-01T00:00:00.000Z" }),
      ],
    });
    await expect(
      requestInvoiceReconcile(accepted.db, ACC, "admin-1", INVOICE_ID),
    ).rejects.toMatchObject({ code: "invalid_status", httpStatus: 409 });
  });

  it("rejects retry on non-failed invoices", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [draftInvoice({ status: "queued" })],
    });
    await expect(
      retryFailedInvoice(fake.db, ACC, "user-1", INVOICE_ID, { isAdmin: true }),
    ).rejects.toMatchObject({ code: "retry_not_allowed", httpStatus: 409 });
  });
});

describe("dian/invoices D3 — applyProviderStatus monotonic/idempotent", () => {
  it("applies submitted → accepted once and never regresses accepted/rejected", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [
        draftInvoice({
          status: "queued",
        }),
      ],
      contacts: [{ id: CONTACT_ID, account_id: ACC }],
    });
    const submitted = await applyProviderStatus(fake.db, ACC, INVOICE_ID, {
      status: "submitted",
      provider: "matias",
      providerEnvironment: "test",
      providerDocumentId: "doc-1",
      prefix: "FE",
      number: 7,
      source: "worker",
    });
    expect(submitted.changed).toBe(true);
    expect(submitted.invoice?.status).toBe("submitted");
    expect(submitted.invoice?.provider_document_id).toBe("doc-1");
    expect(submitted.invoice?.prefix).toBe("FE");
    expect(submitted.invoice?.number).toBe(7);
    expect(submitted.invoice?.submitted_at).toBeTruthy();

    const accepted = await applyProviderStatus(fake.db, ACC, INVOICE_ID, {
      status: "accepted",
      cufe: CUFE.toUpperCase(),
      source: "worker",
    });
    expect(accepted.changed).toBe(true);
    expect(accepted.invoice?.status).toBe("accepted");
    expect(accepted.invoice?.cufe).toBe(CUFE);
    expect(accepted.invoice?.accepted_at).toBeTruthy();
    expect(accepted.invoice?.error_code).toBeNull();

    const beforeEvents = fake.rows("dian_events").length;
    const repeat = await applyProviderStatus(fake.db, ACC, INVOICE_ID, {
      status: "accepted",
      cufe: CUFE,
      source: "webhook",
    });
    expect(repeat.changed).toBe(false);
    expect(fake.rows("dian_events")).toHaveLength(beforeEvents);

    const regress = await applyProviderStatus(fake.db, ACC, INVOICE_ID, {
      status: "rejected",
      rejectionReason: "late rejection",
    });
    expect(regress.changed).toBe(false);
    expect(regress.ignoredReason).toBe("terminal_or_draft");
    expect(fake.tableRows("dian_invoices")[0].status).toBe("accepted");
  });

  it("rejects accepted without CUFE and ignores draft/cancelled rows", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [draftInvoice({ status: "submitted" })],
    });
    await expect(
      applyProviderStatus(fake.db, ACC, INVOICE_ID, {
        status: "accepted",
        source: "worker",
      }),
    ).rejects.toMatchObject({ code: "missing_cufe" });
    expect(fake.tableRows("dian_invoices")[0].status).toBe("submitted");

    const cancelled = createFakeDianDb({
      dian_invoices: [draftInvoice({ status: "cancelled" })],
    });
    const ignored = await applyProviderStatus(cancelled.db, ACC, INVOICE_ID, {
      status: "accepted",
      cufe: CUFE,
    });
    expect(ignored.changed).toBe(false);
  });

  it("records rejected reason and never updates another tenant's invoice", async () => {
    const fake = createFakeDianDb({
      dian_invoices: [draftInvoice({ status: "submitted" })],
    });
    const rejected = await applyProviderStatus(fake.db, ACC, INVOICE_ID, {
      status: "rejected",
      rejectionReason: "NIT inválido",
      source: "webhook",
    });
    expect(rejected.invoice?.status).toBe("rejected");
    expect(rejected.invoice?.error_code).toBe("provider_rejected");
    expect(rejected.invoice?.error_message).toContain("NIT inválido");
    expect(rejected.invoice?.rejected_at).toBeTruthy();

    const other = await applyProviderStatus(fake.db, OTHER, INVOICE_ID, {
      status: "accepted",
      cufe: CUFE,
    });
    expect(other.invoice).toBeNull();
    expect(other.changed).toBe(false);
  });
});

