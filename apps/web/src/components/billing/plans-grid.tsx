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
import { formatCop } from "@/lib/currency";
import { TRIAL_DAYS } from "@/lib/billing/plans";
import { annualPricingSummary } from "@/lib/billing/pricing-format";
import type { PlanId, SubscriptionStatus } from "@/lib/billing/types";
import type { PlanPayload } from "./types";

// ============================================================
// Catálogo de planes (datos vivos de GET /api/billing/plans).
//
// 4 planes (Free, Starter, Pro, Business híbrido). Free no enlaza al
// checkout (es gratis para siempre); los pagos sí. Business comunica
// la base con asientos incluidos y el precio del asiento extra en un
// solo bloque (mensual + anual + ahorro). Los días de trial salen del
// catálogo DB/TS (`trial_days`/`TRIAL_DAYS`).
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
    <div id="plans">
      <h2 className="text-lg font-semibold text-foreground">
        {t("settings.plansTitle")}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {t("settings.plansDesc")}
      </p>
      <div className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {plans.map((plan) => {
          const isCurrent = currentPlanId === plan.id;
          const isActiveCurrent = isCurrent && currentStatus === "active";
          const isFree = plan.is_free === true || plan.id === "free";
          const includedSeats = plan.included_seats ?? plan.max_agents ?? 1;
          const extraMonthly = plan.extra_seat_price_cop_monthly ?? null;
          const extraYearly = plan.extra_seat_price_cop_yearly ?? null;
          const trialDays =
            plan.trial_days ?? TRIAL_DAYS[plan.id];
          const yearlySummary = annualPricingSummary(
            plan.price_cop_monthly,
            plan.price_cop_yearly,
          );
          const extraSeatYearlySummary =
            extraMonthly != null && extraYearly != null
              ? annualPricingSummary(extraMonthly, extraYearly)
              : null;
          const showPayCta =
            !isFree && isCurrent && currentStatus === "past_due";
          const showActivateCta =
            !isFree && isCurrent && currentStatus === "trialing";
          const showCta =
            !isFree && (!isCurrent || currentStatus !== "active");
          const ctaLabel = showPayCta
            ? t("settings.payPlan")
            : showActivateCta
              ? t("settings.activatePlan")
              : t("settings.subscribe");
          return (
            <Card key={plan.id} className={isCurrent ? "border-primary" : undefined}>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-base">{plan.name}</CardTitle>
                  {isActiveCurrent ? (
                    <Badge>{t("settings.currentPlanBadge")}</Badge>
                  ) : null}
                </div>
                {isFree ? (
                  <p className="text-2xl font-bold text-foreground">
                    {t("settings.freePlanPrice")}
                  </p>
                ) : (
                  <>
                    <p className="text-2xl font-bold text-foreground">
                      {formatCop(plan.price_cop_monthly)}
                      <span className="text-sm font-normal text-muted-foreground">
                        {t("settings.perMonth")}
                      </span>
                    </p>
                    {plan.price_cop_yearly != null && yearlySummary ? (
                      <div className="mt-1 flex flex-col gap-0.5">
                        <p className="text-sm font-semibold text-foreground">
                          {t("settings.yearlyNote", {
                            price: formatCop(plan.price_cop_yearly),
                          })}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {t("settings.yearlyEquivalent", {
                            monthly: formatCop(
                              yearlySummary.monthlyEquivalent,
                            ),
                            savings: formatCop(yearlySummary.annualSavings),
                          })}
                        </p>
                      </div>
                    ) : null}
                    {extraMonthly != null && extraYearly != null ? (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t("settings.businessSeatBlock", {
                          included: includedSeats,
                          monthly: formatCop(extraMonthly),
                          yearly: formatCop(extraYearly),
                          savings: formatCop(
                            extraSeatYearlySummary?.annualSavings ?? 0,
                          ),
                        })}
                      </p>
                    ) : extraMonthly != null ? (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t("settings.businessSeatsNote", {
                          included: includedSeats,
                          extra: formatCop(extraMonthly),
                        })}
                      </p>
                    ) : null}
                  </>
                )}
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                {isFree ? (
                  <p className="text-muted-foreground">
                    {t("settings.freeForever")}
                  </p>
                ) : (
                  <p className="text-muted-foreground">
                    {t("settings.trialDaysNote", { days: trialDays })}
                  </p>
                )}
                {extraMonthly == null ? (
                  <p className="text-muted-foreground">
                    {plan.max_agents == null
                      ? t("settings.maxAgentsUnlimited")
                      : plan.max_agents === 1
                        ? t("settings.maxAgentsValueOne")
                        : t("settings.maxAgentsValue", { max: plan.max_agents })}
                  </p>
                ) : null}
                <p className="text-muted-foreground">
                  {plan.max_conversations_mo == null
                    ? t("settings.maxConversationsUnlimited")
                    : t("settings.maxConversationsValue", {
                        max: plan.max_conversations_mo,
                      })}
                </p>
                {plan.ai_conversations_mo !== undefined ? (
                  <p className="text-muted-foreground">
                    {plan.ai_conversations_mo == null
                      ? t("settings.maxAiConversationsUnlimited")
                      : t("settings.maxAiConversationsValue", {
                          max: plan.ai_conversations_mo,
                        })}
                  </p>
                ) : null}
                {plan.ai_max_per_conversation != null ? (
                  <p className="text-muted-foreground">
                    {plan.id === "business"
                      ? t("settings.aiRepliesConfigurable", {
                          default: plan.ai_max_per_conversation,
                        })
                      : t("settings.aiRepliesValue", {
                          max: plan.ai_max_per_conversation,
                        })}
                  </p>
                ) : null}
                <p className="text-muted-foreground">
                  {plan.allow_byok === true
                    ? t("settings.byokIncluded")
                    : t("settings.aiPlatformIncluded")}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {plan.modules.map((m) => (
                    <Badge key={m} variant="outline">
                      {t(`modules.${m}`)}
                    </Badge>
                  ))}
                </div>
                {isFree ? (
                  !isActiveCurrent ? (
                    <p className="mt-1 text-center text-xs text-muted-foreground">
                      {t("settings.freePlanNoCheckout")}
                    </p>
                  ) : null
                ) : showCta ? (
                  <div className="mt-1 flex flex-col gap-2">
                    <Link
                      href={`/settings/billing/checkout?plan=${plan.id}`}
                      className="block"
                    >
                      <Button
                        variant={showPayCta ? "destructive" : "default"}
                        className="w-full"
                      >
                        {ctaLabel}
                      </Button>
                    </Link>
                    {plan.price_cop_yearly != null ? (
                      <Link
                        href={`/settings/billing/checkout?plan=${plan.id}&interval=yearly`}
                        className="block"
                      >
                        <Button variant="outline" className="w-full">
                          {t("settings.subscribeAnnual")}
                        </Button>
                      </Link>
                    ) : null}
                  </div>
                ) : null}
              </CardContent>
            </Card>
          );
        })}
      </div>
      <p className="mt-4 text-xs text-muted-foreground">
        {t("settings.taxNote")}
      </p>
    </div>
  );
}
