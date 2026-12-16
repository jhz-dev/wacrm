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

import {
  createDianCreditNote,
  dianLineFormFromRow,
  dianWithholdingFormFromRates,
  sendDianInvoice,
} from "@/lib/dian/client";
import { CreditNoteContent } from "./credit-note-dialog";
import { SendInvoiceContent, type SendInvoiceContentProps } from "./send-invoice-dialog";
import {
  TEST_INVOICE_ID,
  buttonIsDisabled,
  detailFixture,
  invoiceFixture,
  itemFixture,
  renderWithIntl,
} from "./dian-test-fixtures.test-helper";
import { InvoiceDetailContent, InvoiceTimeline } from "./invoice-detail-view";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function sendProps(
  overrides: Partial<SendInvoiceContentProps> = {},
): SendInvoiceContentProps {
  return {
    invoice: invoiceFixture({
      status: "accepted",
      prefix: "FE",
      number: 42,
      total_cents: 119000,
      xml_path: "account-acc-1/invoices/inv/document.xml",
      pdf_path: "account-acc-1/invoices/inv/document.pdf",
    }),
    emailConfigured: true,
    conversations: [
      {
        id: "conv-1",
        contact_id: "contact-1",
        last_inbound_at: "2026-12-15T10:00:00.000Z",
      },
    ],
    conversationsLoading: false,
    conversationsError: false,
    channel: "whatsapp",
    onChannelChange: vi.fn(),
    conversationId: "conv-1",
    onConversationChange: vi.fn(),
    email: "cliente@example.test",
    onEmailChange: vi.fn(),
    sending: false,
    error: "",
    onCancel: vi.fn(),
    onSend: vi.fn(),
    ...overrides,
  };
}

describe("SendInvoiceContent — canales y configuración", () => {
  it("muestra WhatsApp con conversación y botón habilitado", () => {
    const html = renderWithIntl(<SendInvoiceContent {...sendProps()} />);
    expect(html).toContain(esMessages.Dian.delivery.title);
    expect(html).toContain(esMessages.Dian.delivery.whatsappHint);
    expect(html).toContain(esMessages.Dian.delivery.conversationLabel);
    expect(html).toContain("conv-1");
    expect(html).toContain(esMessages.Dian.delivery.sendWhatsapp);
    expect(buttonIsDisabled(html, esMessages.Dian.delivery.sendWhatsapp)).toBe(
      false,
    );
  });

  it("deshabilita WhatsApp sin conversación o con documentos pendientes", () => {
    const noConv = renderWithIntl(
      <SendInvoiceContent {...sendProps({ conversationId: "" })} />,
    );
    expect(buttonIsDisabled(noConv, esMessages.Dian.delivery.sendWhatsapp)).toBe(
      true,
    );

    const noDocs = renderWithIntl(
      <SendInvoiceContent
        {...sendProps({
          invoice: invoiceFixture({
            status: "accepted",
            xml_path: null,
            pdf_path: null,
          }),
        })}
      />,
    );
    expect(noDocs).toContain(esMessages.Dian.delivery.docsPending);
    expect(buttonIsDisabled(noDocs, esMessages.Dian.delivery.sendWhatsapp)).toBe(
      true,
    );
  });

  it("email prellenado habilita envío; sin configuración muestra aviso y deshabilita", () => {
    const ok = renderWithIntl(
      <SendInvoiceContent {...sendProps({ channel: "email" })} />,
    );
    expect(ok).toContain(esMessages.Dian.delivery.emailHint);
    expect(ok).toContain(esMessages.Dian.delivery.emailLabel);
    expect(ok).toContain('value="cliente@example.test"');
    expect(buttonIsDisabled(ok, esMessages.Dian.delivery.sendEmail)).toBe(false);

    const off = renderWithIntl(
      <SendInvoiceContent
        {...sendProps({ channel: "email", emailConfigured: false })}
      />,
    );
    expect(off).toContain(esMessages.Dian.delivery.emailConfigRequired);
    expect(buttonIsDisabled(off, esMessages.Dian.delivery.sendEmail)).toBe(true);
  });

  it("muestra error de envío y estado enviando", () => {
    const html = renderWithIntl(
      <SendInvoiceContent
        {...sendProps({
          error: esMessages.Dian.delivery.error,
          sending: true,
        })}
      />,
    );
    expect(html).toContain(esMessages.Dian.delivery.error);
    expect(html).toContain(esMessages.Dian.delivery.sending);
    expect(html).toContain("disabled");
  });

  it("renderiza en inglés sin claves crudas", () => {
    const html = renderWithIntl(
      <SendInvoiceContent {...sendProps()} />,
      enMessages,
      "en",
    );
    expect(html).toContain(enMessages.Dian.delivery.title);
    expect(html).not.toContain("Dian.delivery.");
  });
});

