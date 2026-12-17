import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import esMessages from "../../../../../../messages/es.json";
import { BillingIntervalToggle } from "@/components/billing/interval-toggle";
import {
  approvedInvoiceInterval,
  buildCheckoutRequestBody,
  resolveCheckoutInterval,
} from "./checkout-interval";

describe("checkout interval helpers (111)", () => {
  it("resolveCheckoutInterval: solo 'yearly' activa anual; default monthly", () => {
    expect(resolveCheckoutInterval("yearly")).toBe("yearly");
    expect(resolveCheckoutInterval("monthly")).toBe("monthly");
    expect(resolveCheckoutInterval(null)).toBe("monthly");
    expect(resolveCheckoutInterval("")).toBe("monthly");
    expect(resolveCheckoutInterval("weekly")).toBe("monthly");
  });

  it("buildCheckoutRequestBody incluye interval en cobro inicial y en resume 3DS", () => {
    const initial = buildCheckoutRequestBody({
      planId: "business",
      seats: 3,
      interval: "yearly",
      cardToken: "tok_1",
      acceptanceToken: "acc",
      acceptPersonalAuth: "hab",
    });
    expect(initial).toMatchObject({
      planId: "business",
      seats: 3,
      interval: "yearly",
      cardToken: "tok_1",
      acceptanceToken: "acc",
      acceptPersonalAuth: "hab",
    });
    const resume = buildCheckoutRequestBody({
      planId: "business",
      seats: 3,
      interval: "yearly",
      checkoutSessionId: "ses-1",
      acceptanceToken: "acc",
      acceptPersonalAuth: "hab",
    });
    expect(resume).toMatchObject({
      interval: "yearly",
      checkoutSessionId: "ses-1",
    });
    expect(resume.cardToken).toBeUndefined();
  });

  it("approvedInvoiceInterval usa el intervalo del server si vino, si no el fallback", () => {
    expect(
      approvedInvoiceInterval({ invoice: { billingInterval: "yearly" } }, "monthly"),
    ).toBe("yearly");
    expect(
      approvedInvoiceInterval({ invoice: { billingInterval: "monthly" } }, "yearly"),
    ).toBe("monthly");
    expect(
      approvedInvoiceInterval({ invoice: { billingInterval: "bogus" } }, "yearly"),
    ).toBe("yearly");
    expect(approvedInvoiceInterval({}, "monthly")).toBe("monthly");
  });

  it("BillingIntervalToggle renderiza ambas opciones y marca la activa", () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
        <BillingIntervalToggle value="yearly" onChange={() => {}} />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('role="radio"');
    expect(html).toContain(esMessages.Billing.checkout.intervalMonthly);
    expect(html).toContain(esMessages.Billing.checkout.intervalYearly);
    expect(html).toContain("1 mes gratis");
    expect(html.split('aria-checked="true"')).toHaveLength(2);
    expect(html).toMatch(/aria-checked="true"[^>]*>Anual · 1 mes gratis/);
  });
});
