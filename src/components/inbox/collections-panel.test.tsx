import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import enMessages from "../../../messages/en.json";
import type { Contact } from "@/types";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ accountId: "acc-1", accountRole: "admin" }),
}));

import {
  PaymentLinksList,
  type PaymentLinkListItem,
} from "./collections-panel";

function render(ui: React.ReactNode, locale = "es", messages = esMessages) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

const NOW = new Date("2026-12-16T12:00:00.000Z");

function link(overrides: Partial<PaymentLinkListItem> = {}): PaymentLinkListItem {
  return {
    id: "l-1",
    contact_id: "c-1",
    deal_id: "d-1",
    name: "Abono diciembre",
    amount_cents: 5_000_000,
    currency: "COP",
    status: "open",
    expires_at: "2027-01-10T00:00:00.000Z",
    cancelled_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("PaymentLinksList — status, expiración y cancelar", () => {
  it("link open: muestra vencimiento y botón cancelar", () => {
    const html = render(
      <PaymentLinksList links={[link()]} onCancel={vi.fn()} now={NOW} />,
    );
    expect(html).toContain("Abono diciembre");
    expect(html).toContain("Abierto");
    expect(html).toContain("Vence el");
    expect(html).toContain("Cancelar link");
    expect(html).toContain('data-link-status="open"');
  });

  it("link open con expires_at vencido se muestra Vencido y sin botón cancelar", () => {
    const html = render(
      <PaymentLinksList
        links={[link({ expires_at: "2026-12-01T00:00:00.000Z" })]}
        onCancel={vi.fn()}
        now={NOW}
      />,
    );
    expect(html).toContain("Vencido");
    expect(html).toContain('data-link-status="expired"');
    expect(html).not.toContain("Cancelar link");
  });

  it("link cancelled/paid no muestra botón cancelar", () => {
    const cancelled = render(
      <PaymentLinksList
        links={[link({ status: "cancelled", cancelled_at: NOW.toISOString() })]}
        onCancel={vi.fn()}
        now={NOW}
      />,
    );
    expect(cancelled).toContain("Cancelado");
    expect(cancelled).not.toContain("Cancelar link");

    const paid = render(
      <PaymentLinksList
        links={[link({ status: "paid" })]}
        onCancel={vi.fn()}
        now={NOW}
      />,
    );
    expect(paid).toContain("Pagado");
    expect(paid).not.toContain("Cancelar link");
  });

  it("canCancel=false no renderiza el botón aunque esté open", () => {
    const html = render(
      <PaymentLinksList
        links={[link()]}
        onCancel={vi.fn()}
        canCancel={false}
        now={NOW}
      />,
    );
    expect(html).not.toContain("Cancelar link");
  });

  it("estado cancelling muestra copy de cancelando y deshabilita", () => {
    const html = render(
      <PaymentLinksList
        links={[link()]}
        onCancel={vi.fn()}
        cancellingId="l-1"
        now={NOW}
      />,
    );
    expect(html).toContain("Cancelando…");
    expect(html).toContain("disabled");
  });

  it("lista vacía no renderiza nada", () => {
    expect(
      render(<PaymentLinksList links={[]} onCancel={vi.fn()} now={NOW} />),
    ).toBe("");
  });

  it("renderiza en inglés (4 locales parity se cubre en messages.test)", () => {
    const html = render(
      <PaymentLinksList links={[link()]} onCancel={vi.fn()} now={NOW} />,
      "en",
      enMessages,
    );
    expect(html).toContain("Open");
    expect(html).toContain("Expires ");
    expect(html).toContain("Cancel link");
  });
});

describe("CollectionsPanel — gating SSR", () => {
  it("no revela el panel antes de resolver el módulo", async () => {
    const { CollectionsPanel } = await import("./collections-panel");
    const contact = {
      id: "c-1",
      user_id: "u-1",
      account_id: "acc-1",
      phone: "+573001112233",
      name: "Ana",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
    } as Contact;
    const html = render(
      <CollectionsPanel contact={contact} deals={[]} conversationId={null} />,
    );
    expect(html).toBe("");
  });
});
