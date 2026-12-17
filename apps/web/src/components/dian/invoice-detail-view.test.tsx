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

import {
  InvoiceDetailContent,
  InvoiceDetailView,
  InvoiceTimeline,
} from "./invoice-detail-view";
import { ConfirmInvoiceContent } from "./confirm-invoice-dialog";
import {
  TEST_CONTACT_ID,
  TEST_INVOICE_ID,
  detailFixture,
  invoiceFixture,
  itemFixture,
  profileFixture,
  renderWithIntl,
} from "./dian-test-fixtures.test-helper";

afterEach(() => {
  h.auth.accountRole = "agent";
  h.auth.profileLoading = false;
});

function contentProps(
  detail = detailFixture(),
  overrides: Partial<React.ComponentProps<typeof InvoiceDetailContent>> = {},
): React.ComponentProps<typeof InvoiceDetailContent> {
  return {
    detail,
    canWrite: true,
    isAdmin: false,
    contactId: TEST_CONTACT_ID,
    contact: { id: TEST_CONTACT_ID, name: "Cliente SAS", phone: "3001112233" },
    profile: profileFixture(),
    profileLoading: false,
    profileError: false,
    profileEditing: false,
    onContactSelect: vi.fn(),
    onProfileEditingChange: vi.fn(),
    onProfileSaved: vi.fn(),
    onRefresh: vi.fn(),
    ...overrides,
  };
}

describe("InvoiceDetailContent — borrador y roles", () => {
  it("agent ve editor, confirmar, cancelar borrador; no ve eliminar", () => {
    const html = renderWithIntl(
      <InvoiceDetailContent {...contentProps()} />,
    );
    expect(html).toContain(esMessages.Dian.invoiceStatus.draft);
    expect(html).toContain(esMessages.Dian.invoices.detail.editTitle);
    expect(html).toContain(esMessages.Dian.invoices.detail.confirmButton);
    expect(html).toContain(esMessages.Dian.invoices.detail.cancelDraft);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.deleteDraft);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.readOnly);
    expect(html).toContain("Cliente SAS");
    expect(html).toContain("Servicio de prueba");
  });

  it("viewer solo lectura: sin confirmar, cancelar, guardar ni borrar", () => {
    const html = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detailFixture(), {
          canWrite: false,
          isAdmin: false,
        })}
      />,
    );
    expect(html).toContain(esMessages.Dian.invoices.detail.readOnly);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.confirmButton);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.cancelDraft);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.deleteDraft);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.save);
    expect(html).toContain("disabled");
  });

  it("admin ve eliminar borrador", () => {
    const html = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detailFixture(), { isAdmin: true })}
      />,
    );
    expect(html).toContain(esMessages.Dian.invoices.detail.deleteDraft);
  });

  it("muestra formulario de perfil fiscal cuando falta", () => {
    const html = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detailFixture(), {
          profile: null,
          profileEditing: true,
        })}
      />,
    );
    expect(html).toContain(esMessages.Dian.contactProfile.title);
    expect(html).toContain(esMessages.Dian.contactProfile.fields.docNumber);
  });
});

