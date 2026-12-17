"use client";

import { useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import { formatCop } from "@/lib/currency";
import { includedSeatsFor, isHybridSeatPlan } from "@/lib/billing/seats";
import type { BillingInterval, SubscriptionStatus } from "@/lib/billing/types";
import { SeatsDialog } from "./seats-dialog";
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
  canManageSeats = false,
  canDowngrade = false,
  seatsUsed = 0,
  onChanged,
}: {
  subscription: SubscriptionPayload | null;
  /** Admin+ puede gestionar asientos Business (PATCH /api/billing/seats). */
  canManageSeats?: boolean;
  /** Owner puede programar/cancelar downgrade a Free. */
  canDowngrade?: boolean;
  /** Ocupación actual (miembros + invitaciones pendientes). */
  seatsUsed?: number;
  onChanged?: () => void;
}) {
  const t = useTranslations("Billing");
  const dateLocale = getDateLocale(useLocale());
  const [seatsOpen, setSeatsOpen] = useState(false);
  const [downgradeOpen, setDowngradeOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const daysLeft =
    subscription?.status === "trialing" && subscription.trialEndsAt
      ? trialDaysLeft(subscription.trialEndsAt)
      : null;
  const isFree =
    subscription?.plan?.isFree === true || subscription?.planId === "free";
  const showPayCta = !isFree && subscription?.status === "past_due";
  const showActivateCta =
    !isFree &&
    subscription?.status === "trialing" &&
    daysLeft !== null &&
    daysLeft <= 0;

  const hybridPlan =
    subscription?.plan != null
      ? {
          maxAgents: subscription.plan.maxAgents,
          includedSeats: subscription.plan.includedSeats,
          extraSeatPriceCopMonthly:
            subscription.plan.extraSeatPriceCopMonthly,
          extraSeatPriceCopYearly: subscription.plan.extraSeatPriceCopYearly,
          priceCopMonthly: subscription.plan.priceCopMonthly,
          priceCopYearly: subscription.plan.priceCopYearly,
        }
      : null;
  const isHybrid =
    isHybridSeatPlan(hybridPlan) ||
    (subscription?.planId === "business" &&
      subscription?.plan?.maxAgents === null);
  const includedSeats = hybridPlan ? includedSeatsFor(hybridPlan) : 2;
  const purchasedSeats = Math.max(
    includedSeats,
    subscription?.seats ?? includedSeats,
  );
  const canChangeSeats =
    canManageSeats &&
    isHybrid &&
    subscription != null &&
    (subscription.status === "active" || subscription.status === "trialing") &&
    subscription.plan != null;
  const pendingFree = subscription?.pendingPlanId === "free";
  const billingInterval: BillingInterval =
    subscription?.billingInterval === "yearly" ? "yearly" : "monthly";

  async function handleScheduleDowngrade() {
    setBusy(true);
    try {
      const res = await fetch("/api/billing/downgrade", { method: "POST" });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        toast.error(payload.error || t("settings.downgradeFailed"));
        return;
      }
      toast.success(t("settings.downgradeScheduledToast"));
      setDowngradeOpen(false);
      onChanged?.();
    } catch (err) {
      console.error("[BillingSubscriptionCard] downgrade error:", err);
      toast.error(t("settings.downgradeFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelDowngrade() {
    setBusy(true);
    try {
      const res = await fetch("/api/billing/downgrade", { method: "DELETE" });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        toast.error(payload.error || t("settings.downgradeFailed"));
        return;
      }
      toast.success(t("settings.downgradeCanceledToast"));
      onChanged?.();
    } catch (err) {
      console.error("[BillingSubscriptionCard] cancel downgrade error:", err);
      toast.error(t("settings.downgradeFailed"));
    } finally {
      setBusy(false);
    }
  }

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
            <>
              <p>
                {t("settings.periodEnds", {
                  date: format(
                    new Date(subscription.currentPeriodEnd),
                    "d MMM yyyy",
                    { locale: dateLocale },
                  ),
                })}
              </p>
              <p className="text-xs text-muted-foreground">
                {billingInterval === "yearly"
                  ? t("settings.billingIntervalYearly")
                  : t("settings.billingIntervalMonthly")}
                {subscription.status === "active" &&
                !subscription.cancelAtPeriodEnd &&
                !pendingFree
                  ? ` · ${t("settings.nextRenewal", {
                      date: format(
                        new Date(subscription.currentPeriodEnd),
                        "d MMM yyyy",
                        { locale: dateLocale },
                      ),
                    })}`
                  : ""}
              </p>
            </>
          )}
          {isHybrid ? (
            <div className="flex flex-col gap-1">
              <p className="font-medium text-foreground">
                {t("settings.seatsPurchased", { seats: purchasedSeats })}
              </p>
              <p className="text-xs text-muted-foreground">
                {billingInterval === "yearly" &&
                hybridPlan?.extraSeatPriceCopYearly != null
                  ? t("settings.businessSeatsNoteYearly", {
                      included: includedSeats,
                      extra: formatCop(hybridPlan.extraSeatPriceCopYearly),
                    })
                  : hybridPlan?.extraSeatPriceCopMonthly != null
                    ? t("settings.businessSeatsNote", {
                        included: includedSeats,
                        extra: formatCop(hybridPlan.extraSeatPriceCopMonthly),
                      })
                    : t("settings.seatsIncludedNote", {
                        included: includedSeats,
                      })}
              </p>
              {canChangeSeats ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-1 self-start"
                  onClick={() => setSeatsOpen(true)}
                >
                  {t("settings.manageSeats")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {subscription.cancelAtPeriodEnd ? (
            <p className="text-amber-600 dark:text-amber-500">
              {t("settings.cancelScheduled")}
            </p>
          ) : null}
          {pendingFree ? (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
              <p>
                {t("settings.downgradeScheduled", {
                  date: subscription.pendingPlanAt
                    ? format(
                        new Date(subscription.pendingPlanAt),
                        "d MMM yyyy",
                        { locale: dateLocale },
                      )
                    : "—",
                })}
              </p>
              {canDowngrade ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2"
                  onClick={handleCancelDowngrade}
                  disabled={busy}
                >
                  {t("settings.downgradeCancel")}
                </Button>
              ) : null}
            </div>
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
          {!isFree &&
          canDowngrade &&
          !pendingFree &&
          (subscription.status === "active" ||
            subscription.status === "trialing") ? (
            <Button
              size="sm"
              variant="outline"
              className="mt-1 self-start"
              onClick={() => setDowngradeOpen(true)}
              disabled={busy}
            >
              {t("settings.downgradeToFree")}
            </Button>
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

          {canChangeSeats && hybridPlan ? (
            <SeatsDialog
              open={seatsOpen}
              onOpenChange={setSeatsOpen}
              initialSeats={purchasedSeats}
              includedSeats={includedSeats}
              used={seatsUsed}
              billingInterval={billingInterval}
              extraSeatPriceCopMonthly={
                hybridPlan.extraSeatPriceCopMonthly ?? null
              }
              extraSeatPriceCopYearly={
                hybridPlan.extraSeatPriceCopYearly ?? null
              }
              basePriceCopMonthly={hybridPlan.priceCopMonthly}
              basePriceCopYearly={hybridPlan.priceCopYearly}
              status={subscription.status}
              onUpdated={() => onChanged?.()}
            />
          ) : null}

          <AlertDialog open={downgradeOpen} onOpenChange={setDowngradeOpen}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t("settings.downgradeDialogTitle")}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t("settings.downgradeDialogDesc")}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy}>
                  {t("settings.cancel")}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={handleScheduleDowngrade}
                  disabled={busy}
                >
                  {t("settings.downgradeConfirm")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </CardContent>
      ) : null}
    </Card>
  );
}