describe("CreditNoteContent — motivo, items y límite", () => {
  const baseInvoice = invoiceFixture({
    status: "accepted",
    prefix: "FE",
    number: 42,
    cufe: "a".repeat(96),
    total_cents: 119000,
  });
  const line = dianLineFormFromRow(itemFixture());
  const withholdings = dianWithholdingFormFromRates({});

  it("deshabilita submit sin motivo y lo habilita con motivo y monto válido", () => {
    const empty = renderWithIntl(
      <CreditNoteContent
        invoice={baseInvoice}
        lines={[line]}
        withholdings={withholdings}
        reason=""
        onReasonChange={vi.fn()}
        onChangeLines={vi.fn()}
        onChangeWithholdings={vi.fn()}
        submitting={false}
        error=""
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(empty).toContain(esMessages.Dian.creditNote.title);
    expect(empty).toContain(esMessages.Dian.creditNote.reasonRequired);
    expect(empty).toContain(esMessages.Dian.creditNote.originalTotal);
    expect(buttonIsDisabled(empty, esMessages.Dian.creditNote.submit)).toBe(
      true,
    );

    const valid = renderWithIntl(
      <CreditNoteContent
        invoice={baseInvoice}
        lines={[line]}
        withholdings={withholdings}
        reason="Devolución parcial"
        onReasonChange={vi.fn()}
        onChangeLines={vi.fn()}
        onChangeWithholdings={vi.fn()}
        submitting={false}
        error=""
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(valid).toContain("Devolución parcial");
    expect(valid).toContain(esMessages.Dian.creditNote.creditTotal);
    expect(buttonIsDisabled(valid, esMessages.Dian.creditNote.submit)).toBe(
      false,
    );
  });

  it("bloquea totales que superan la factura original", () => {
    const html = renderWithIntl(
      <CreditNoteContent
        invoice={baseInvoice}
        lines={[{ ...line, quantity: "2" }]}
        withholdings={withholdings}
        reason="Exceso"
        onReasonChange={vi.fn()}
        onChangeLines={vi.fn()}
        onChangeWithholdings={vi.fn()}
        submitting={false}
        error=""
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Dian.creditNote.exceedsOriginal);
    expect(buttonIsDisabled(html, esMessages.Dian.creditNote.submit)).toBe(true);
  });

  it("renderiza en inglés y muestra errores de servidor", () => {
    const html = renderWithIntl(
      <CreditNoteContent
        invoice={baseInvoice}
        lines={[line]}
        withholdings={withholdings}
        reason="Refund"
        onReasonChange={vi.fn()}
        onChangeLines={vi.fn()}
        onChangeWithholdings={vi.fn()}
        submitting={false}
        error="Server error"
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
      />,
      enMessages,
      "en",
    );
    expect(html).toContain(enMessages.Dian.creditNote.title);
    expect(html).toContain("Server error");
    expect(html).not.toContain("Dian.creditNote.");
  });
});

describe("acciones accepted en InvoiceDetailContent", () => {
  it("agent ve Enviar WhatsApp/email y Nota crédito", () => {
    const detail = detailFixture({
      status: "accepted",
      cufe: "a".repeat(96),
      xml_path: "account-acc-1/invoices/inv/document.xml",
      pdf_path: "account-acc-1/invoices/inv/document.pdf",
    });
    const html = renderWithIntl(
      <InvoiceDetailContent
        detail={detail}
        canWrite
        isAdmin={false}
        contactId="contact-1"
        contact={{ id: "contact-1", name: "Cliente", phone: "300", email: "c@example.test" }}
        profile={null}
        profileLoading={false}
        profileError={false}
        profileEditing={false}
        onContactSelect={vi.fn()}
        onProfileEditingChange={vi.fn()}
        onProfileSaved={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(html).toContain(esMessages.Dian.delivery.triggerWhatsapp);
    expect(html).toContain(esMessages.Dian.delivery.triggerEmail);
    expect(html).toContain(esMessages.Dian.creditNote.trigger);
  });

  it("timeline muestra evento de entrega fallida con código", () => {
    const html = renderWithIntl(
      <InvoiceTimeline
        events={[
          {
            id: "ev-1",
            account_id: "acc-1",
            invoice_id: TEST_INVOICE_ID,
            event_type: "delivery_failed",
            provider_event_id: null,
            payload: { channel: "email", error_code: "email_not_configured" },
            signature_verified: false,
            processed_at: null,
            processing_error: null,
            created_at: "2026-12-15T00:00:00.000Z",
          },
        ]}
      />,
    );
    expect(html).toContain(esMessages.Dian.delivery.channelEmail);
    expect(html).toContain(esMessages.Dian.errors.email_not_configured);
  });
});

describe("client delivery/credit note API helpers", () => {
  it("sendDianInvoice POSTs channel payload and returns job status", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          job_id: "job-1",
          status: "pending",
          channel: "whatsapp",
          replayed: false,
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendDianInvoice("inv-1", {
      channel: "whatsapp",
      conversationId: "conv-1",
      requestId: "req-1",
    });
    expect(result.job_id).toBe("job-1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/dian/invoices/inv-1/send");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      channel: "whatsapp",
      conversationId: "conv-1",
      requestId: "req-1",
    });
  });

  it("createDianCreditNote POSTs reason/items/idempotency and returns draft", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          invoice: { id: "cn-1", document_type: "credit_note" },
          items: [],
          replayed: false,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await createDianCreditNote("inv-1", {
      reason: "Devolución",
      items: [
        {
          description: "Servicio",
          quantity: 1,
          unitPriceCents: 5000,
          taxType: "iva",
          taxRateBp: 1900,
        },
      ],
      idempotencyKey: "cn-key",
    });
    expect(result.invoice.id).toBe("cn-1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/dian/invoices/inv-1/credit-note");
    expect(JSON.parse(String(init.body))).toMatchObject({
      reason: "Devolución",
      idempotencyKey: "cn-key",
    });
  });
});