describe("InvoiceDetailContent — estados emitidos", () => {
  it("accepted muestra CUFE, descargas, QR, timeline y notas D5", () => {
    const cufe = "a".repeat(96);
    const detail = detailFixture(
      {
        status: "accepted",
        prefix: "SETT",
        number: 42,
        cufe,
        qr_url: "https://example.test/qr",
        provider: "matias",
        provider_environment: "test",
        provider_document_id: "doc-1",
        accepted_at: "2026-12-15T02:00:00.000Z",
        xml_path: "account-acc-1/invoices/inv/document.xml",
        pdf_path: "account-acc-1/invoices/inv/document.pdf",
      },
      {
        events: [
          {
            id: "ev-1",
            account_id: "acc-1",
            invoice_id: TEST_INVOICE_ID,
            event_type: "accepted",
            provider_event_id: null,
            payload: {},
            signature_verified: true,
            processed_at: null,
            processing_error: null,
            created_at: "2026-12-15T02:00:00.000Z",
          },
        ],
      },
    );
    const html = renderWithIntl(<InvoiceDetailContent {...contentProps(detail)} />);
    expect(html).toContain("SETT-42");
    expect(html).toContain(cufe);
    expect(html).toContain(esMessages.Dian.invoices.detail.downloadXml);
    expect(html).toContain(esMessages.Dian.invoices.detail.downloadPdf);
    expect(html).toContain(
      `/api/dian/invoices/${TEST_INVOICE_ID}/file?kind=xml`,
    );
    expect(html).toContain(
      `/api/dian/invoices/${TEST_INVOICE_ID}/file?kind=pdf`,
    );
    expect(html).toContain('href="https://example.test/qr"');
    expect(html).toContain(esMessages.Dian.events.accepted);
    expect(html).toContain(esMessages.Dian.delivery.triggerWhatsapp);
    expect(html).toContain(esMessages.Dian.delivery.triggerEmail);
    expect(html).toContain(esMessages.Dian.creditNote.trigger);
    expect(html).not.toContain(
      esMessages.Dian.invoices.detail.deliveryComingSoon,
    );
    expect(html).not.toContain(
      esMessages.Dian.invoices.detail.creditNoteComingSoon,
    );
    expect(html).not.toContain(esMessages.Dian.invoices.detail.confirmButton);
  });

  it("accepted: viewer no ve acciones de envío/nota crédito; email deshabilitado sin config", () => {
    const cufe = "a".repeat(96);
    const detail = detailFixture({
      status: "accepted",
      prefix: "SETT",
      number: 42,
      cufe,
      xml_path: "account-acc-1/invoices/inv/document.xml",
      pdf_path: "account-acc-1/invoices/inv/document.pdf",
    });
    const viewerHtml = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detail, { canWrite: false, isAdmin: false })}
      />,
    );
    expect(viewerHtml).not.toContain(esMessages.Dian.delivery.triggerWhatsapp);
    expect(viewerHtml).not.toContain(esMessages.Dian.delivery.triggerEmail);
    expect(viewerHtml).not.toContain(esMessages.Dian.creditNote.trigger);

    const emailOff = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(
          { ...detail, delivery: { emailConfigured: false } },
          { canWrite: true },
        )}
      />,
    );
    expect(emailOff).toContain(esMessages.Dian.delivery.triggerEmail);
    const idx = emailOff.indexOf(esMessages.Dian.delivery.triggerEmail);
    const start = emailOff.lastIndexOf("<button", idx);
    const tag = emailOff.slice(start, emailOff.indexOf(">", start) + 1);
    expect(tag).toContain("disabled");
    expect(emailOff).toContain(esMessages.Dian.delivery.triggerWhatsapp);
  });

  it("accepted credit note no muestra acción de nota crédito", () => {
    const detail = detailFixture({
      status: "accepted",
      document_type: "credit_note",
      cufe: "a".repeat(96),
      xml_path: "account-acc-1/invoices/inv/document.xml",
      pdf_path: "account-acc-1/invoices/inv/document.pdf",
    });
    const html = renderWithIntl(<InvoiceDetailContent {...contentProps(detail)} />);
    expect(html).toContain(esMessages.Dian.delivery.triggerWhatsapp);
    expect(html.includes(`</svg>${esMessages.Dian.creditNote.trigger}</button>`)).toBe(
      false,
    );
  });

  it("timeline de entrega muestra canal y error localizado", () => {
    const html = renderWithIntl(
      <InvoiceTimeline
        events={[
          {
            id: "ev-d1",
            account_id: "acc-1",
            invoice_id: TEST_INVOICE_ID,
            event_type: "delivery_failed",
            provider_event_id: null,
            payload: {
              channel: "whatsapp",
              error_code: "outside_window",
            },
            signature_verified: false,
            processed_at: null,
            processing_error: null,
            created_at: "2026-12-15T00:00:00.000Z",
          },
          {
            id: "ev-d2",
            account_id: "acc-1",
            invoice_id: TEST_INVOICE_ID,
            event_type: "delivery_sent",
            provider_event_id: null,
            payload: { channel: "email" },
            signature_verified: false,
            processed_at: null,
            processing_error: null,
            created_at: "2026-12-15T01:00:00.000Z",
          },
        ]}
      />,
    );
    expect(html).toContain(esMessages.Dian.events.delivery_failed);
    expect(html).toContain(esMessages.Dian.delivery.channelWhatsapp);
    expect(html).toContain(esMessages.Dian.errors.outside_window);
    expect(html).toContain(esMessages.Dian.events.delivery_sent);
    expect(html).toContain(esMessages.Dian.delivery.channelEmail);
  });

  it("accepted sin documentos muestra aviso de documentos pendientes", () => {
    const detail = detailFixture({ status: "accepted", cufe: "b".repeat(96) });
    const html = renderWithIntl(<InvoiceDetailContent {...contentProps(detail)} />);
    expect(html).toContain(esMessages.Dian.invoices.detail.docsPending);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.downloadXml);
  });

  it("queued/submitted muestra aviso y reconciliar solo admin en submitted", () => {
    const queued = detailFixture({ status: "queued" });
    const queuedHtml = renderWithIntl(
      <InvoiceDetailContent {...contentProps(queued)} />,
    );
    expect(queuedHtml).toContain(esMessages.Dian.invoices.detail.queuedNote);
    expect(queuedHtml).not.toContain(esMessages.Dian.invoices.detail.reconcile);

    const submitted = detailFixture({ status: "submitted" });
    const agentHtml = renderWithIntl(
      <InvoiceDetailContent {...contentProps(submitted)} />,
    );
    expect(agentHtml).toContain(
      esMessages.Dian.invoices.detail.submittedNote,
    );
    expect(agentHtml).not.toContain(esMessages.Dian.invoices.detail.reconcile);

    const adminHtml = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(submitted, { isAdmin: true })}
      />,
    );
    expect(adminHtml).toContain(esMessages.Dian.invoices.detail.reconcile);
  });

  it("rejected muestra motivo y crear corregida (agent); viewer no", () => {
    const detail = detailFixture({
      status: "rejected",
      error_code: "provider_rejected",
      error_message: "NIT inválido reportado por DIAN",
    });
    const agentHtml = renderWithIntl(
      <InvoiceDetailContent {...contentProps(detail)} />,
    );
    expect(agentHtml).toContain(esMessages.Dian.invoices.detail.rejectionTitle);
    expect(agentHtml).toContain("NIT inválido reportado por DIAN");
    expect(agentHtml).toContain(
      esMessages.Dian.invoices.detail.createCorrected,
    );

    const viewerHtml = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detail, { canWrite: false })}
      />,
    );
    expect(viewerHtml).not.toContain(
      esMessages.Dian.invoices.detail.createCorrected,
    );
  });

  it("failed normal permite reintentar (agent) y muestra error localizado", () => {
    const detail = detailFixture({
      status: "failed",
      error_code: "config_not_ready",
      error_message: "No config",
    });
    const html = renderWithIntl(<InvoiceDetailContent {...contentProps(detail)} />);
    expect(html).toContain(esMessages.Dian.invoices.detail.failedTitle);
    expect(html).toContain(esMessages.Dian.errors.config_not_ready);
    expect(html).toContain(esMessages.Dian.invoices.detail.retry);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.reconcile);
  });

  it("submission_uncertain exige admin para reconciliar; agent no ve botón", () => {
    const detail = detailFixture({
      status: "failed",
      error_code: "submission_uncertain",
      error_message: "Timeout",
    });
    const agentHtml = renderWithIntl(
      <InvoiceDetailContent {...contentProps(detail)} />,
    );
    expect(agentHtml).toContain(
      esMessages.Dian.invoices.detail.submissionUncertainTitle,
    );
    expect(agentHtml).toContain(
      esMessages.Dian.invoices.detail.submissionUncertainAdminOnly,
    );
    expect(agentHtml).not.toContain(esMessages.Dian.invoices.detail.reconcile);
    expect(agentHtml).not.toContain(
      esMessages.Dian.invoices.detail.retry,
    );

    const adminHtml = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detail, { isAdmin: true })}
      />,
    );
    expect(adminHtml).toContain(esMessages.Dian.invoices.detail.reconcile);
  });

  it("cancelled muestra aviso correspondiente", () => {
    const html = renderWithIntl(
      <InvoiceDetailContent
        {...contentProps(detailFixture({ status: "cancelled" }))}
      />,
    );
    expect(html).toContain(esMessages.Dian.invoices.detail.cancelledNote);
  });

  it("renderiza timeline con eventos desconocidos sin romper", () => {
    const html = renderWithIntl(
      <InvoiceTimeline
        events={[
          {
            id: "ev-x",
            account_id: "acc-1",
            invoice_id: TEST_INVOICE_ID,
            event_type: "custom_event",
            provider_event_id: null,
            payload: {},
            signature_verified: false,
            processed_at: null,
            processing_error: null,
            created_at: "2026-12-15T00:00:00.000Z",
          },
        ]}
      />,
    );
    expect(html).toContain("custom_event");
  });

  it("renderiza en inglés sin claves crudas", () => {
    const html = renderWithIntl(
      <InvoiceDetailContent {...contentProps()} />,
      enMessages,
      "en",
    );
    expect(html).toContain(enMessages.Dian.invoices.detail.editTitle);
    expect(html).not.toContain("Dian.invoices.");
  });
});

