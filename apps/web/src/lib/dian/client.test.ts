import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import {
  DIAN_ERROR_CODES,
  DIAN_EVENT_TYPES,
  DianApiError,
  buildDianConfigPatch,
  buildDianContactProfileInput,
  buildDianInvoicesQuery,
  canMarkDianConfigReady,
  canReconcileDianInvoice,
  canRetryDianInvoice,
  canTestDianConnection,
  confirmDianInvoice,
  createDianInvoiceDraft,
  dianConfigFormFromView,
  dianContactProfileFormFromRow,
  dianErrorMessage,
  dianErrorKey,
  dianEventKey,
  dianInvoiceFileUrl,
  dianInvoiceNumberDisplay,
  dianLineFormFromRow,
  dianLineFormToInput,
  dianMicrosToQuantityString,
  dianShortCufe,
  dianWithholdingFormFromRates,
  dianWithholdingFormToRates,
  emptyDianConfigFormValues,
  emptyDianLineForm,
  formatCOP,
  generateDianIdempotencyKey,
  getDianContactProfile,
  getDianInvoice,
  hasPendingDianInvoices,
  listDianInvoices,
  patchDianConfig,
  previewDianInvoice,
  suspendDianConfig,
  uploadDianCertificate,
  type DianConfigView,
  type DianInvoiceItemRow,
  type DianInvoiceRow,
} from "./client";

const CONFIG: DianConfigView = {
  id: "cfg-1",
  accountId: "acc-1",
  provider: "matias",
  environment: "test",
  status: "validated",
  legalName: "Emisor SAS",
  tradeName: null,
  organizationType: "1",
  documentTypeIssuer: "31",
  nit: "900123456",
  dv: "8",
  taxLevelCode: "48",
  taxResponsibilities: ["O-13"],
  municipalityCode: "11001",
  municipalityName: "Bogotá",
  departmentName: "Cundinamarca",
  address: "Calle 1 # 2-3",
  email: "facturacion@example.test",
  phone: "3000000000",
  prefix: "SETT",
  rangeFrom: 1,
  rangeTo: 500,
  resolutionNumber: "18760000001",
  resolutionDate: "2026-01-01",
  providerAccountRef: "sub-1",
  softwareId: "sw-1",
  certificateSubject: "Emisor SAS",
  certificateExpiresAt: "2027-01-01",
  hasProviderToken: true,
  hasProviderWebhookSecret: false,
  hasSoftwarePin: false,
  hasCertificate: true,
  hasCertificatePassword: true,
  validatedAt: "2026-12-15T00:00:00.000Z",
  providerVerifiedAt: "2026-12-15T01:00:00.000Z",
  testSetCompletedAt: null,
  readyAt: null,
  suspendedAt: null,
  suspendedReason: null,
  lastErrorCode: null,
  lastErrorAt: null,
  createdBy: null,
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T01:00:00.000Z",
};

