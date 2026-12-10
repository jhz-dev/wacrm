"use client";

import { useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { GatedButton } from "@/components/ui/gated-button";
import { formatCurrency } from "@/lib/currency";
import { TRIAL_DAYS } from "@/lib/billing/plans";
import { isPlanId, type PlanId } from "@/lib/billing/types";
import type { PlanPayload } from "./types";

// ============================================================
// Catálogo de planes (datos vivos de GET /api/billing/plans).
//
// El CTA "Suscribirme" es un GatedButton DISESTADO a propósito:
// el checkout (Wompi/3RI) llega en E3A — hasta entonces el tooltip
// lo dice explícitamente (settings.checkoutSoon). La razón de trial
// por tier (D3) usa TRIAL_DAYS del catálogo TS, espejo testeado de
// la migración 061.
// ============================================================

export function BillingPlansGrid({
  plans,
  currentPlanId,
}: {
  plans: PlanPayload[];
  currentPlanId: PlanId | null;
}) {
  const t = useTranslations("Billing");

  return (
    <div>
      <h2 className="text-lg font-semibold text-foreground">
        {t("settings.plansTitle")}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {t("settings.plansDesc")}
      </p>
      <div className="mt-4 grid gap-4 md:grid-cols-3">
        {plans.map((plan) => {
          const isCurrent = currentPlanId === plan.id;
          const trialDays = isPlanId(plan.id)
            ? TRIAL_DAYS[plan.id]
            : TRIAL_DAYS.starter;
          return (
            <Card key={plan.id} className={isCurrent ? "border-primary" : undefined}>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-base">{plan.name}</CardTitle>
                  {isCurrent ? (
                    <Badge>{t("settings.currentPlanBadge")}</Badge>
                  ) : null}
                </div>
                <p className="text-2xl font-bold text-foreground">
                  {formatCurrency(plan.price_cop_monthly, "COP")}
                  <span className="text-sm font-normal text-muted-foreground">
                    {t("settings.perMonth")}
                  </span>
                </p>
                {plan.price_cop_yearly != null ? (
                  <p className="text-xs text-muted-foreground">
                    {t("settings.yearlyNote", {
                      price: formatCurrency(plan.price_cop_yearly, "COP"),
                    })}
                  </p>
                ) : null}
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                <p className="text-muted-foreground">
                  {t("settings.trialDaysNote", { days: trialDays })}
                </p>
                <p className="text-muted-foreground">
                  {plan.max_agents == null
                    ? t("settings.maxAgentsUnlimited")
                    : t("settings.maxAgentsValue", { max: plan.max_agents })}
                </p>
                <p className="text-muted-foreground">
                  {plan.max_conversations_mo == null
                    ? t("settings.maxConversationsUnlimited")
                    : t("settings.maxConversationsValue", {
                        max: plan.max_conversations_mo,
                      })}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {plan.modules.map((m) => (
                    <Badge key={m} variant="outline">
                      {t(`modules.${m}`)}
                    </Badge>
                  ))}
                </div>
                {isCurrent ? null : (
                  <GatedButton
                    canAct={false}
                    title={t("settings.checkoutSoon")}
                    className="mt-1 w-full"
                  >
                    {t("settings.subscribe")}
                  </GatedButton>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
