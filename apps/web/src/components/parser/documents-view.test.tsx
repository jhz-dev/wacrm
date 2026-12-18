import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";
import type { ParserDocumentRow } from "@/lib/parser/client";
import { FeatureFlagsProvider } from "@/components/providers/feature-flags-provider";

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

import { DocumentsTable, DocumentsView } from "./documents-view";
import DocumentosPage from "../../app/(dashboard)/documentos/page";
import DocumentoDetailPage from "../../app/(dashboard)/documentos/[id]/page";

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

function row(overrides: Partial<ParserDocumentRow> = {}): ParserDocumentRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    account_id: "acc-1",
    source_channel: "web_upload",
    input_kind: "xml",
    doc_type: "invoice",
    status: "parsed",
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
    cufe: null,
    extracted: {
      document_type: "invoice",
      ubl_version: null,
      customization_id: null,
      invoice_type_code: null,
      prefix: "SET",
      number: "1001",
      issue_date: "2026-12-15",
      issue_time: null,
      cufe: null,
      currency: "COP",
      supplier: {
        name: "Proveedor SAS",
        id_type: "NIT",
        id_number: "900123456",
        check_digit: null,
        address: null,
        city: null,
        department: null,
        country: null,
        tax_level_code: null,
        tax_scheme: null,
      },
      customer: null,
      totals: {
        line_extension: "100.00",
        tax_exclusive: "100.00",
        tax_inclusive: "119.00",
        allowance_total: "0.00",
        charge_total: "0.00",
        prepaid_amount: "0.00",
        payable_amount: "119.00",
      },
      taxes: [],
      withholdings: [],
      lines: [],
      payment_means: [],
      payment_terms: null,
      referenced_invoice: null,
      referenced_cufe: null,
      discrepancy_response: null,
      notes: [],
    },
    validation: null,
    review_note: null,
    reviewed_by: null,
    reviewed_at: null,
    attempts: 0,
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

const handlers = { onRetry: vi.fn(), onDelete: vi.fn() };

afterEach(() => {
  h.auth.accountRole = "agent";
  h.auth.profileLoading = false;
  __resetFeatureFlagsCacheForTests();
});

describe("DocumentsTable — listado, estados y roles", () => {
  it("renderiza archivo, emisor, número, total, estado, canal y link al detalle", () => {
    const html = render(
      <DocumentsTable
        documents={[row()]}
        canWrite
        canDelete={false}
        {...handlers}
      />,
    );
    expect(html).toContain("factura-1001.xml");
    expect(html).toContain("Proveedor SAS");
    expect(html).toContain("SET-1001");
    expect(html).toContain("119.00 COP");
    expect(html).toContain(esMessages.Parser.status.parsed);
    expect(html).toContain(esMessages.Parser.channel.web_upload);
    expect(html).toContain(
      'href="/documentos/11111111-1111-4111-8111-111111111111"',
    );
    expect(html).toContain(esMessages.Parser.list.view);
    expect(html).not.toContain(esMessages.Parser.list.delete);
  });

  it("muestra todos los badges de estado", () => {
    const statuses: ParserDocumentRow["status"][] = [
      "queued",
      "processing",
      "parsed",
      "needs_review",
      "approved",
      "exported",
      "failed",
    ];
    const html = render(
      <DocumentsTable
        documents={statuses.map((status, index) =>
          row({
            id: `doc-${index}`,
            status,
            original_filename: `doc-${status}.xml`,
          }),
        )}
        canWrite={false}
        canDelete={false}
        {...handlers}
      />,
    );
    for (const status of statuses) {
      expect(html).toContain(esMessages.Parser.status[status]);
    }
  });

  it("viewer no ve reintentar ni eliminar", () => {
    const html = render(
      <DocumentsTable
        documents={[row({ status: "failed" })]}
        canWrite={false}
        canDelete={false}
        {...handlers}
      />,
    );
    expect(html).toContain(esMessages.Parser.status.failed);
    expect(html).toContain(esMessages.Parser.list.view);
    expect(html).not.toContain(esMessages.Parser.list.retry);
    expect(html).not.toContain(esMessages.Parser.list.delete);
  });

  it("agent ve reintentar en failed pero no eliminar", () => {
    const html = render(
      <DocumentsTable
        documents={[row({ status: "failed" })]}
        canWrite
        canDelete={false}
        {...handlers}
      />,
    );
    expect(html).toContain(esMessages.Parser.list.retry);
    expect(html).not.toContain(esMessages.Parser.list.delete);
  });

  it("admin ve eliminar y reintentar", () => {
    const html = render(
      <DocumentsTable
        documents={[row({ status: "failed" })]}
        canWrite
        canDelete
        {...handlers}
      />,
    );
    expect(html).toContain(esMessages.Parser.list.retry);
    expect(html).toContain(esMessages.Parser.list.delete);
  });
});

