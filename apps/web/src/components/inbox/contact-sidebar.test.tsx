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
  useAuth: () => ({
    accountId: "acc-1",
    accountRole: "agent",
    profileLoading: false,
  }),
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: vi.fn(() => {
    throw new Error("Supabase client must not be created during SSR");
  }),
}));

vi.mock("./collections-panel", () => ({
  CollectionsPanel: () => null,
}));

vi.mock("./scheduling-panel", () => ({
  SchedulingPanel: () => null,
}));

import { ContactSidebar } from "./contact-sidebar";

function contact(partial: Partial<Contact> = {}): Contact {
  return {
    id: "contact-1",
    user_id: "user-1",
    account_id: "acc-1",
    phone: "+573001234567",
    name: "Ana Pérez",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...partial,
  };
}

function render(
  value: Contact,
  locale: "es" | "en" = "es",
): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "es" ? esMessages : enMessages}
      timeZone="UTC"
    >
      <ContactSidebar contact={value} conversationId="conv-1" />
    </NextIntlClientProvider>,
  );
}

describe("ContactSidebar — open in WhatsApp", () => {
  it("renders a wa.me link and external-conversation hint for phone contacts", () => {
    const html = render(contact());
    expect(html).toContain('href="https://wa.me/573001234567"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Abrir en WhatsApp");
    expect(html).toContain("Abre WhatsApp fuera de Chatteo");
    expect(html).toContain("+573001234567");
  });

  it("hides the external link for username/BSUID-only contacts", () => {
    const html = render(
      contact({
        phone: "",
        wa_username: "anap",
        wa_user_id: "US.13491208655302741918",
      }),
    );
    expect(html).not.toContain("wa.me");
    expect(html).not.toContain("Abrir en WhatsApp");
  });

  it("uses the localized copy", () => {
    const html = render(contact(), "en");
    expect(html).toContain("Open in WhatsApp");
    expect(html).toContain("Opens WhatsApp outside Chatteo");
  });
});
