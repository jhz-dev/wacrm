import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import enMessages from "../../../messages/en.json";
import ptMessages from "../../../messages/pt.json";
import koMessages from "../../../messages/ko.json";
import type {
  CanonicalDocument,
  ParserDocumentLineRow,
  ParserDocumentRow,
} from "@/lib/parser/client";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const h = vi.hoisted(() => ({
  auth: {
    accountRole: "agent" as "owner" | "admin" | "agent" | "viewer",
    profileLoading: false,
  },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => h.auth,
}));

import {
  DocumentDetailContent,
  DocumentDetailView,
  OriginalViewer,
  ValidationIssues,
} from "./document-detail-view";

function render(
  ui: React.ReactNode,
  messages: Record<string, unknown> = esMessages,
  locale = "es",
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>
  );
}

function extractedDoc(): CanonicalDocument {
  return {
    document_type: "invoice",
    ubl_version: "UBL 2.1",
    customization_id: null,
    invoice_type_code: "01",
    prefix: "SET",
    number: "1001",
    issue_date: "2026-12-15",
    issue_time: "10:00:00",
    cufe: "a".repeat(96),
    currency: "COP",
    supplier: {
      name: "Proveedor SAS",
      id_type: "NIT",
      id_number: "900123456",
      check_digit: "7",
      address: null,
      city: null,
      department: null,
      country: null,
      tax_level_code: null,
      tax_scheme: null,
    },
    customer: {
      name: "Cliente SA",
      id_type: "NIT",
      id_number: "800123456",
      check_digit: "1",
      address: null,
      city: null,
      department: null,
      country: null,
      tax_level_code: null,
      tax_scheme: null,
    },
    totals: {
      line_extension: "100.00",
      tax_exclusive: "100.00",
      tax_inclusive: "119.00",
      allowance_total: "0.00",
      charge_total: "0.00",
      prepaid_amount: "0.00",
      payable_amount: "118.00",
    },
    taxes: [
      {
        code: "01",
        name: "IVA",
        rate: "19",
        base: "100.00",
        amount: "19.00",
      },
    ],
    withholdings: [],
    lines: [
      {
        line_number: 1,
        description: "Servicio de prueba",
        item_code: "SERV-1",
        unit_code: "UN",
        quantity: "1",
        unit_price: "100.00",
        discount_amount: "0.00",
        charge_amount: "0.00",
        tax_base: "100.00",
        tax_rate: "19",
        tax_amount: "19.00",
        withholding_amount: "0.00",
        line_total: "119.00",
        tax_code: "01",
        taxes: [],
      },
    ],
    payment_means: [],
    payment_terms: null,
    referenced_invoice: null,
    referenced_cufe: null,
    discrepancy_response: null,
    notes: [],
  };
}

function detailRow(overrides: Partial<ParserDocumentRow> = {}): ParserDocumentRow {
  return {
    id: "doc-1",
    account_id: "acc-1",
    source_channel: "web_upload",
    input_kind: "xml",
    doc_type: "invoice",
    status: "needs_review",
    purpose: "parser",
    payment_request_id: null,
    contact_id: null,
    conversation_id: null,
    message_id: null,
    uploaded_by: null,
    storage_bucket: "parser-documents",
    storage_path: "account-acc-1/documents/doc-1.xml",
    original_filename: "factura-1001.xml",
    declared_mime: "application/xml",
    detected_mime: "application/xml",
    size_bytes: 2048,
    sha256: null,
    extraction_method: "xml",
    provider: null,
    model: null,
    prompt_tokens: null,
    completion_tokens: null,
    cost_usd: null,
    cost_cop: null,
    usd_cop_rate: null,
    cufe: "a".repeat(96),
    extracted: extractedDoc(),
    validation: {
      ok: false,
      checks: [],
      issues: [
        {
          code: "arithmetic_payable",
          severity: "error",
          field: "totals.payable_amount",
        },
        { code: "missing_cufe", severity: "warning", field: "cufe" },
      ],
      summary: { errors: 1, warnings: 1, info: 0 },
    },
    review_note: "Revisar total",
    reviewed_by: null,
    reviewed_at: null,
    attempts: 1,
    error_code: null,
    error_message: null,
    next_attempt_at: "2026-12-15T12:00:00.000Z",
    locked_at: null,
    locked_by: null,
    lease_until: null,
    retention_until: null,
    created_at: "2026-12-15T12:00:00.000Z",
    updated_at: "2026-12-15T12:00:00.000Z",
    ...overrides,
  };
}

