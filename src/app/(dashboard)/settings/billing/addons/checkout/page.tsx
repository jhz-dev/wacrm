"use client";

// ============================================================
// /settings/billing/addons/checkout?pack=<id> — compra one-time de
// un paquete de conversaciones IA (migración 094).
//
// Mismo flujo seguro que el checkout de plan: la tarjeta NUNCA toca
// nuestro server (tokenización directa contra Wompi con la llave
// pública); GET /api/billing/checkout entrega config + aceptación y
// GET /api/billing/addons entrega el catálogo/elegibilidad (precio
// real de DB). POST /api/billing/addons/checkout cobra one-time y,
// si el banco pide 3DS, se reanuda con `purchaseId` persistido
// server-side (nunca un source id crudo).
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
import { getDateLocale } from "@/i18n/date-locale";
import { formatCop } from "@/lib/currency";
import type { AddonPackPayload, AddonsPayload } from "@/components/billing/types";
import {
  normalizeAddonCheckoutResponse,
  type AddonCheckoutResponse,
} from "./addon-checkout-response";

type Phase =
  | "loading"
  | "not-configured"
  | "config-error"
  | "not-eligible"
  | "form"
  | "tokenizing"
  | "processing"
  | "three-ds"
  | "approved"
  | "declined"
  | "pending"
  | "error";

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

export default function AddonCheckoutPage() {
  return (
    <Suspense fallback={null}>
      <AddonCheckoutPageInner />
    </Suspense>
  );
}

