"use client";

import { useTranslations } from "next-intl";

import { formatCop } from "@/lib/currency";
import type { BillingInterval } from "@/lib/billing/types";

// ============================================================
// Disclosures de cobro y renovación + nota de IVA junto al total
// del checkout. Presentacional para poder testearlo con SSR.
// ============================================================

export function CheckoutChargeDisclosure({
  interval,
  totalCop,
}: {
  interval: BillingInterval;
  totalCop: number;
}) {
  const t = useTranslations("Billing");

  return (
    <div className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
      <p>
        {t(
          interval === "yearly"
            ? "checkout.chargeDisclosureYearly"
            : "checkout.chargeDisclosureMonthly",
          { total: formatCop(totalCop) },
        )}
      </p>
      <p>{t("settings.taxNote")}</p>
    </div>
  );
}
