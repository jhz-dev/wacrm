import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";

import esMessages from "../../../../messages/es.json";

let mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockSearchParams,
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: { signInWithPassword: vi.fn() },
  }),
}));

import LoginPage from "./page";

function renderLogin(): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <LoginPage />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
});

describe("LoginPage — session replaced message", () => {
  it("shows the localized message when reason=session_replaced", () => {
    mockSearchParams = new URLSearchParams("reason=session_replaced");
    const html = renderLogin();
    expect(html).toContain(esMessages.LoginPage.sessionReplaced);
  });

  it("does not show the message without the reason query param", () => {
    const html = renderLogin();
    expect(html).not.toContain(esMessages.LoginPage.sessionReplaced);
  });

  it("keeps the invite wording and invite-aware signup link", () => {
    mockSearchParams = new URLSearchParams("invite=abc123");
    const html = renderLogin();
    expect(html).toContain(esMessages.LoginPage.titleAccept);
    expect(html).toContain("/signup?invite=abc123");
  });
});
