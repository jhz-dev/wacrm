"use client";

import { useTranslations } from "next-intl";

import type { BillingInterval } from "@/lib/billing/types";

// ============================================================
// Selector de ciclo de facturación (Mensual / Anual · 1 mes gratis).
// Presentacional y controlado: la página de checkout mantiene el
// estado y recalcula el total en vivo al cambiar.
// ============================================================

export function BillingIntervalToggle({
  value,
  onChange,
  disabled = false,
}: {
  value: BillingInterval;
  onChange: (interval: BillingInterval) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("Billing");
  const options: { id: BillingInterval; label: string }[] = [
    { id: "monthly", label: t("checkout.intervalMonthly") },
    { id: "yearly", label: t("checkout.intervalYearly") },
  ];

  return (
    <div
      role="radiogroup"
      aria-label={t("checkout.intervalLabel")}
      className="grid grid-cols-2 gap-2"
    >
      {options.map((option) => {
        const active = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(option.id)}
            className={`rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
              active
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border bg-muted/30 text-muted-foreground hover:bg-muted/50"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
