import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import enMessages from "../../../messages/en.json";
import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    children,
  }: {
    open?: boolean;
    children?: React.ReactNode;
  }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogDescription: ({ children }: { children?: React.ReactNode }) => (
    <p>{children}</p>
  ),
  DialogFooter: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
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

import { InvoicesTable, InvoicesView, NewInvoiceDialog } from "./invoices-view";
import { InvoiceItemsEditor } from "./invoice-items-editor";
import {
  TEST_INVOICE_ID,
  buttonIsDisabled,
  invoiceFixture,
  renderWithIntl,
} from "./dian-test-fixtures.test-helper";

afterEach(() => {
  h.auth.accountRole = "agent";
  h.auth.profileLoading = false;
});

describe("InvoicesTable — listado, badges y totales", () => {
  it("muestra número, contacto, fecha, tipo, total COP, estado, CUFE corto y link", () => {
    const cufe = `${"a".repeat(8)}${"b".repeat(80)}${"c".repeat(8)}`;
    const html = renderWithIntl(
      <InvoicesTable
        invoices={[
          invoiceFixture({
            status: "accepted",
            prefix: "SETT",
            number: 42,
            cufe,
            total_cents: 1190000,
            contact_id: "contact-1",
          }),
        ]}
        contactNames={{ "contact-1": "Cliente SAS" }}
      />,
    );
    expect(html).toContain("SETT-42");
    expect(html).toContain("Cliente SAS");
    expect(html).toContain("$ 11.900,00");
    expect(html).toContain(esMessages.Dian.invoiceStatus.accepted);
    expect(html).toContain(esMessages.Dian.documentTypes.invoice);
    expect(html).toContain("aaaaaaaa…cccccccc");
    expect(html).toContain(`href="/facturacion/${TEST_INVOICE_ID}"`);
    expect(html).toContain(esMessages.Dian.invoices.view);
  });

  it("muestra borrador sin número y CUFE vacío como guion", () => {
    const html = renderWithIntl(
      <InvoicesTable invoices={[invoiceFixture({ status: "draft" })]} />,
    );
    expect(html).toContain(esMessages.Dian.invoices.noNumber);
    expect(html).toContain(esMessages.Dian.invoiceStatus.draft);
    expect(html).toContain("—");
  });

  it("muestra todos los badges de estado", () => {
    const statuses = [
      "draft",
      "queued",
      "submitted",
      "accepted",
      "rejected",
      "cancelled",
      "failed",
    ] as const;
    const html = renderWithIntl(
      <InvoicesTable
        invoices={statuses.map((status, index) =>
          invoiceFixture({ id: `inv-${index}`, status }),
        )}
      />,
    );
    for (const status of statuses) {
      expect(html).toContain(esMessages.Dian.invoiceStatus[status]);
    }
  });
});

describe("InvoicesView — SSR, roles y gating", () => {
  it("agent ve Nueva factura y no ve aviso de solo lectura ni ajustes", () => {
    const html = renderWithIntl(<InvoicesView />);
    expect(html).toContain(esMessages.Dian.invoices.title);
    expect(html).toContain(esMessages.Dian.invoices.loading);
    expect(html).toContain(esMessages.Dian.invoices.newInvoice);
    expect(html).not.toContain(esMessages.Dian.invoices.readOnly);
    expect(html).not.toContain(esMessages.Dian.invoices.settingsLink);
  });

  it("viewer ve aviso de solo lectura y no ve Nueva factura", () => {
    h.auth.accountRole = "viewer";
    const html = renderWithIntl(<InvoicesView />);
    expect(html).toContain(esMessages.Dian.invoices.readOnly);
    expect(html).not.toContain(esMessages.Dian.invoices.newInvoice);
  });

  it("admin ve enlace a /settings/dian", () => {
    h.auth.accountRole = "admin";
    const html = renderWithIntl(<InvoicesView />);
    expect(html).toContain('href="/settings/dian"');
    expect(html).toContain(esMessages.Dian.invoices.settingsLink);
  });

  it("filtros y búsqueda presentes con etiquetas", () => {
    const html = renderWithIntl(<InvoicesView />);
    for (const key of [
      "search",
      "status",
      "type",
      "from",
      "to",
      "clear",
    ] as const) {
      expect(html).toContain(esMessages.Dian.invoices.filters[key]);
    }
  });
});

describe("NewInvoiceDialog — creación de borrador", () => {
  it("muestra contacto, campos opcionales, ítems, retenciones y vista previa", () => {
    const html = renderWithIntl(
      <NewInvoiceDialog onClose={vi.fn()} onCreated={vi.fn()} />,
    );
    expect(html).toContain(esMessages.Dian.invoices.create.title);
    expect(html).toContain(
      esMessages.Dian.invoices.create.contactSearchPlaceholder,
    );
    expect(html).toContain(esMessages.Dian.invoices.create.dealId);
    expect(html).toContain(esMessages.Dian.invoices.create.conversationId);
    expect(html).toContain(esMessages.Dian.invoices.items.title);
    expect(html).toContain(esMessages.Dian.invoices.withholdings.title);
    expect(html).toContain(esMessages.Dian.invoices.preview.error);
    expect(html).toContain(esMessages.Dian.invoices.create.saveDraft);
    expect(
      buttonIsDisabled(html, esMessages.Dian.invoices.create.saveDraft),
    ).toBe(true);
  });

  it("renderiza en inglés sin claves crudas", () => {
    const html = renderWithIntl(
      <NewInvoiceDialog onClose={vi.fn()} onCreated={vi.fn()} />,
      enMessages,
      "en",
    );
    expect(html).toContain(enMessages.Dian.invoices.create.title);
    expect(html).not.toContain("Dian.invoices.");
  });
});

describe("InvoiceItemsEditor — ítems, impuestos, retenciones y totales", () => {
  it("calcula la vista previa con IVA 19% y muestra todos los impuestos", () => {
    const html = renderWithIntl(
      <InvoiceItemsEditor
        lines={[
          {
            key: "l1",
            description: "Servicio",
            itemCode: "SERV-1",
            quantity: "1",
            unitPrice: "1000",
            discount: "0",
            taxType: "iva",
            taxRatePercent: "19",
          },
        ]}
        withholdings={{ income: "0", iva: "0", ica: "0" }}
        onChangeLines={vi.fn()}
        onChangeWithholdings={vi.fn()}
      />,
    );
    expect(html).toContain("Servicio");
    expect(html).toContain("$ 1.000,00");
    expect(html).toContain("$ 190,00");
    expect(html).toContain("$ 1.190,00");
    expect(html).toContain(esMessages.Dian.taxTypes.iva);
    expect(html).toContain(esMessages.Dian.taxTypes.exempt);
    expect(html).toContain(esMessages.Dian.taxTypes.excluded);
  });

  it("muestra error de vista previa localizado si faltan datos", () => {
    const html = renderWithIntl(
      <InvoiceItemsEditor
        lines={[
          {
            key: "l1",
            description: "",
            itemCode: "",
            quantity: "1",
            unitPrice: "0",
            discount: "0",
            taxType: "iva",
            taxRatePercent: "19",
          },
        ]}
        withholdings={{ income: "0", iva: "0", ica: "0" }}
        onChangeLines={vi.fn()}
        onChangeWithholdings={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Dian.invoices.preview.error);
    expect(html).toContain(esMessages.Dian.errors.invalid_description);
  });
});
