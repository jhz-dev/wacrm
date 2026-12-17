import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import enMessages from "../../../messages/en.json";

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

function render(quotaBlocked: boolean): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <MessageComposer
        conversationId="conv-1"
        sessionExpired={false}
        quotaBlocked={quotaBlocked}
        onSend={vi.fn()}
        onSendMedia={vi.fn()}
        onSendInteractive={vi.fn()}
        onOpenTemplates={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
}

describe("MessageComposer — conversation quota blocked", () => {
  it("disables the textarea, attach controls, template and send with quota copy", () => {
    const html = render(true);
    expect(html).toContain(
      'placeholder="Can&#x27;t reply to new conversations until next month"',
    );
    expect(html).toContain(
      'title="Monthly conversation limit reached"',
    );
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
    expect(html).toContain("cursor-not-allowed opacity-50");
    const disabledButtons = html.match(/<button[^>]*disabled=""/g) ?? [];
    expect(disabledButtons.length).toBeGreaterThanOrEqual(4);
  });

  it("leaves the composer enabled when quota is allowed", () => {
    const html = render(false);
    expect(html).not.toContain(
      'placeholder="Can&#x27;t reply to new conversations until next month"',
    );
    expect(html).not.toMatch(/<textarea[^>]*disabled=""/);
    expect(html).toContain('placeholder="Type a message... (Shift+Enter for new line)"');
  });
});
