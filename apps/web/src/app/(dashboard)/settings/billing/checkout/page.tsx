"use client";

// ============================================================
// /settings/billing/checkout?plan=<id> — primer cobro (T3A.3).
//
// Flujo (la tarjeta NUNCA toca nuestro server):
//   1. GET /api/billing/checkout → baseUrl + llave pública + contratos
//      de aceptación prefirmados (términos y habeas data).
//   2. El browser tokeniza la tarjeta directo contra Wompi
//      (POST {baseUrl}/tokens/cards con la llave pública).
//   3. POST /api/billing/checkout con el token → el server crea la
//      fuente, la invoice y el primer cobro (COF recurrente).
//   4. Si el banco exige 3DS: se abre el desafío y se reintenta con
//      el checkoutSessionId devuelto por el server (la fuente queda
//      persistida server-side ligada a la cuenta — fix C1) hasta que
//      la fuente esté AVAILABLE.
//
// Sin claves Wompi en el servidor la página muestra el estado
// "pasarela no configurada" (copy honesto para el desarrollo local;
// el spike en vivo de T3A.3 queda pendiente de claves sandbox).
// ============================================================

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { format } from "date-fns";
import { CheckCircle, ShieldAlert, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { BillingIntervalToggle } from "@/components/billing/interval-toggle";
import { CheckoutChargeDisclosure } from "./charge-disclosure";
import { getDateLocale } from "@/i18n/date-locale";
import { formatCop } from "@/lib/currency";
import {
  MAX_SEATS,
  checkoutAmountCop,
  extraSeatPriceCop,
  includedSeatsFor,
  isHybridSeatPlan,
  planPriceCop,
  type SeatPlan,
} from "@/lib/billing/seats";
import {
  isPlanId,
  type BillingInterval,
  type PlanId,
} from "@/lib/billing/types";
import type { PlanPayload } from "@/components/billing/types";
import {
  approvedInvoiceInterval,
  buildCheckoutRequestBody,
  resolveCheckoutInterval,
} from "./checkout-interval";
import {
  normalizeCheckoutResponse,
  type CheckoutResponse,
} from "./checkout-response";

type Phase =
  | "loading"
  | "not-configured"
  | "config-error"
  | "form"
  | "tokenizing"
  | "processing"
  | "three-ds"
  | "approved"
  | "declined"
  | "pending"
  | "error"
  | "free-not-needed";

interface CheckoutConfig {
  configured: boolean;
  baseUrl?: string;
  publicKey?: string;
  acceptance?: {
    acceptanceToken: string;
    acceptPersonalAuth: string;
    termsUrl: string;
    habeasDataUrl: string;
  } | null;
}

function planToSeatPlan(plan: PlanPayload): SeatPlan {
  return {
    maxAgents: plan.max_agents,
    includedSeats: plan.included_seats ?? plan.max_agents ?? 1,
    extraSeatPriceCopMonthly: plan.extra_seat_price_cop_monthly ?? null,
    extraSeatPriceCopYearly: plan.extra_seat_price_cop_yearly ?? null,
    priceCopMonthly: plan.price_cop_monthly,
    priceCopYearly: plan.price_cop_yearly,
  };
}

export default function CheckoutPage() {
  return (
    <Suspense fallback={null}>
      <CheckoutPageInner />
    </Suspense>
  );
}

function CheckoutPageInner() {
  const searchParams = useSearchParams();
  const t = useTranslations("Billing");
  const dateLocale = getDateLocale(useLocale());

  const requestedPlan = searchParams.get("plan");
  const querySeats = searchParams.get("seats");
  const [config, setConfig] = useState<CheckoutConfig | null>(null);
  const [plans, setPlans] = useState<PlanPayload[]>([]);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string | null>(null);
  const [declinedMessage, setDeclinedMessage] = useState<string | null>(null);
  const [approvedUntil, setApprovedUntil] = useState<string | null>(null);
  const [approvedInterval, setApprovedInterval] =
    useState<BillingInterval | null>(null);
  const [billingInterval, setBillingInterval] = useState<BillingInterval>(() =>
    resolveCheckoutInterval(searchParams.get("interval")),
  );

  const [cardNumber, setCardNumber] = useState("");
  const [cardName, setCardName] = useState("");
  const [exp, setExp] = useState("");
  const [cvc, setCvc] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [acceptHabeas, setAcceptHabeas] = useState(false);
  const [seatsInput, setSeatsInput] = useState("2");

  const pollingRef = useRef(false);

  const planId: PlanId = isPlanId(requestedPlan) ? requestedPlan : "starter";
  const plan = plans.find((p) => p.id === planId) ?? null;
  const seatPlan = plan ? planToSeatPlan(plan) : null;
  const isHybrid = isHybridSeatPlan(seatPlan);
  const includedSeats = seatPlan ? includedSeatsFor(seatPlan) : 1;
  const minSeats = isHybrid ? includedSeats : 1;
  const parsedSeats = Number(seatsInput);
  const seatsValid =
    !isHybrid ||
    (Number.isInteger(parsedSeats) &&
      parsedSeats >= minSeats &&
      parsedSeats <= MAX_SEATS);
  const effectiveSeats = isHybrid
    ? seatsValid
      ? parsedSeats
      : minSeats
    : 1;
  const totalAmountCop =
    seatPlan != null
      ? checkoutAmountCop(seatPlan, effectiveSeats, billingInterval)
      : 0;
  const extraSeatsCount = isHybrid
    ? Math.max(effectiveSeats - includedSeats, 0)
    : 0;
  const extraSeatPrice = seatPlan
    ? extraSeatPriceCop(seatPlan, billingInterval)
    : 0;
  const basePrice = seatPlan ? planPriceCop(seatPlan, billingInterval) : 0;
  const periodLabel =
    billingInterval === "yearly"
      ? t("settings.perYear")
      : t("settings.perMonth");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [cfgRes, plansRes] = await Promise.all([
          fetch("/api/billing/checkout"),
          fetch("/api/billing/plans"),
        ]);
        if (!cfgRes.ok) throw new Error(`config ${cfgRes.status}`);
        const cfg = (await cfgRes.json()) as CheckoutConfig;
        const plansData = plansRes.ok
          ? ((await plansRes.json()) as { plans: PlanPayload[] })
          : { plans: [] };
        if (cancelled) return;
        setConfig(cfg);
        const loadedPlans = plansData.plans ?? [];
        setPlans(loadedPlans);
        const selectedId: PlanId = isPlanId(requestedPlan)
          ? requestedPlan
          : "starter";
        const selectedPlan = loadedPlans.find((p) => p.id === selectedId);
        if (selectedPlan) {
          const selectedSeatPlan = planToSeatPlan(selectedPlan);
          if (isHybridSeatPlan(selectedSeatPlan)) {
            const min = includedSeatsFor(selectedSeatPlan);
            const fromQuery = Number(querySeats);
            const initial =
              Number.isInteger(fromQuery) && fromQuery >= min && fromQuery <= MAX_SEATS
                ? fromQuery
                : min;
            setSeatsInput(String(initial));
          } else {
            setSeatsInput("1");
          }
        }
        const freeSelected =
          selectedId === "free" || selectedPlan?.is_free === true;
        setPhase(
          freeSelected
            ? "free-not-needed"
            : !cfg.configured
              ? "not-configured"
              : !cfg.acceptance
                ? "config-error"
                : "form",
        );
      } catch (err) {
        console.error("[checkout] config load failed:", err);
        if (!cancelled) setPhase("config-error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [requestedPlan, querySeats]);

  async function tokenizeCard(): Promise<string | null> {
    if (!config?.baseUrl || !config?.publicKey) return null;
    const expMatch = /^(\d{2})\s*\/\s*(\d{2,4})$/.exec(exp.trim());
    if (!expMatch) {
      setError(t("checkout.expInvalid"));
      return null;
    }
    const expMonth = expMatch[1];
    const expYear = expMatch[2].slice(-2);
    const res = await fetch(`${config.baseUrl}/tokens/cards`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.publicKey}`,
      },
      body: JSON.stringify({
        number: cardNumber.replace(/[\s-]/g, ""),
        cvc,
        exp_month: expMonth,
        exp_year: expYear,
        card_holder: cardName,
        status: "CREATED",
      }),
    });
    const payload = (await res.json().catch(() => null)) as {
      status?: string;
      data?: { id?: string };
    } | null;
    const tokenId = payload?.data?.id;
    if (!res.ok || !tokenId) {
      setError(t("checkout.tokenFailed", { message: String(res.status) }));
      return null;
    }
    return tokenId;
  }

  async function sendCheckout(body: Record<string, unknown>): Promise<CheckoutResponse | null> {
    const res = await fetch("/api/billing/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as CheckoutResponse | null;
    // FIX M5: body inválido/no-JSON → 'error', nunca approved implícito.
    return normalizeCheckoutResponse(res, payload);
  }

  function handleResult(r: CheckoutResponse): "done" | "keep-polling" {
    switch (r.status) {
      case "approved":
        setApprovedUntil(
          r.invoice?.periodEnd
            ? format(new Date(r.invoice.periodEnd), "d MMM yyyy", { locale: dateLocale })
            : null,
        );
        setApprovedInterval(approvedInvoiceInterval(r, billingInterval));
        setPhase("approved");
        return "done";
      case "pending":
        setPhase("pending");
        return "done";
      case "declined":
        setDeclinedMessage(r.message ?? r.error ?? null);
        setPhase("declined");
        return "done";
      case "three_ds_pending":
        if (r.threeDsUrl) window.open(r.threeDsUrl, "_blank", "noopener");
        setPhase("three-ds");
        return "keep-polling";
      default:
        setError(r.error ?? r.message ?? null);
        setPhase("error");
        return "done";
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (planId === "free" || plan?.is_free === true) return;
    if (!seatsValid) {
      setError(
        t("checkout.seatsOutOfRange", { min: minSeats, max: MAX_SEATS }),
      );
      setPhase("form");
      return;
    }
    if (!acceptTerms || !acceptHabeas || !config?.acceptance) {
      setError(t("checkout.mustAccept"));
      return;
    }
    setPhase("tokenizing");
    let cardToken: string | null = null;
    try {
      cardToken = await tokenizeCard();
    } catch (err) {
      console.error("[checkout] tokenización falló:", err);
    }
    if (!cardToken) {
      setPhase("form");
      return;
    }
    setPhase("processing");
    const r = await sendCheckout(
      buildCheckoutRequestBody({
        planId,
        seats: isHybrid ? effectiveSeats : 1,
        interval: billingInterval,
        cardToken,
        acceptanceToken: config.acceptance.acceptanceToken,
        acceptPersonalAuth: config.acceptance.acceptPersonalAuth,
      }),
    );
    if (!r) {
      setError(t("checkout.loadFailed"));
      setPhase("form");
      return;
    }
    const outcome = handleResult(r);
    if (outcome === "keep-polling" && r.checkoutSessionId) {
      void pollThreeDs(r.checkoutSessionId);
    }
  }

  async function pollThreeDs(checkoutSessionId: string) {
    if (pollingRef.current || !config?.acceptance) return;
    pollingRef.current = true;
    try {
      for (let i = 0; i < 60; i++) {
        await new Promise((resolve) => window.setTimeout(resolve, 3000));
        const r = await sendCheckout(
          buildCheckoutRequestBody({
            planId,
            seats: isHybrid ? effectiveSeats : 1,
            interval: billingInterval,
            checkoutSessionId,
            acceptanceToken: config.acceptance!.acceptanceToken,
            acceptPersonalAuth: config.acceptance!.acceptPersonalAuth,
          }),
        );
        if (!r) continue;
        if (handleResult(r) === "done") return;
      }
    } finally {
      pollingRef.current = false;
    }
  }

  const busy = phase === "tokenizing" || phase === "processing";

  return (
    <div className="mx-auto max-w-xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t("checkout.pageTitle")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {plan
            ? t("checkout.pageDesc", { plan: plan.name })
            : t("checkout.pageTitle")}
        </p>
      </div>

      {(phase === "loading" || phase === "config-error") && (
        <Card className="mt-6">
          <CardContent className="flex items-center gap-3 py-8 text-sm text-muted-foreground">
            {phase === "loading" ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t("settings.loading")}
              </>
            ) : (
              <>
                <ShieldAlert className="size-4 text-amber-600" />
                {t("checkout.loadFailed")}
              </>
            )}
          </CardContent>
        </Card>
      )}

      {phase === "not-configured" && (
        <Card className="mt-6 border-amber-600/30 bg-amber-500/5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="size-5 text-amber-600" />
              {t("checkout.notConfiguredTitle")}
            </CardTitle>
            <CardDescription>{t("checkout.notConfiguredDesc")}</CardDescription>
          </CardHeader>
        </Card>
      )}

      {phase === "free-not-needed" && (
        <Card className="mt-6 border-emerald-800/30 bg-emerald-800/5">
          <CardHeader>
            <CardTitle>{t("checkout.freePlanTitle")}</CardTitle>
            <CardDescription>{t("checkout.freePlanDesc")}</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/settings/billing">
              <Button variant="outline">{t("checkout.backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {phase === "approved" && (
        <Card className="mt-6 border-emerald-800/30 bg-emerald-800/5">
          <CardHeader className="items-center text-center">
            <CheckCircle className="mb-2 size-10 text-emerald-700 dark:text-emerald-500" />
            <CardTitle>{t("checkout.successTitle")}</CardTitle>
            <CardDescription>
              {approvedUntil && plan
                ? t("checkout.successDesc", { plan: plan.name, date: approvedUntil })
                : t("checkout.successTitle")}
            </CardDescription>
            {approvedInterval ? (
              <p className="text-xs text-muted-foreground">
                {t("checkout.successInterval", {
                  interval: t(
                    approvedInterval === "yearly"
                      ? "settings.intervalYearly"
                      : "settings.intervalMonthly",
                  ),
                })}
              </p>
            ) : null}
          </CardHeader>
          <CardContent className="flex justify-center">
            <Link href="/settings/billing">
              <Button variant="outline">{t("checkout.backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {(phase === "declined" || phase === "error") && (
        <Card className="mt-6 border-red-500/30 bg-red-500/5">
          <CardHeader>
            <CardTitle>{t("checkout.declinedTitle")}</CardTitle>
            <CardDescription>
              {declinedMessage ?? error ?? t("checkout.declinedTitle")}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex gap-2">
            <Button variant="outline" onClick={() => setPhase("form")}>
              {t("checkout.declinedRetry")}
            </Button>
            <Link href="/settings/billing">
              <Button variant="ghost">{t("checkout.backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {phase === "pending" && (
        <Card className="mt-6">
          <CardHeader>
            <CardTitle>{t("checkout.pendingTitle")}</CardTitle>
            <CardDescription>{t("checkout.pendingDesc")}</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/settings/billing">
              <Button variant="outline">{t("checkout.backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {phase === "three-ds" && (
        <Card className="mt-6">
          <CardContent className="flex items-center gap-3 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            {t("checkout.threeDsDesc")}
          </CardContent>
        </Card>
      )}

      {(phase === "form" || busy) &&
        config?.configured &&
        plan &&
        planId !== "free" &&
        plan.is_free !== true && (
        <Card className="mt-6">
          <CardHeader>
            <CardTitle className="text-base">
              {t("checkout.cardSectionTitle")}
            </CardTitle>
            <CardDescription className="flex items-baseline gap-1">
              {billingInterval === "yearly"
                ? t("checkout.totalLabelAnnual")
                : t("checkout.totalLabelMonthly")}
              :{" "}
              <span className="text-lg font-bold text-foreground">
                {formatCop(totalAmountCop)}
              </span>
              <span>{periodLabel}</span>
            </CardDescription>
            <CheckoutChargeDisclosure
              interval={billingInterval}
              totalCop={totalAmountCop}
            />
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              {error && phase === "form" && (
                <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-500">
                  {error}
                </div>
              )}
              <div className="flex flex-col gap-2">
                <Label className="text-muted-foreground">
                  {t("checkout.intervalLabel")}
                </Label>
                <BillingIntervalToggle
                  value={billingInterval}
                  onChange={setBillingInterval}
                  disabled={busy}
                />
              </div>
              {isHybrid ? (
                <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-3">
                  <Label htmlFor="seats" className="text-muted-foreground">
                    {t("checkout.seatsLabel")}
                  </Label>
                  <Input
                    id="seats"
                    type="number"
                    min={minSeats}
                    max={MAX_SEATS}
                    value={seatsInput}
                    onChange={(e) => setSeatsInput(e.target.value)}
                    disabled={busy}
                    required
                  />
                  <p className="text-xs text-muted-foreground">
                    {t("checkout.seatsHint", {
                      min: minSeats,
                      price: formatCop(extraSeatPrice),
                      period: periodLabel,
                    })}
                  </p>
                  <div className="text-xs text-muted-foreground">
                    <p>
                      {t("checkout.seatsBaseLine", {
                        plan: plan.name,
                        included: includedSeats,
                        price: formatCop(basePrice),
                        period: periodLabel,
                      })}
                    </p>
                    {extraSeatsCount > 0 ? (
                      <p>
                        {t("checkout.seatsExtraLine", {
                          count: extraSeatsCount,
                          price: formatCop(extraSeatPrice),
                          total: formatCop(extraSeatsCount * extraSeatPrice),
                          period: periodLabel,
                        })}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
              <div className="flex flex-col gap-2">
                <Label htmlFor="cardNumber" className="text-muted-foreground">
                  {t("checkout.cardNumberLabel")}
                </Label>
                <Input
                  id="cardNumber"
                  inputMode="numeric"
                  autoComplete="cc-number"
                  placeholder={t("checkout.cardNumberPlaceholder")}
                  value={cardNumber}
                  onChange={(e) => setCardNumber(e.target.value)}
                  required
                  disabled={busy}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="cardName" className="text-muted-foreground">
                  {t("checkout.cardNameLabel")}
                </Label>
                <Input
                  id="cardName"
                  autoComplete="cc-name"
                  placeholder={t("checkout.cardNamePlaceholder")}
                  value={cardName}
                  onChange={(e) => setCardName(e.target.value)}
                  required
                  disabled={busy}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="exp" className="text-muted-foreground">
                    {t("checkout.expLabel")}
                  </Label>
                  <Input
                    id="exp"
                    inputMode="numeric"
                    autoComplete="cc-exp"
                    placeholder={t("checkout.expPlaceholder")}
                    value={exp}
                    onChange={(e) => setExp(e.target.value)}
                    required
                    disabled={busy}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="cvc" className="text-muted-foreground">
                    {t("checkout.cvcLabel")}
                  </Label>
                  <Input
                    id="cvc"
                    inputMode="numeric"
                    autoComplete="cc-csc"
                    placeholder="123"
                    value={cvc}
                    onChange={(e) => setCvc(e.target.value)}
                    required
                    disabled={busy}
                  />
                </div>
              </div>

              {config.acceptance && (
                <div className="flex flex-col gap-2 text-sm text-muted-foreground">
                  <label className="flex items-start gap-2">
                    <Checkbox
                      checked={acceptTerms}
                      onCheckedChange={(v) => setAcceptTerms(v === true)}
                      disabled={busy}
                      className="mt-0.5"
                    />
                    <span>
                      {t("checkout.acceptTermsLabel")}{" "}
                      <a
                        href={config.acceptance.termsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-primary underline underline-offset-4"
                      >
                        PDF
                      </a>
                    </span>
                  </label>
                  <label className="flex items-start gap-2">
                    <Checkbox
                      checked={acceptHabeas}
                      onCheckedChange={(v) => setAcceptHabeas(v === true)}
                      disabled={busy}
                      className="mt-0.5"
                    />
                    <span>
                      {t("checkout.acceptHabeasLabel")}{" "}
                      <a
                        href={config.acceptance.habeasDataUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-primary underline underline-offset-4"
                      >
                        PDF
                      </a>
                    </span>
                  </label>
                </div>
              )}

              <Button type="submit" disabled={busy} className="h-10 w-full">
                {busy ? (
                  <>
                    <Loader2 className="mr-2 size-4 animate-spin" />
                    {phase === "tokenizing"
                      ? t("checkout.tokenizing")
                      : t("checkout.processing")}
                  </>
                ) : (
                  t("checkout.payButton")
                )}
              </Button>
              <p className="text-center text-xs text-muted-foreground">
                <Link
                  href="/settings/billing"
                  className="underline underline-offset-4"
                >
                  {t("checkout.backToBilling")}
                </Link>
              </p>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
