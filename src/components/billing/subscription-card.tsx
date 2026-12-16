"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { getDateLocale } from "@/i18n/date-locale";
import type { SubscriptionStatus } from "@/lib/billing/types";
import type { SubscriptionPayload } from "./types";

// ============================================================
// Plan actual + estado del trial. Sin suscripción (cuenta legacy
// o recién creada sin trial) muestra el estado "sin plan" — la
// grilla de planes de abajo es el CTA.
// ============================================================

const STATUS_VARIANT: Record<
  SubscriptionStatus,
  "default" | "secondary" | "destructive" | "outline"
> = {
  trialing: "secondary",
  active: "default",
  past_due: "destructive",
  canceled: "outline",
};

/** Días naturales restantes de trial (redondeo hacia arriba). */
export function trialDaysLeft(trialEndsAt: string, now: Date = new Date()): number {
  const end = new Date(trialEndsAt).getTime();
  if (Number.isNaN(end)) return 0;
  return Math.ceil((end - now.getTime()) / 86_400_000);
}

export function BillingSubscriptionCard({
  subscription,
}: {
  subscription: SubscriptionPayload | null;
}) {
  const t = useTranslations("Billing");
  const dateLocale = getDateLocale(useLocale());
  const daysLeft =
    subscription?.status === "trialing" && subscription.trialEndsAt
      ? trialDaysLeft(subscription.trialEndsAt)
      : null;
  const isFree =
    subscription?.plan?.isFree === true || subscription?.planId === "free";
  const showPayCta =
    !isFree && subscription?.status === "past_due";
  const showActivateCta =
    !isFree &&
    subscription?.status === "trialing" &&
    daysLeft !== null &&
    daysLeft <= 0;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle>
            {subscription
              ? (subscription.plan?.name ?? subscription.planId)
              : t("settings.noSubscriptionTitle")}
          </CardTitle>
          {subscription ? (
            <Badge variant={STATUS_VARIANT[subscription.status]}>
              {t(`statusNames.${subscription.status}`)}
            </Badge>
          ) : null}
        </div>
        <CardDescription>
          {subscription
            ? t("settings.currentPlanTitle")
            : t("settings.noSubscriptionDesc")}
        </CardDescription>
      </CardHeader>
      {subscription ? (
        <CardContent className="flex flex-col gap-2 text-sm text-muted-foreground">
          {daysLeft !== null ? (
            <p className="font-medium text-foreground">
              {daysLeft <= 0
                ? t("settings.trialEnded")
                : daysLeft === 1
                  ? t("settings.trialLastDay")
                  : t("settings.trialRemaining", { days: daysLeft })}
            </p>
          ) : null}
          {isFree ? (
            <p className="font-medium text-foreground">
              {t("settings.freeForever")}
            </p>
          ) : (
            <p>
              {t("settings.periodEnds", {
                date: format(
                  new Date(subscription.currentPeriodEnd),
                  "d MMM yyyy",
                  { locale: dateLocale },
                ),
              })}
            </p>
          )}
          {subscription.cancelAtPeriodEnd ? (
            <p className="text-amber-600 dark:text-amber-500">
              {t("settings.cancelScheduled")}
            </p>
          ) : null}
          {showPayCta || showActivateCta ? (
            <Link
              href={`/settings/billing/checkout?plan=${subscription.planId}`}
              className="mt-1 self-start"
            >
              <Button
                size="sm"
                variant={showPayCta ? "destructive" : "default"}
              >
                {showPayCta
                  ? t("settings.payPlan")
                  : t("settings.activatePlan")}
              </Button>
            </Link>
          ) : null}
          {subscription.plan && subscription.plan.modules.length > 0 ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold tracking-wide uppercase">
                {t("settings.modulesIncluded")}
              </span>
              {subscription.plan.modules.map((m) => (
                <Badge key={m} variant="outline">
                  {t(`modules.${m}`)}
                </Badge>
              ))}
            </div>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}
