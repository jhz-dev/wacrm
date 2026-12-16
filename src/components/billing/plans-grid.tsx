"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { formatCurrency } from "@/lib/currency";
import { TRIAL_DAYS } from "@/lib/billing/plans";
import {
  isPlanId,
  type PlanId,
  type SubscriptionStatus,
} from "@/lib/billing/types";
import type { PlanPayload } from "./types";

// ============================================================
// Catálogo de planes (datos vivos de GET /api/billing/plans).
//
// El CTA "Suscribirme" lleva al checkout (/settings/billing/checkout,
// T3A.3). Si la pasarela no está configurada, el checkout lo dice en
// español en vez de fallar — el estado honesto vive allá. La razón de
// trial por tier (D3) usa TRIAL_DAYS del catálogo TS, espejo testeado
// de la migración 061.
// ============================================================

export function BillingPlansGrid({
  plans,
  currentPlanId,
  currentStatus = null,
}: {
  plans: PlanPayload[];
  currentPlanId: PlanId | null;
  currentStatus?: SubscriptionStatus | null;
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
          const isActiveCurrent = isCurrent && currentStatus === "active";
          const showPayCta = isCurrent && currentStatus === "past_due";
          const showActivateCta = isCurrent && currentStatus === "trialing";
          const showCta = !isCurrent || currentStatus !== "active";
          const ctaLabel = showPayCta
            ? t("settings.payPlan")
            : showActivateCta
              ? t("settings.activatePlan")
              : t("settings.subscribe");
          const trialDays = isPlanId(plan.id)
            ? TRIAL_DAYS[plan.id]
            : TRIAL_DAYS.starter;
          return (
            <Card key={plan.id} className={isCurrent ? "border-primary" : undefined}>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-base">{plan.name}</CardTitle>
                  {isActiveCurrent ? (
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
                {showCta ? (
                  <Link
                    href={`/settings/billing/checkout?plan=${plan.id}`}
                    className="mt-1 block"
                  >
                    <Button
                      variant={showPayCta ? "destructive" : "default"}
                      className="w-full"
                    >
                      {ctaLabel}
                    </Button>
                  </Link>
                ) : null}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
