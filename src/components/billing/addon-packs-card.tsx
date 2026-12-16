"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getDateLocale } from "@/i18n/date-locale";
import { formatCurrency } from "@/lib/currency";
import type { AddonsPayload } from "./types";

// ============================================================
// Card "Paquetes de IA" en /settings/billing (#addons): catálogo
// vivo de `ai_addon_packs`, packs comprados vigentes de la cuenta y
// CTA de compra (deshabilitado con copy cuando el plan no es
// elegible o la venta está apagada por flag).
// ============================================================

export function BillingAddonPacksCard({ addons }: { addons: AddonsPayload }) {
  const t = useTranslations("Billing.addons");
  const dateLocale = getDateLocale(useLocale());

  const canBuy = addons.enabled && addons.eligible;
  let disabledReason: string | null = null;
  if (!addons.enabled) {
    disabledReason = t("buyDisabled");
  } else if (!addons.eligible) {
    disabledReason =
      addons.reason === "business_unlimited"
        ? t("buyDisabledBusiness")
        : addons.reason === "packs_not_allowed"
          ? t("buyDisabledPacksNotAllowed")
          : t("buyDisabledNoPlan");
  }

  return (
    <div id="addons" className="scroll-mt-24">
      <Card>
        <CardHeader>
          <CardTitle>{t("title")}</CardTitle>
          <CardDescription>{t("desc")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          {addons.packs.length === 0 ? (
            <p className="text-muted-foreground">{t("empty")}</p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {addons.packs.map((pack) => (
                <div
                  key={pack.id}
                  className="flex flex-col gap-2 rounded-md border border-border p-3"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="font-medium text-foreground">{pack.name}</p>
                    <p className="font-semibold text-foreground">
                      {formatCurrency(pack.price_cop, "COP")}
                    </p>
                  </div>
                  {pack.description ? (
                    <p className="text-xs text-muted-foreground">
                      {pack.description}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {t("quantityLabel", { quantity: pack.quantity })}
                  </p>
                  {canBuy ? (
                    <Link
                      href={`/settings/billing/addons/checkout?pack=${encodeURIComponent(pack.id)}`}
                      className="mt-1 block"
                    >
                      <Button className="w-full">{t("buy")}</Button>
                    </Link>
                  ) : (
                    <Button disabled className="mt-1 w-full">
                      {t("buy")}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}

          {disabledReason ? (
            <p className="text-xs text-muted-foreground">{disabledReason}</p>
          ) : null}

          <div>
            <p className="text-xs font-medium text-muted-foreground">
              {t("activePacks")}
            </p>
            {addons.remaining.packs.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("noActivePacks")}
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-border rounded-md border border-border">
                {addons.remaining.packs.map((pack) => (
                  <li
                    key={pack.purchase_id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <span className="font-medium text-foreground">
                      {pack.name}
                    </span>
                    <span className="text-muted-foreground">
                      {t("remaining", {
                        remaining: pack.remaining,
                        quantity: pack.quantity,
                      })}
                    </span>
                    <span className="text-muted-foreground">
                      {t("expiresOn", {
                        date: format(new Date(pack.expires_at), "d MMM yyyy", {
                          locale: dateLocale,
                        }),
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <p className="text-xs text-muted-foreground">{t("history")}</p>
        </CardContent>
      </Card>
    </div>
  );
}
