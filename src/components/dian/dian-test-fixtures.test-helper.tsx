import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";

import esMessages from "../../../messages/es.json";
import type {
  DianConfigView,
  DianContactProfileRow,
  DianInvoiceDetail,
  DianInvoiceItemRow,
  DianInvoiceRow,
} from "@/lib/dian/client";

export function renderWithIntl(
  ui: React.ReactNode,
  messages: Record<string, unknown> = esMessages,
  locale = "es",
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

export function buttonTagFor(html: string, label: string): string {
  const idx = html.indexOf(label);
  if (idx === -1) return "";
  const start = html.lastIndexOf("<button", idx);
  if (start === -1) return "";
  const end = html.indexOf(">", start);
  return html.slice(start, end + 1);
}

export function buttonIsDisabled(html: string, label: string): boolean {
  const tag = buttonTagFor(html, label);
  return /\sdisabled(?:=""|>|\s)/.test(tag);
}

export const TEST_INVOICE_ID = "33333333-3333-4333-8333-333333333333";
export const TEST_CONTACT_ID = "22222222-2222-4222-8222-222222222222";

export function configFixture(
  overrides: Partial<DianConfigView> = {},
): DianConfigView {
  return {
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
    ...overrides,
  };
}

export function invoiceFixture(
  overrides: Partial<DianInvoiceRow> = {},
): DianInvoiceRow {
  return {
    id: TEST_INVOICE_ID,
    account_id: "acc-1",
    document_type: "invoice",
    status: "draft",
    contact_id: TEST_CONTACT_ID,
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

export function itemFixture(
  overrides: Partial<DianInvoiceItemRow> = {},
): DianInvoiceItemRow {
  return {
    id: "item-1",
    account_id: "acc-1",
    invoice_id: TEST_INVOICE_ID,
    line_number: 1,
    description: "Servicio de prueba",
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

export function profileFixture(
  overrides: Partial<DianContactProfileRow> = {},
): DianContactProfileRow {
  return {
    id: "profile-1",
    account_id: "acc-1",
    contact_id: TEST_CONTACT_ID,
    doc_type: "31",
    doc_number: "800123456",
    dv: "1",
    organization_type: "1",
    tax_level_code: "48",
    tax_responsibilities: ["O-13"],
    municipality_code: "11001",
    municipality_name: "Bogotá",
    department_name: "Cundinamarca",
    address: "Calle 2 # 3-4",
    email: "cliente@example.test",
    phone: "3001112233",
    country_code: "CO",
    created_by: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

export function detailFixture(
  invoiceOverrides: Partial<DianInvoiceRow> = {},
  options: {
    items?: DianInvoiceItemRow[];
    events?: DianInvoiceDetail["events"];
    config?: DianInvoiceDetail["config"];
  } = {},
): DianInvoiceDetail {
  return {
    invoice: invoiceFixture(invoiceOverrides),
    items: options.items ?? [itemFixture()],
    events: options.events ?? [],
    config:
      options.config === undefined
        ? {
            status: "validated",
            environment: "test",
            legalName: "Emisor SAS",
            nit: "900123456",
            dv: "8",
          }
        : options.config,
    delivery: { emailConfigured: true },
  };
}
