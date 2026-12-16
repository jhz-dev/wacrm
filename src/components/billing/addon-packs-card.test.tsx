import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import enMessages from "../../../messages/en.json";
import { BillingAddonPacksCard } from "./addon-packs-card";
import type { AddonsPayload } from "./types";

const copy = enMessages.Billing.addons;

function payload(overrides: Partial<AddonsPayload> = {}): AddonsPayload {
  return {
    period: "2026-12-01",
    enabled: true,
    eligible: true,
    reason: "ok",
    packs: [
      {
        id: "ai_conv_10",
        name: "Paquete de 10 conversaciones IA",
        description: "10 conversaciones adicionales",
        quantity: 10,
        price_cop: 30000,
        metric: "ai_conversations",
        is_active: true,
      },
    ],
    remaining: { ai_conversations: 0, packs: [] },
    ...overrides,
  };
}

function render(addons: AddonsPayload): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <BillingAddonPacksCard addons={addons} />
    </NextIntlClientProvider>,
  );
}

describe("BillingAddonPacksCard", () => {
  it("renders catalog with COP price, quantity and buy link to the addon checkout", () => {
    const html = render(payload());
    expect(html).toContain('id="addons"');
    expect(html).toContain(copy.title);
    expect(html).toContain(copy.desc);
    expect(html).toContain("Paquete de 10 conversaciones IA");
    expect(html).toContain("COP");
    expect(html).toContain("30,000");
    expect(html).toContain("10 AI conversations");
    expect(html).toContain(copy.buy);
    expect(html).toContain("/settings/billing/addons/checkout?pack=ai_conv_10");
    expect(html).not.toContain(copy.buyDisabledBusiness);
    expect(html).not.toContain(copy.buyDisabledNoPlan);
  });

  it("shows active packs remaining and expiry", () => {
    const html = render(
      payload({
        remaining: {
          ai_conversations: 7,
          packs: [
            {
              purchase_id: "pur-1",
              pack_id: "ai_conv_10",
              name: "Paquete de 10 conversaciones IA",
              quantity: 10,
              remaining: 7,
              expires_at: "2027-01-01T12:00:00.000Z",
            },
          ],
        },
      }),
    );
    expect(html).toContain(copy.activePacks);
    expect(html).toContain("7 of 10 remaining");
    expect(html).toContain("Expires on 1 Jan 2027");
    expect(html).not.toContain(copy.noActivePacks);
  });

  it("disables buy with Business copy for business_unlimited", () => {
    const html = render(
      payload({ eligible: false, reason: "business_unlimited" }),
    );
    expect(html).toContain(copy.buyDisabledBusiness);
    expect(html).not.toContain("/settings/billing/addons/checkout");
  });

  it("disables buy with plan-not-eligible copy for packs_not_allowed (Free)", () => {
    const html = render(
      payload({ eligible: false, reason: "packs_not_allowed" }),
    );
    expect(html).toContain(copy.buyDisabledPacksNotAllowed);
    expect(html).not.toContain("/settings/billing/addons/checkout");
  });

  it("disables buy with no-subscription copy for no_live_subscription / no_ai_module", () => {
    for (const reason of ["no_live_subscription", "no_ai_module"] as const) {
      const html = render(payload({ eligible: false, reason }));
      expect(html).toContain(copy.buyDisabledNoPlan);
      expect(html).not.toContain("/settings/billing/addons/checkout");
    }
  });

  it("disables buy when the sale flag is off (`enabled: false`) but still shows catalog/remaining", () => {
    const html = render(payload({ enabled: false }));
    expect(html).toContain(copy.buyDisabled);
    expect(html).toContain("Paquete de 10 conversaciones IA");
    expect(html).not.toContain("/settings/billing/addons/checkout");
  });
});
