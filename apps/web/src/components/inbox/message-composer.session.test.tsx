import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    accountId: "acc-1",
    accountRole: "agent",
    profileLoading: false,
  }),
}));

import { MessageComposer } from "./message-composer";

function render(quotaBlocked = false): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <MessageComposer
        conversationId="conv-1"
        sessionExpired
        quotaBlocked={quotaBlocked}
        onSend={vi.fn()}
        onSendMedia={vi.fn()}
        onSendInteractive={vi.fn()}
        onOpenTemplates={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
}

describe("MessageComposer — expired 24 h session", () => {
  it("shows the warning with an explicit, high-contrast send-template CTA", () => {
    const html = render();
    expect(html).toContain(
      "Meta solo permite responder con texto libre dentro de las 24 horas posteriores al último mensaje del cliente.",
    );
    expect(html).toContain("Enviar plantilla");
    expect(html).toContain("bg-status-warning");
    expect(html).toMatch(/<button[^>]*>.*Enviar plantilla.*<\/button>/);
  });

  it("disables the template CTA when the conversation quota is blocked", () => {
    const html = render(true);
    expect(html).toContain("Enviar plantilla");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Enviar plantilla.*<\/button>/);
  });
});
