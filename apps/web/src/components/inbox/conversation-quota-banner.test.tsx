import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import enMessages from "../../../messages/en.json";
import esMessages from "../../../messages/es.json";
import { ConversationQuotaBanner } from "./conversation-quota-banner";

function render(locale: "en" | "es"): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : esMessages}
      timeZone="UTC"
    >
      <ConversationQuotaBanner />
    </NextIntlClientProvider>,
  );
}

describe("ConversationQuotaBanner", () => {
  it("explains the over-limit block and links to billing (en)", () => {
    const html = render("en");
    expect(html).toContain('role="status"');
    expect(html).toContain('data-conversation-quota-banner="true"');
    expect(html).toContain("Monthly conversation limit reached");
    expect(html).toContain("Conversations already counted this month keep working.");
    expect(html).toContain("WhatsApp Business");
    expect(html).toContain('href="/settings/billing"');
    expect(html).toContain("Upgrade plan");
  });

  it("renders the Spanish copy with CTA", () => {
    const html = render("es");
    expect(html).toContain("Límite mensual de conversaciones alcanzado");
    expect(html).toContain("Puedes seguir recibiendo mensajes");
    expect(html).toContain("Mejorar plan");
    expect(html).toContain('href="/settings/billing"');
  });
});
