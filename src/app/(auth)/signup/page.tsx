"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import { MARKETING_URL } from "@/lib/marketing-url";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { MessageSquare, CheckCircle, UsersRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { PLANS } from "@/lib/billing/plans";
import type { BillingInterval, PlanId } from "@/lib/billing/types";
import { formatCop } from "@/lib/currency";
import {
  buildSignupOptions,
  parseSignupInterval,
  parseSignupPlan,
} from "./signup-options";

// `useSearchParams` opts the component out of static prerendering
// unless wrapped in Suspense — same pattern as /login.
export default function SignupPage() {
  return (
    <Suspense fallback={null}>
      <SignupPageInner />
    </Suspense>
  );
}

function SignupPageInner() {
  const searchParams = useSearchParams();
  // When the user lands here from `/join/<token>` we carry the
  // invite token in the query so it survives the signup → email
  // verification → redirect round-trip. `emailRedirectTo` below
  // sends the verified user to /join/<token> so they land on the
  // redeem step instead of being dropped on /dashboard.
  const inviteToken = searchParams.get("invite");
  // Deep-link desde /pricing: ?plan=<id>&interval=yearly|monthly.
  // Con invitación se ignora el plan (el invitado hereda el del dueño).
  const requestedPlan = parseSignupPlan(searchParams.get("plan"));
  const requestedInterval = parseSignupInterval(searchParams.get("interval"));
  const locale = useLocale();
  const t = useTranslations("SignupPage");
  const tb = useTranslations("Billing");

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  // Tier elegido: viaja en la metadata del signUp y el trigger
  // `on_auth_user_created_trial` (074) llama a start_trial — Free crea
  // una suscripción active rodante sin trial; pagos abren su trial
  // (15 Starter, 20 Pro/Business). Sin query, Free es el default.
  const [plan, setPlan] = useState<PlanId>(() =>
    inviteToken ? "free" : requestedPlan,
  );
  const requestedCycle: BillingInterval = inviteToken ? "monthly" : requestedInterval;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const supabase = createClient();

  const selectedPlan = PLANS.find((p) => p.id === plan) ?? PLANS[0];
  const selectedIsFree = selectedPlan.isFree || selectedPlan.id === "free";
  const summaryTitle = selectedIsFree
    ? t("summaryFree")
    : requestedCycle === "yearly"
      ? t("summaryYearly", { plan: selectedPlan.name })
      : t("summaryMonthly", { plan: selectedPlan.name });
  const summaryNote = selectedIsFree
    ? t("summaryFreeNote")
    : t("summaryTrialNote", { days: selectedPlan.trialDays });

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError(t("passwordsMismatch"));
      return;
    }

    if (password.length < 6) {
      setError(t("passwordTooShort"));
      return;
    }

    setLoading(true);

    // FIX F6: la construcción de options vive en signup-options.ts
    // (helper puro y testeado): el tier viaja en data.plan solo en
    // signups sin invitación, y el redirect vuelve siempre a nuestro
    // /auth/callback con el destino correcto.
    const options = buildSignupOptions({
      fullName,
      inviteToken,
      plan,
      interval: requestedCycle,
      origin: window.location.origin,
      locale,
    });

    const { error } = await supabase.auth.signUp({
      email,
      password,
      options,
    });

    if (error) {
      setError(error.message);
      setLoading(false);
      return;
    }

    setSuccess(true);
    setLoading(false);
  };

  if (success) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4">
        <Card className="w-full max-w-md border-border bg-card">
          <CardHeader className="items-center text-center">
            <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
              <CheckCircle className="h-6 w-6 text-primary" />
            </div>
            <CardTitle className="text-xl text-foreground">
              {t("checkEmailTitle")}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t.rich("checkEmailDesc", {
                email,
                strong: (chunks) => (
                  <span className="text-foreground">{chunks}</span>
                ),
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Link
              href={
                inviteToken
                  ? `/login?invite=${encodeURIComponent(inviteToken)}`
                  : "/login"
              }
            >
              <Button
                variant="outline"
                className="w-full border-border text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {t("backToSignIn")}
              </Button>
            </Link>
          </CardContent>
        </Card>
        <a
          href={MARKETING_URL}
          className="mt-6 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
        >
          Chatteo
        </a>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md border-border bg-card">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
            {inviteToken ? (
              <UsersRound className="h-6 w-6 text-primary" />
            ) : (
              <MessageSquare className="h-6 w-6 text-primary" />
            )}
          </div>
          <CardTitle className="text-xl text-foreground">
            {inviteToken ? t("titleJoin") : t("title")}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {inviteToken ? t("descJoin") : t("desc")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSignup} className="flex flex-col gap-4">
            {error && (
              <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="fullName" className="text-muted-foreground">
                {t("fullNameLabel")}
              </Label>
              <Input
                id="fullName"
                type="text"
                placeholder={t("fullNamePlaceholder")}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="email" className="text-muted-foreground">
                {t("emailLabel")}
              </Label>
              <Input
                id="email"
                type="email"
                placeholder={t("emailPlaceholder")}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="password" className="text-muted-foreground">
                {t("passwordLabel")}
              </Label>
              <Input
                id="password"
                type="password"
                placeholder={t("passwordPlaceholder")}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="confirmPassword" className="text-muted-foreground">
                {t("confirmPasswordLabel")}
              </Label>
              <Input
                id="confirmPassword"
                type="password"
                placeholder={t("confirmPasswordPlaceholder")}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            {!inviteToken && (
              <fieldset className="flex flex-col gap-2">
                <Label className="text-muted-foreground">
                  {t("planLabel")}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t("planDesc")}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {PLANS.map((p) => {
                    const selected = plan === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setPlan(p.id)}
                        className={cn(
                          "flex flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors",
                          selected
                            ? "border-primary bg-primary/10"
                            : "border-border bg-muted hover:border-primary/40",
                        )}
                      >
                        <span
                          className={cn(
                            "text-sm font-medium",
                            selected ? "text-primary" : "text-foreground",
                          )}
                        >
                          {p.name}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {/* FIX F4: formatCop (es-CO pineado) en vez de
                              formatCurrency (locale del runtime): el server
                              rendía "COP 90,000" y el browser "$ 90.000" →
                              hydration mismatch en cada carga. Mismo
                              formateador que la UI pública de /pricing. */}
                          {p.isFree
                            ? t("freePrice")
                            : `${formatCop(p.priceCopMonthly)}${tb("settings.perMonth")}`}
                        </span>
                        {!p.isFree && p.priceCopYearly != null ? (
                          <span className="text-xs text-muted-foreground">
                            {formatCop(p.priceCopYearly)}
                            {tb("settings.perYear")}
                          </span>
                        ) : null}
                        <span className="text-xs text-muted-foreground">
                          {p.isFree || p.trialDays <= 0
                            ? t("freeForever")
                            : tb("settings.trialDaysNote", { days: p.trialDays })}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            )}

            {!inviteToken && (
              <div
                aria-live="polite"
                className="rounded-lg border border-border bg-muted/40 px-3 py-2"
              >
                <p className="text-sm font-medium text-foreground">
                  {summaryTitle}
                </p>
                <p className="text-xs text-muted-foreground">{summaryNote}</p>
                {!selectedIsFree ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {tb("settings.taxNote")}
                  </p>
                ) : null}
              </div>
            )}

            <Button
              type="submit"
              disabled={loading}
              className="mt-2 h-10 w-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {loading ? t("creating") : t("submit")}
            </Button>
          </form>

          <p className="mt-6 text-center text-sm text-muted-foreground">
            {t("haveAccount")}{" "}
            <Link
              href={
                inviteToken
                  ? `/login?invite=${encodeURIComponent(inviteToken)}`
                  : "/login"
              }
              className="text-primary hover:text-primary/80"
            >
              {t("signIn")}
            </Link>
          </p>
        </CardContent>
      </Card>
      {/* Link de marca al sitio de marketing (split: la landing ya no
          vive en este app) — https://chatteo.co vía MARKETING_URL. */}
      <a
        href={MARKETING_URL}
        className="mt-6 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
      >
        Chatteo
      </a>
    </div>
  );
}