describe("DocumentsView — SSR y gating de rol", () => {
  it("agent ve zona de subida múltiple, límites y exportar; estado de carga", () => {
    const html = render(<DocumentsView />);
    expect(html).toContain(esMessages.Parser.list.title);
    expect(html).toContain(esMessages.Parser.list.loading);
    expect(html).toContain(esMessages.Parser.list.export);
    expect(html).toContain(esMessages.Parser.list.uploadHint);
    expect(html).toContain(esMessages.Parser.list.uploadLimits);
    expect(html).toContain("multiple");
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".xml,.zip,.pdf');
    expect(html).not.toContain(esMessages.Parser.list.readOnly);
  });

  it("viewer ve aviso de solo lectura y no ve subir ni exportar", () => {
    h.auth.accountRole = "viewer";
    const html = render(<DocumentsView />);
    expect(html).toContain(esMessages.Parser.list.readOnly);
    expect(html).not.toContain(esMessages.Parser.list.uploadHint);
    expect(html).not.toContain(esMessages.Parser.list.export);
    expect(html).not.toContain('type="file"');
  });
});

describe("páginas /documentos — flag global y gate de módulo", () => {
  it("con parser_enabled apagado muestra estado no disponible sin datos", async () => {
    __setFeatureFlagForTests("parser_enabled", false);
    const html = render(await DocumentosPage());
    expect(html).toContain(esMessages.Parser.gate.disabledTitle);
    expect(html).not.toContain(esMessages.Parser.list.uploadHint);
    expect(html).not.toContain(esMessages.Parser.list.export);
  });

  it("con parser_enabled encendido muestra skeleton mientras carga y upgrade con módulo denegado", async () => {
    __setFeatureFlagForTests("parser_enabled", true);
    const loading = render(await DocumentosPage());
    expect(loading).toContain('role="status"');
    expect(loading).not.toContain(esMessages.Parser.gate.upgradeTitle);
    expect(loading).not.toContain(esMessages.Parser.list.uploadHint);

    const denied = render(
      <FeatureFlagsProvider initialFeatures={{ parser: false }}>
        {await DocumentosPage()}
      </FeatureFlagsProvider>,
    );
    expect(denied).toContain(esMessages.Parser.gate.upgradeTitle);
    expect(denied).not.toContain(esMessages.Parser.list.uploadHint);
  });

  it("detalle: apagado muestra disabled; encendido skeleton/upgrade fail-closed", async () => {
    __setFeatureFlagForTests("parser_enabled", false);
    const disabled = await DocumentoDetailPage({
      params: Promise.resolve({ id: "doc-1" }),
    });
    expect(render(disabled)).toContain(esMessages.Parser.gate.disabledTitle);

    __setFeatureFlagForTests("parser_enabled", true);
    const gated = await DocumentoDetailPage({
      params: Promise.resolve({ id: "doc-1" }),
    });
    const loading = render(gated);
    expect(loading).toContain('role="status"');
    expect(loading).not.toContain(esMessages.Parser.gate.upgradeTitle);
    expect(loading).not.toContain(esMessages.Parser.detail.loading);

    const denied = render(
      <FeatureFlagsProvider initialFeatures={{ parser: false }}>
        {gated}
      </FeatureFlagsProvider>,
    );
    expect(denied).toContain(esMessages.Parser.gate.upgradeTitle);
  });
});
