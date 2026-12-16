"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { canEditSettings } from "@/lib/auth/roles";
import { BillingAddonPacksCard } from "./addon-packs-card";
import { BillingSubscriptionCard } from "./subscription-card";
import { BillingUsageCard } from "./usage-card";
import { BillingInvoicesTable } from "./invoices-table";
import { BillingPlansGrid } from "./plans-grid";
import type {
  AddonsPayload,
  InvoicePayload,
  PlanPayload,
  SubscriptionPayload,
  UsagePayload,
} from "./types";

// ============================================================
// /settings/billing — panel de la suscripción Chatteo.
//
// Cliente (convención de las páginas del dashboard): consume las
// rutas de lectura de T2.3 en paralelo y renderiza:
//   1. plan actual / estado del trial
//   2. uso del mes vs. límites del plan
//   3. historial de facturas
//   4. catálogo de planes con CTA "Suscribirme" — deshabilitado
//      hasta que exista el checkout (E3A), con tooltip que lo dice.
// ============================================================

interface SeatStatePayload {
  seatsUsed: number;
  seatLimit: number | null;
}

interface BillingData {
  subscription: SubscriptionPayload | null;
  usage: UsagePayload;
  invoices: InvoicePayload[];
  plans: PlanPayload[];
  seats: SeatStatePayload | null;
}

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; data: BillingData };

async function loadBilling(): Promise<BillingData> {
  const [subRes, usageRes, invoicesRes, plansRes, seatsRes] = await Promise.all([
    fetch("/api/billing/subscription"),
    fetch("/api/billing/usage"),
    fetch("/api/billing/invoices"),
    fetch("/api/billing/plans"),
    fetch("/api/account/seats"),
  ]);
  if (!subRes.ok || !usageRes.ok || !invoicesRes.ok || !plansRes.ok) {
    throw new Error(`billing endpoints: ${subRes.status}/${usageRes.status}/${invoicesRes.status}/${plansRes.status}`);
  }
  const [sub, usage, invoices, plans, seats] = await Promise.all([
    subRes.json(),
    usageRes.json(),
    invoicesRes.json(),
    plansRes.json(),
    seatsRes.ok ? seatsRes.json() : Promise.resolve(null),
  ]);
  return {
    subscription: sub.subscription ?? null,
    usage,
    invoices: invoices.invoices ?? [],
    plans: plans.plans ?? [],
    seats: seats
      ? {
          seatsUsed: Number(seats.seatsUsed ?? 0),
          seatLimit: seats.seatLimit ?? null,
        }
      : null,
  };
}

export function BillingDashboard() {
  const t = useTranslations("Billing");
  const { accountRole, profileLoading } = useAuth();
  const canManageAddons = accountRole ? canEditSettings(accountRole) : false;
  const [state, setState] = useState<State>({ status: "loading" });
  const [addons, setAddons] = useState<AddonsPayload | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (profileLoading || !canManageAddons) return;
    let cancelled = false;
    fetch("/api/billing/addons")
      .then(async (res) => {
        if (!res.ok) throw new Error(`addons endpoint: ${res.status}`);
        return (await res.json()) as AddonsPayload;
      })
      .then((data) => {
        if (!cancelled) setAddons(data);
      })
      .catch((err) => {
        console.error("[billing] addons load failed:", err);
        if (!cancelled) setAddons(null);
      });
    return () => {
      cancelled = true;
    };
  }, [profileLoading, canManageAddons, reloadKey]);

  useEffect(() => {
    let cancelled = false;
    loadBilling()
      .then((data) => {
        if (!cancelled) setState({ status: "ready", data });
      })
      .catch((err) => {
        console.error("[billing] load failed:", err);
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  // El "loading" del retry se setea en el MISMO evento que dispara el
  // refetch: hacerlo dentro del effect provocaría un render en cascada.
  // En el montaje inicial ya es el estado inicial, así que no hace falta.
  const retry = useCallback(() => {
    setState({ status: "loading" });
    setReloadKey((k) => k + 1);
  }, []);

  const refresh = useCallback(() => {
    setReloadKey((k) => k + 1);
  }, []);

  return (
    <div>
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t("settings.pageTitle")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.pageDesc")}
        </p>
      </div>

      {state.status === "loading" ? (
        <p className="mt-6 text-sm text-muted-foreground">
          {t("settings.loading")}
        </p>
      ) : null}

      {state.status === "error" ? (
        <div className="mt-6 flex items-center gap-3 rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
          {t("settings.loadError")}
          <Button variant="outline" size="sm" onClick={retry}>
            {t("settings.retry")}
          </Button>
        </div>
      ) : null}

      {state.status === "ready" ? (
        <div className="mt-6 flex flex-col gap-6">
          <BillingSubscriptionCard
            subscription={state.data.subscription}
            canManageSeats={canManageAddons}
            canDowngrade={accountRole === "owner"}
            seatsUsed={state.data.seats?.seatsUsed ?? 0}
            onChanged={refresh}
          />
          <div className="grid gap-6 lg:grid-cols-2 lg:items-start">
            <BillingUsageCard usage={state.data.usage} />
            <BillingInvoicesTable invoices={state.data.invoices} />
          </div>
          {addons ? <BillingAddonPacksCard addons={addons} /> : null}
          <BillingPlansGrid
            plans={state.data.plans}
            currentPlanId={state.data.subscription?.planId ?? null}
            currentStatus={state.data.subscription?.status ?? null}
          />
        </div>
      ) : null}
    </div>
  );
}