describe("ConfirmInvoiceContent — confirmación explícita obligatoria", () => {
  const base = {
    invoice: invoiceFixture(),
    items: [itemFixture()],
    config: detailFixture().config ?? null,
    contactName: "Cliente SAS",
    profile: profileFixture(),
    onConfirmedChange: vi.fn(),
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
    confirming: false,
    error: "",
  };

  it("botón deshabilitado sin checkbox marcado y habilitado con confirmación", () => {
    const unchecked = renderWithIntl(
      <ConfirmInvoiceContent {...base} confirmed={false} />,
    );
    expect(unchecked).toContain(esMessages.Dian.invoices.confirm.title);
    expect(unchecked).toContain(esMessages.Dian.invoices.confirm.checkbox);
    expect(unchecked).toContain(esMessages.Dian.taxTypes.iva);
    expect(unchecked).toContain("$ 1.190,00");
    expect(unchecked).toContain(esMessages.Dian.environments.test);
    expect(unchecked).toContain(esMessages.Dian.invoices.confirm.testWarning);
    const disabledTag = unchecked.slice(
      unchecked.indexOf('data-testid="dian-confirm-submit"') - 160,
      unchecked.indexOf('data-testid="dian-confirm-submit"') + 40,
    );
    expect(disabledTag).toContain("disabled");

    const checked = renderWithIntl(
      <ConfirmInvoiceContent {...base} confirmed />,
    );
    const enabledTag = checked.slice(
      checked.indexOf('data-testid="dian-confirm-submit"') - 160,
      checked.indexOf('data-testid="dian-confirm-submit"') + 40,
    );
    expect(enabledTag).not.toContain("disabled");
    expect(checked).toContain(esMessages.Dian.invoices.confirm.confirm);
  });

  it("advierte en producción y muestra errores 409", () => {
    const html = renderWithIntl(
      <ConfirmInvoiceContent
        {...base}
        config={{
          status: "ready",
          environment: "prod",
          legalName: "Emisor SAS",
          nit: "900123456",
          dv: "8",
        }}
        confirmed
        error="La configuración DIAN no está lista."
      />,
    );
    expect(html).toContain(esMessages.Dian.environments.prod);
    expect(html).toContain(esMessages.Dian.invoices.confirm.prodWarning);
    expect(html).toContain("La configuración DIAN no está lista.");
  });

  it("InvoiceDetailView muestra loading inicial fail-closed", () => {
    const html = renderWithIntl(<InvoiceDetailView id={TEST_INVOICE_ID} />);
    expect(html).toContain(esMessages.Dian.invoices.detail.loading);
    expect(html).not.toContain(esMessages.Dian.invoices.detail.confirmButton);
  });
});