function invoice(overrides: Partial<DianInvoiceRow> = {}): DianInvoiceRow {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    account_id: "acc-1",
    document_type: "invoice",
    status: "draft",
    contact_id: "22222222-2222-4222-8222-222222222222",
    deal_id: null,
    conversation_id: null,
    payment_link_id: null,
    referred_invoice_id: null,
    referred_cufe: null,
    credit_note_reason: null,
    prefix: null,
    number: null,
    issue_date: "2026-12-15",
    currency: "COP",
    subtotal_cents: 100000,
    discounts_cents: 0,
    iva_cents: 19000,
    inc_cents: 0,
    ica_cents: 0,
    tax_total_cents: 19000,
    withholding_income_cents: 0,
    withholding_iva_cents: 0,
    withholding_ica_cents: 0,
    withholding_total_cents: 0,
    total_cents: 119000,
    withholding_rates: {},
    notes: null,
    source: "manual",
    idempotency_key: "invoice:1",
    created_by: "user-1",
    confirmed_by: null,
    confirmed_at: null,
    provider: null,
    provider_environment: null,
    provider_document_id: null,
    cufe: null,
    qr_url: null,
    provider_response: {},
    error_code: null,
    error_message: null,
    attempts: 0,
    submitted_at: null,
    accepted_at: null,
    rejected_at: null,
    cancelled_at: null,
    next_attempt_at: null,
    xml_path: null,
    pdf_path: null,
    xml_sha256: null,
    pdf_sha256: null,
    documents_stored_at: null,
    retention_until: "2031-12-15T00:00:00.000Z",
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

function item(
  overrides: Partial<DianInvoiceItemRow> = {},
): DianInvoiceItemRow {
  return {
    id: "item-1",
    account_id: "acc-1",
    invoice_id: "33333333-3333-4333-8333-333333333333",
    line_number: 1,
    description: "Servicio",
    item_code: null,
    unit_code: "94",
    quantity_micros: 1_000_000,
    unit_price_cents: 100000,
    gross_cents: 100000,
    discount_cents: 0,
    tax_base_cents: 100000,
    tax_type: "iva",
    tax_rate_bp: 1900,
    tax_cents: 19000,
    line_total_cents: 119000,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("client-safe boundary", () => {
  it("does not import server-only DIAN modules", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/dian/client.ts"), "utf8");
    expect(source).not.toMatch(/["']server-only["']/);
    for (const forbidden of [
      'from "./config"',
      'from "./gate"',
      'from "./invoices"',
      'from "./api"',
      'from "./worker"',
      'from "./webhook"',
      'from "./provider"',
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});

describe("config helpers", () => {
  it("never prefills secrets from the masked config view", () => {
    const form = dianConfigFormFromView(CONFIG);
    expect(form.legalName).toBe("Emisor SAS");
    expect(form.providerToken).toBe("");
    expect(form.providerWebhookSecret).toBe("");
    expect(form.softwarePin).toBe("");
    expect(emptyDianConfigFormValues().environment).toBe("test");
  });

  it("only includes typed secrets in the partial patch", () => {
    const form = {
      ...dianConfigFormFromView(CONFIG),
      providerToken: "  tok-123  ",
      providerWebhookSecret: "   ",
      softwarePin: "",
    };
    const built = buildDianConfigPatch(form);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.patch.providerToken).toBe("tok-123");
    expect("providerWebhookSecret" in built.patch).toBe(false);
    expect("softwarePin" in built.patch).toBe(false);
    expect(built.patch.taxResponsibilities).toEqual(["O-13"]);
    expect(built.patch.rangeFrom).toBe(1);
    expect(built.patch.legalName).toBe("Emisor SAS");
  });

  it("validates numbering ranges", () => {
    const invalid = buildDianConfigPatch({
      ...emptyDianConfigFormValues(),
      rangeFrom: "10",
      rangeTo: "5",
    });
    expect(invalid).toEqual({ ok: false, code: "invalid_range" });
    const nonNumeric = buildDianConfigPatch({
      ...emptyDianConfigFormValues(),
      rangeFrom: "abc",
    });
    expect(nonNumeric).toEqual({ ok: false, code: "invalid_range" });
    const cleared = buildDianConfigPatch(emptyDianConfigFormValues());
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.patch.rangeFrom).toBeNull();
      expect(cleared.patch.rangeTo).toBeNull();
      expect(cleared.patch.legalName).toBeNull();
      expect(cleared.patch.taxResponsibilities).toEqual([]);
    }
  });

  it("gates connection and ready actions by status", () => {
    expect(canTestDianConnection(null)).toBe(false);
    expect(canTestDianConnection(CONFIG)).toBe(true);
    expect(canTestDianConnection({ ...CONFIG, status: "draft" })).toBe(false);
    expect(
      canTestDianConnection({ ...CONFIG, hasProviderToken: false }),
    ).toBe(false);
    expect(canMarkDianConfigReady(CONFIG)).toBe(false); // test env
    expect(
      canMarkDianConfigReady({ ...CONFIG, environment: "prod" }),
    ).toBe(true);
    expect(
      canMarkDianConfigReady({
        ...CONFIG,
        environment: "prod",
        providerVerifiedAt: null,
      }),
    ).toBe(false);
  });
});

describe("contact profile helpers", () => {
  it("maps rows to form values and back", () => {
    const form = dianContactProfileFormFromRow({
      id: "p-1",
      account_id: "acc-1",
      contact_id: "c-1",
      doc_type: "31",
      doc_number: "800123456",
      dv: "1",
      organization_type: "1",
      tax_level_code: "48",
      tax_responsibilities: ["O-13", "O-47"],
      municipality_code: "11001",
      municipality_name: "Bogotá",
      department_name: "Cundinamarca",
      address: "Calle 1",
      email: "cli@example.test",
      phone: "300",
      country_code: "CO",
      created_by: null,
      created_at: "2026-12-15T00:00:00.000Z",
      updated_at: "2026-12-15T00:00:00.000Z",
    });
    expect(form.docType).toBe("31");
    expect(form.taxResponsibilities).toBe("O-13, O-47");
    expect(buildDianContactProfileInput(form)).toMatchObject({
      doc_type: "31",
      doc_number: "800123456",
      tax_responsibilities: ["O-13", "O-47"],
      country_code: "CO",
    });
  });
});

describe("invoice preview and form helpers", () => {
  it("calculates preview totals with IVA 19%, discounts and withholdings", () => {
    const line = {
      ...emptyDianLineForm("l1"),
      description: "Servicio",
      quantity: "1",
      unitPrice: "1000",
      discount: "0",
      taxType: "iva" as const,
      taxRatePercent: "19",
    };
    const preview = previewDianInvoice([line], {
      income: "0",
      iva: "0",
      ica: "0",
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.totals.subtotalCents).toBe(100000);
    expect(preview.totals.ivaCents).toBe(19000);
    expect(preview.totals.totalCents).toBe(119000);
    expect(formatCOP(preview.totals.totalCents)).toBe("$ 1.190,00");
  });

  it("supports INC/ICA, exento/excluido and withholdings", () => {
    const lines = [
      {
        ...emptyDianLineForm("l1"),
        description: "INC",
        unitPrice: "1000",
        taxType: "inc" as const,
        taxRatePercent: "8",
      },
      {
        ...emptyDianLineForm("l2"),
        description: "Exento",
        unitPrice: "500",
        taxType: "exempt" as const,
        taxRatePercent: "0",
      },
      {
        ...emptyDianLineForm("l3"),
        description: "ICA",
        unitPrice: "2000",
        taxType: "ica" as const,
        taxRatePercent: "0.97",
      },
    ];
    const preview = previewDianInvoice(lines, {
      income: "11",
      iva: "15",
      ica: "1",
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.totals.incCents).toBe(8000);
    expect(preview.totals.icaCents).toBe(1940);
    expect(preview.totals.withholdingIncomeCents).toBe(38500);
    expect(preview.totals.withholdingIvaCents).toBe(0);
    expect(preview.totals.withholdingIcaCents).toBe(3500);
  });

  it("returns stable codes for invalid lines and withholdings", () => {
    expect(
      dianLineFormToInput({ ...emptyDianLineForm("x"), description: "" }),
    ).toEqual({ ok: false, code: "invalid_description" });
    expect(
      dianLineFormToInput({
        ...emptyDianLineForm("x"),
        description: "Servicio",
        quantity: "0",
      }),
    ).toEqual({ ok: false, code: "invalid_quantity" });
    expect(
      dianLineFormToInput({
        ...emptyDianLineForm("x"),
        description: "Servicio",
        taxType: "iva",
        taxRatePercent: "7",
      }),
    ).toEqual({ ok: false, code: "invalid_tax_rate" });
    expect(
      dianWithholdingFormToRates({ income: "abc", iva: "0", ica: "0" }),
    ).toEqual({ ok: false, code: "invalid_withholding_rate" });
    expect(previewDianInvoice([], { income: "0", iva: "0", ica: "0" })).toEqual(
      { ok: false, code: "items_required" },
    );
  });

  it("round-trips item rows into line forms", () => {
    const row = item({ quantity_micros: 2_500_000, discount_cents: 500, tax_rate_bp: 500 });
    const line = dianLineFormFromRow(row);
    expect(line.quantity).toBe("2.5");
    expect(line.unitPrice).toBe("1000.00");
    expect(line.discount).toBe("5.00");
    expect(line.taxRatePercent).toBe("5");
    expect(dianMicrosToQuantityString(row.quantity_micros)).toBe("2.5");
    expect(dianWithholdingFormFromRates({ incomeBp: 1100, ivaBp: 1500, icaBp: 100 })).toEqual({
      income: "11",
      iva: "15",
      ica: "1",
    });
  });

  it("formats invoice number and short CUFE", () => {
    expect(dianInvoiceNumberDisplay(invoice())).toBeNull();
    expect(dianInvoiceNumberDisplay(invoice({ prefix: "SETT", number: 42 }))).toBe(
      "SETT-42",
    );
    expect(dianShortCufe("a".repeat(96))).toBe(`${"a".repeat(8)}…${"a".repeat(8)}`);
    expect(dianInvoiceFileUrl("inv-1", "pdf")).toBe(
      "/api/dian/invoices/inv-1/file?kind=pdf",
    );
  });

  it("gates retry, reconcile and polling helpers", () => {
    expect(hasPendingDianInvoices([{ status: "draft" }, { status: "accepted" }])).toBe(false);
    expect(hasPendingDianInvoices([{ status: "queued" }])).toBe(true);
    expect(hasPendingDianInvoices([{ status: "submitted" }])).toBe(true);
    expect(canRetryDianInvoice({ status: "failed", error_code: "transient" }, false)).toBe(true);
    expect(
      canRetryDianInvoice({ status: "failed", error_code: "submission_uncertain" }, false),
    ).toBe(false);
    expect(
      canRetryDianInvoice({ status: "failed", error_code: "submission_uncertain" }, true),
    ).toBe(true);
    expect(canRetryDianInvoice({ status: "accepted", error_code: null }, true)).toBe(false);
    expect(canReconcileDianInvoice({ status: "submitted", error_code: null })).toBe(true);
    expect(
      canReconcileDianInvoice({ status: "failed", error_code: "submission_uncertain" }),
    ).toBe(true);
    expect(canReconcileDianInvoice({ status: "failed", error_code: "other" })).toBe(false);
  });

  it("generates bounded idempotency keys", () => {
    const key = generateDianIdempotencyKey("invoice");
    expect(key.startsWith("invoice:")).toBe(true);
    expect(key.length).toBeLessThanOrEqual(120);
  });
});

describe("error and event translation helpers", () => {
  it("maps known codes to i18n keys and falls back to server messages", () => {
    const t = (key: string) => {
      const map = esMessages.Dian as unknown as {
        errors: Record<string, string>;
      };
      const leaf = key.replace("errors.", "");
      return map.errors[leaf] ? `t:${map.errors[leaf]}` : `Dian.${key}`;
    };
    const known = new DianApiError(400, "invalid_nit", "server message");
    expect(dianErrorKey("invalid_nit")).toBe("errors.invalid_nit");
    expect(dianErrorKey("not_a_real_code")).toBeNull();
    expect(dianErrorMessage(known, t, "fallback")).toContain("t:");
    const unknown = new DianApiError(400, "mystery", "server localized");
    expect(dianErrorMessage(unknown, t, "fallback")).toBe("server localized");
    expect(dianErrorMessage(new Error("x"), t, "fallback")).toBe("fallback");
    for (const code of DIAN_ERROR_CODES) {
      expect(dianErrorKey(code), code).toBe(`errors.${code}`);
    }
    for (const event of DIAN_EVENT_TYPES) {
      expect(dianEventKey(event), event).toBe(`events.${event}`);
    }
    expect(dianEventKey("something_else")).toBeNull();
  });
});

describe("fetch helpers", () => {
  function mockFetch(status: number, body: unknown) {
    const fetchMock = vi.fn<
      (url: string, init?: RequestInit) => Promise<Response>
    >(async () => {
      return new Response(body === undefined ? "" : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("builds list query params", () => {
    const qs = buildDianInvoicesQuery({
      status: ["queued", "submitted"],
      documentType: "invoice",
      from: "2026-01-01",
      to: "2026-12-31",
      q: " SETT ",
      limit: 25,
      offset: 50,
    });
    const params = new URLSearchParams(qs);
    expect(params.get("status")).toBe("queued,submitted");
    expect(params.get("document_type")).toBe("invoice");
    expect(params.get("from")).toBe("2026-01-01");
    expect(params.get("to")).toBe("2026-12-31");
    expect(params.get("q")).toBe("SETT");
    expect(params.get("limit")).toBe("25");
    expect(params.get("offset")).toBe("50");
  });

  it("lists invoices and normalizes the page shape", async () => {
    const fetchMock = mockFetch(200, {
      invoices: [invoice()],
      limit: 25,
      offset: 0,
      next_offset: 25,
    });
    const page = await listDianInvoices({ limit: 25 });
    expect(page.invoices).toHaveLength(1);
    expect(page.next_offset).toBe(25);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/dian/invoices?limit=25");
    expect(init?.method).toBeUndefined();
  });

  it("patches config and preserves partial payload", async () => {
    const fetchMock = mockFetch(200, { config: CONFIG });
    const updated = await patchDianConfig({ legalName: "Emisor SAS" });
    expect(updated.status).toBe("validated");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/dian/config");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ legalName: "Emisor SAS" });
  });

  it("suspends config omitting empty reason", async () => {
    const fetchMock = mockFetch(200, { config: { ...CONFIG, status: "suspended" } });
    const updated = await suspendDianConfig("  ");
    expect(updated.status).toBe("suspended");
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({});
  });

  it("uploads certificate as multipart FormData", async () => {
    const fetchMock = mockFetch(200, { config: CONFIG });
    const file = new File(["synthetic"], "cert.p12", {
      type: "application/x-pkcs12",
    });
    await uploadDianCertificate({
      file,
      password: "pw",
      expiresAt: "2027-01-01",
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/dian/config/certificate");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    expect(form.get("password")).toBe("pw");
    expect(form.get("expiresAt")).toBe("2027-01-01");
    expect(form.get("file")).toBeTruthy();
  });

  it("creates draft and confirms with confirmed:true", async () => {
    const fetchMock = mockFetch(201, { invoice: invoice(), items: [item()] });
    const created = await createDianInvoiceDraft({
      contactId: "22222222-2222-4222-8222-222222222222",
      items: [{ description: "Servicio", quantity: "1", unitPrice: "100000" }],
      idempotencyKey: "k-1",
    });
    expect(created.invoice.id).toBe(invoice().id);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).idempotencyKey).toBe(
      "k-1",
    );

    mockFetch(202, { invoice: invoice({ status: "queued" }), replayed: false });
    await confirmDianInvoice(invoice().id);
    const lastCall = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(lastCall[0]).toBe(`/api/dian/invoices/${invoice().id}/confirm`);
    expect(JSON.parse(String(lastCall[1]?.body))).toEqual({ confirmed: true });
  });

  it("fetches invoice detail including additive config summary", async () => {
    const fetchMock = mockFetch(200, {
      invoice: invoice(),
      items: [item()],
      events: [],
      config: {
        status: "validated",
        environment: "test",
        legalName: "Emisor SAS",
        nit: "900123456",
        dv: "8",
      },
    });
    const detail = await getDianInvoice(invoice().id);
    expect(detail.config?.environment).toBe("test");
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/dian/invoices/${invoice().id}`);
  });

  it("surfaces API codes/issues and maps 404 profile to null", async () => {
    mockFetch(409, {
      error: "La configuración no está lista",
      code: "config_not_ready",
      issues: [{ code: "config_not_ready", field: "config", severity: "error" }],
    });
    await expect(patchDianConfig({})).rejects.toMatchObject({
      status: 409,
      code: "config_not_ready",
      issues: [{ code: "config_not_ready", field: "config" }],
    });

    mockFetch(404, { error: "not found", code: "not_found" });
    await expect(
      getDianContactProfile("99999999-9999-4999-8999-999999999999"),
    ).resolves.toBeNull();
  });

  it("maps network failures to DianApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("offline");
      }),
    );
    await expect(listDianInvoices()).rejects.toMatchObject({
      status: 0,
      code: "network_error",
    });
  });
});
