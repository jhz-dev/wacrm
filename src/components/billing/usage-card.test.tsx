import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import enMessages from "../../../messages/en.json";
import { BillingUsageCard } from "./usage-card";
import type { UsagePayload } from "./types";

const QUOTA_REACHED = enMessages.Billing.settings.conversationQuotaReached.replaceAll(
  "'",
  "&#x27;",
);

function render(usage: UsagePayload): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <BillingUsageCard usage={usage} />
    </NextIntlClientProvider>,
  );
}

function payload(
  used: number,
  limit: number | null,
  overrides: Partial<UsagePayload> = {},
): UsagePayload {
  return {
    period: "2026-12-01",
    plan_id: limit === null ? "business" : "starter",
    counters: [
      { metric: "conversations", used },
      { metric: "ai_messages", used: 0 },
      { metric: "payment_links", used: 0 },
      { metric: "invoices_dian", used: 0 },
      { metric: "appointments", used: 0 },
    ],
    limits: { max_agents: null, max_conversations_mo: limit },
    ...overrides,
  };
}

describe("BillingUsageCard — conversation quota", () => {
  it("shows the monthly conversation metric with used/limit and no warning under the limit", () => {
    const html = render(payload(999, 1000));
    expect(html).toContain("Conversations this month");
    expect(html).toContain("999");
    expect(html).toContain("of 1000");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="100"');
    expect(html).not.toContain(QUOTA_REACHED);
    expect(html).toContain(enMessages.Billing.settings.conversationQuotaWindowNote);
    expect(html).not.toContain(enMessages.Billing.settings.conversationQuotaCta);
  });

  it("shows the warning, upgrade CTA and destructive bar at the limit", () => {
    const html = render(payload(1000, 1000));
    expect(html).toContain('role="status"');
    expect(html).toContain(QUOTA_REACHED);
    expect(html).toContain('href="/settings/billing#plans"');
    expect(html).toContain(enMessages.Billing.settings.conversationQuotaCta);
    expect(html).toContain("bg-destructive");
  });

  it("shows the warning and caps the bar when usage exceeds the limit", () => {
    const html = render(payload(1005, 1000));
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain(QUOTA_REACHED);
    expect(html).toContain("bg-destructive");
  });

  it("unlimited plans (limit null): no progress bar and no limit warning", () => {
    const html = render(payload(2500, null));
    expect(html).toContain("Conversations this month");
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain(QUOTA_REACHED);
    expect(html).not.toContain("of ");
  });

  it("shows the billing cycle when the subscription is annual", () => {
    const html = render(payload(10, 1000, { billing_interval: "yearly" }));
    expect(html).toContain("Billing cycle: Annual");
    const monthly = render(payload(10, 1000, { billing_interval: "monthly" }));
    expect(monthly).toContain("Billing cycle: Monthly");
  });
});