const lineRows: ParserDocumentLineRow[] = [
  {
    id: "line-1",
    account_id: "acc-1",
    document_id: "doc-1",
    line_number: 1,
    description: "Servicio de prueba",
    item_code: "SERV-1",
    unit_code: "UN",
    quantity: 1,
    unit_price: 100,
    discount_amount: 0,
    charge_amount: 0,
    tax_base: 100,
    tax_rate: 19,
    tax_amount: 19,
    withholding_amount: 0,
    line_total: 119,
    tax_code: "01",
    taxes: null,
  },
];

describe("DocumentDetailContent — revisión editable (agent+)", () => {
  it("muestra campos, líneas, avisos localizados y acciones guardar/aprobar", () => {
    const html = render(
      <DocumentDetailContent
        document={detailRow()}
        lines={lineRows}
        fileUrl="/api/parser/documents/doc-1/file"
        canWrite
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain("factura-1001.xml");
    expect(html).toContain(esMessages.Parser.status.needs_review);
    expect(html).toContain(esMessages.Parser.detail.fields.title);
    expect(html).toContain(esMessages.Parser.detail.fields.supplier);
    expect(html).toContain("Proveedor SAS");
    expect(html).toContain("Cliente SA");
    expect(html).toContain("Servicio de prueba");
    expect(html).toContain(esMessages.Parser.detail.save);
    expect(html).toContain(esMessages.Parser.detail.approve);
    expect(html).toContain(esMessages.Parser.detail.lines.addLine);
    expect(html).toContain(esMessages.Parser.detail.fields.addTax);
    expect(html).toContain(esMessages.Parser.validation.arithmetic_payable);
    expect(html).toContain(esMessages.Parser.validation.missing_cufe);
    expect(html).toContain(esMessages.Parser.detail.reviewNote);
    expect(html).toContain("Revisar total");
    expect(html).toContain("/api/parser/documents/doc-1/file");
    expect(html).toContain(esMessages.Parser.detail.viewRaw);
    expect(html).not.toContain(esMessages.Parser.detail.readOnly);
  });

  it("viewer solo lectura: sin guardar, aprobar, agregar/eliminar líneas", () => {
    const html = render(
      <DocumentDetailContent
        document={detailRow()}
        lines={lineRows}
        fileUrl="/api/parser/documents/doc-1/file"
        canWrite={false}
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Parser.detail.readOnly);
    expect(html).not.toContain(esMessages.Parser.detail.save);
    expect(html).not.toContain(esMessages.Parser.detail.approve);
    expect(html).not.toContain(esMessages.Parser.detail.lines.addLine);
    expect(html).toContain("Proveedor SAS");
    expect(html).toContain("Servicio de prueba");
    expect(html).toContain("Revisar total");
  });

  it("failed muestra reintentar y aviso de estado; sin guardar ni aprobar", () => {
    const html = render(
      <DocumentDetailContent
        document={detailRow({
          status: "failed",
          extracted: null,
          validation: null,
          error_code: "pdf_no_text",
        })}
        lines={[]}
        fileUrl="/api/parser/documents/doc-1/file"
        canWrite
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Parser.detail.retry);
    expect(html).toContain(esMessages.Parser.detail.statusNote);
    expect(html).toContain(esMessages.Parser.detail.noExtraction);
    expect(html).toContain(esMessages.Parser.validation.pdf_no_text);
    expect(html).not.toContain(esMessages.Parser.detail.save);
    expect(html).not.toContain(esMessages.Parser.detail.approve);
  });

  it("approved queda bloqueado para edición aunque sea agent", () => {
    const html = render(
      <DocumentDetailContent
        document={detailRow({ status: "approved" })}
        lines={lineRows}
        fileUrl="/api/parser/documents/doc-1/file"
        canWrite
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Parser.status.approved);
    expect(html).toContain(esMessages.Parser.detail.statusNote);
    expect(html).not.toContain(esMessages.Parser.detail.save);
    expect(html).not.toContain(esMessages.Parser.detail.approve);
    expect(html).not.toContain(esMessages.Parser.detail.lines.addLine);
  });

  it("muestra metadatos de costo/modelo cuando existen", () => {
    const html = render(
      <DocumentDetailContent
        document={detailRow({
          input_kind: "image",
          detected_mime: "image/png",
          extraction_method: "llm_vision",
          provider: "openrouter",
          model: "google/gemini-3.8-flash",
          cost_usd: 0.0042,
          cost_cop: 168,
        })}
        lines={lineRows}
        fileUrl="/api/parser/documents/doc-1/file"
        canWrite
        onChanged={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Parser.detail.methodLlmVision);
    expect(html).toContain("openrouter");
    expect(html).toContain("google/gemini-3.8-flash");
    expect(html).toContain(esMessages.Parser.detail.cost);
    expect(html).toContain("168");
    expect(html).toContain('<img');
  });
});

describe("OriginalViewer y ValidationIssues", () => {
  it("PDF usa iframe y link de descarga", () => {
    const html = render(
      <OriginalViewer
        fileUrl="/api/parser/documents/doc-1/file"
        filename="factura.pdf"
        kind="pdf"
        mime="application/pdf"
      />,
    );
    expect(html).toContain("<iframe");
    expect(html).toContain('src="/api/parser/documents/doc-1/file"');
    expect(html).toContain(esMessages.Parser.detail.download);
  });

  it("imagen usa img con alt y XML ofrece contenido original", () => {
    const img = render(
      <OriginalViewer
        fileUrl="/api/parser/documents/doc-1/file"
        filename="foto.png"
        kind="image"
        mime="image/png"
      />,
    );
    expect(img).toContain("<img");
    expect(img).toContain('alt="foto.png"');
    const xml = render(
      <OriginalViewer
        fileUrl="/api/parser/documents/doc-1/file"
        filename="factura.xml"
        kind="xml"
        mime="application/xml"
      />,
    );
    expect(xml).toContain(esMessages.Parser.detail.viewRaw);
    expect(xml).toContain(esMessages.Parser.detail.noPreview);
  });

  it("sin issues muestra mensaje positivo", () => {
    const html = render(
      <ValidationIssues
        validation={{
          ok: true,
          checks: [],
          issues: [],
          summary: { errors: 0, warnings: 0, info: 0 },
        }}
      />,
    );
    expect(html).toContain(esMessages.Parser.detail.noIssues);
  });
});

describe("DocumentDetailView — SSR y locales", () => {
  it("estado inicial de carga con copy localizado", () => {
    const html = render(<DocumentDetailView id="doc-1" />);
    expect(html).toContain(esMessages.Parser.detail.loading);
    expect(html).toContain(esMessages.Parser.detail.back);
  });

  it("renderiza el detalle en los 4 locales sin claves crudas", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["es", esMessages],
      ["en", enMessages],
      ["pt", ptMessages],
      ["ko", koMessages],
    ];
    for (const [locale, messages] of cases) {
      const html = render(
        <DocumentDetailContent
          document={detailRow()}
          lines={lineRows}
          fileUrl="/api/parser/documents/doc-1/file"
          canWrite
          onChanged={vi.fn()}
        />,
        messages,
        locale,
      );
      expect(html, locale).not.toContain("Parser.");
      expect(html, locale).toContain("factura-1001.xml");
    }
  });
});