function AddonCheckoutPageInner() {
  const searchParams = useSearchParams();
  const tAddons = useTranslations("Billing.addons");
  const tCheckout = useTranslations("Billing.checkout");
  const dateLocale = getDateLocale(useLocale());

  const requestedPack = searchParams.get("pack");
  const [config, setConfig] = useState<CheckoutConfig | null>(null);
  const [pack, setPack] = useState<AddonPackPayload | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string | null>(null);
  const [declinedMessage, setDeclinedMessage] = useState<string | null>(null);
  const [approvedUntil, setApprovedUntil] = useState<string | null>(null);
  const [purchaseId, setPurchaseId] = useState<string | null>(null);

  const [cardNumber, setCardNumber] = useState("");
  const [cardName, setCardName] = useState("");
  const [exp, setExp] = useState("");
  const [cvc, setCvc] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [acceptHabeas, setAcceptHabeas] = useState(false);

  const pollingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [cfgRes, addonsRes] = await Promise.all([
          fetch("/api/billing/checkout"),
          fetch("/api/billing/addons"),
        ]);
        if (!cfgRes.ok) throw new Error(`config ${cfgRes.status}`);
        const cfg = (await cfgRes.json()) as CheckoutConfig;
        const addons = addonsRes.ok
          ? ((await addonsRes.json()) as AddonsPayload)
          : null;
        if (cancelled) return;
        setConfig(cfg);
        const requested = addons?.packs.find((p) => p.id === requestedPack) ?? null;
        setPack(requested);
        if (!cfg.configured) {
          setPhase("not-configured");
        } else if (
          !requested ||
          !addons?.enabled ||
          !addons.eligible
        ) {
          setPhase("not-eligible");
        } else if (!cfg.acceptance) {
          setPhase("config-error");
        } else {
          setPhase("form");
        }
      } catch (err) {
        console.error("[addon checkout] config load failed:", err);
        if (!cancelled) setPhase("config-error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [requestedPack]);

  async function tokenizeCard(): Promise<string | null> {
    if (!config?.baseUrl || !config?.publicKey) return null;
    const expMatch = /^(\d{2})\s*\/\s*(\d{2,4})$/.exec(exp.trim());
    if (!expMatch) {
      setError(tCheckout("expInvalid"));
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
      setError(tCheckout("tokenFailed", { message: String(res.status) }));
      return null;
    }
    return tokenId;
  }

  async function sendCheckout(
    body: Record<string, unknown>,
  ): Promise<AddonCheckoutResponse | null> {
    const res = await fetch("/api/billing/addons/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as
      | AddonCheckoutResponse
      | null;
    return normalizeAddonCheckoutResponse(res, payload);
  }

  function handleResult(r: AddonCheckoutResponse): "done" | "keep-polling" {
    switch (r.status) {
      case "approved":
        setApprovedUntil(
          r.purchase?.expires_at
            ? format(new Date(r.purchase.expires_at), "d MMM yyyy", {
                locale: dateLocale,
              })
            : null,
        );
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
        if (r.purchaseId) setPurchaseId(r.purchaseId);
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
    if (!pack || !acceptTerms || !acceptHabeas || !config?.acceptance) {
      setError(tCheckout("mustAccept"));
      return;
    }
    setPhase("tokenizing");
    let cardToken: string | null = null;
    try {
      cardToken = await tokenizeCard();
    } catch (err) {
      console.error("[addon checkout] tokenización falló:", err);
    }
    if (!cardToken) {
      setPhase("form");
      return;
    }
    setPhase("processing");
    const r = await sendCheckout({
      packId: pack.id,
      cardToken,
      acceptanceToken: config.acceptance.acceptanceToken,
      acceptPersonalAuth: config.acceptance.acceptPersonalAuth,
    });
    if (!r) {
      setError(tCheckout("loadFailed"));
      setPhase("form");
      return;
    }
    const outcome = handleResult(r);
    if (outcome === "keep-polling" && r.purchaseId) {
      void pollThreeDs(r.purchaseId);
    }
  }

  async function pollThreeDs(activePurchaseId: string) {
    if (pollingRef.current || !config?.acceptance) return;
    pollingRef.current = true;
    try {
      for (let i = 0; i < 60; i++) {
        await new Promise((resolve) => window.setTimeout(resolve, 3000));
        const r = await sendCheckout({
          purchaseId: activePurchaseId,
          acceptanceToken: config.acceptance.acceptanceToken,
          acceptPersonalAuth: config.acceptance.acceptPersonalAuth,
        });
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
          {tAddons("checkoutTitle")}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {pack
            ? tAddons("checkoutDesc", { name: pack.name })
            : tAddons("checkoutTitle")}
        </p>
      </div>

      {(phase === "loading" || phase === "config-error") && (
        <Card className="mt-6">
          <CardContent className="flex items-center gap-3 py-8 text-sm text-muted-foreground">
            {phase === "loading" ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {tAddons("loading")}
              </>
            ) : (
              <>
                <ShieldAlert className="size-4 text-amber-600" />
                {tCheckout("loadFailed")}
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
              {tCheckout("notConfiguredTitle")}
            </CardTitle>
            <CardDescription>{tCheckout("notConfiguredDesc")}</CardDescription>
          </CardHeader>
        </Card>
      )}

      {phase === "not-eligible" && (
        <Card className="mt-6 border-amber-600/30 bg-amber-500/5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="size-5 text-amber-600" />
              {tAddons("checkoutNotEligibleTitle")}
            </CardTitle>
            <CardDescription>
              {tAddons("checkoutNotEligibleDesc")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/settings/billing#addons">
              <Button variant="outline">{tCheckout("backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {phase === "approved" && (
        <Card className="mt-6 border-emerald-800/30 bg-emerald-800/5">
          <CardHeader className="items-center text-center">
            <CheckCircle className="mb-2 size-10 text-emerald-700 dark:text-emerald-500" />
            <CardTitle>{tAddons("checkoutSuccessTitle")}</CardTitle>
            <CardDescription>
              {approvedUntil && pack
                ? tAddons("checkoutSuccessDesc", {
                    name: pack.name,
                    date: approvedUntil,
                  })
                : tAddons("checkoutSuccessTitle")}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex justify-center">
            <Link href="/settings/billing#addons">
              <Button variant="outline">{tCheckout("backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {(phase === "declined" || phase === "error") && (
        <Card className="mt-6 border-red-500/30 bg-red-500/5">
          <CardHeader>
            <CardTitle>{tCheckout("declinedTitle")}</CardTitle>
            <CardDescription>
              {declinedMessage ?? error ?? tCheckout("declinedTitle")}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex gap-2">
            <Button variant="outline" onClick={() => setPhase("form")}>
              {tCheckout("declinedRetry")}
            </Button>
            <Link href="/settings/billing#addons">
              <Button variant="ghost">{tCheckout("backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {phase === "pending" && (
        <Card className="mt-6">
          <CardHeader>
            <CardTitle>{tCheckout("pendingTitle")}</CardTitle>
            <CardDescription>{tCheckout("pendingDesc")}</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/settings/billing#addons">
              <Button variant="outline">{tCheckout("backToBilling")}</Button>
            </Link>
          </CardContent>
        </Card>
      )}

      {phase === "three-ds" && (
        <Card className="mt-6">
          <CardContent className="flex items-center gap-3 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            {purchaseId ? tCheckout("threeDsDesc") : tCheckout("loadFailed")}
          </CardContent>
        </Card>
      )}

      {(phase === "form" || busy) && config?.configured && pack && (
        <Card className="mt-6">
          <CardHeader>
            <CardTitle className="text-base">
              {tCheckout("cardSectionTitle")}
            </CardTitle>
            <CardDescription className="flex items-baseline gap-1">
              {tAddons("checkoutTotalLabel")}:{" "}
              <span className="text-lg font-bold text-foreground">
                {formatCop(pack.price_cop)}
              </span>
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              {error && phase === "form" && (
                <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-500">
                  {error}
                </div>
              )}
              <div className="flex flex-col gap-2">
                <Label htmlFor="addonCardNumber" className="text-muted-foreground">
                  {tCheckout("cardNumberLabel")}
                </Label>
                <Input
                  id="addonCardNumber"
                  inputMode="numeric"
                  autoComplete="cc-number"
                  placeholder={tCheckout("cardNumberPlaceholder")}
                  value={cardNumber}
                  onChange={(e) => setCardNumber(e.target.value)}
                  required
                  disabled={busy}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="addonCardName" className="text-muted-foreground">
                  {tCheckout("cardNameLabel")}
                </Label>
                <Input
                  id="addonCardName"
                  autoComplete="cc-name"
                  placeholder={tCheckout("cardNamePlaceholder")}
                  value={cardName}
                  onChange={(e) => setCardName(e.target.value)}
                  required
                  disabled={busy}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="addonExp" className="text-muted-foreground">
                    {tCheckout("expLabel")}
                  </Label>
                  <Input
                    id="addonExp"
                    inputMode="numeric"
                    autoComplete="cc-exp"
                    placeholder={tCheckout("expPlaceholder")}
                    value={exp}
                    onChange={(e) => setExp(e.target.value)}
                    required
                    disabled={busy}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="addonCvc" className="text-muted-foreground">
                    {tCheckout("cvcLabel")}
                  </Label>
                  <Input
                    id="addonCvc"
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
                      {tCheckout("acceptTermsLabel")}{" "}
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
                      {tCheckout("acceptHabeasLabel")}{" "}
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
                      ? tCheckout("tokenizing")
                      : tCheckout("processing")}
                  </>
                ) : (
                  tAddons("checkoutPayButton")
                )}
              </Button>
              <p className="text-center text-xs text-muted-foreground">
                <Link
                  href="/settings/billing#addons"
                  className="underline underline-offset-4"
                >
                  {tCheckout("backToBilling")}
                </Link>
              </p>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
