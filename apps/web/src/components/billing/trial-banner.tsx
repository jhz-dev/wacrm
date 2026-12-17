import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { AlertTriangle } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import { getCurrentAccount } from "@/lib/auth/account";
import { getCurrentSubscription } from "@/lib/billing/subscription";
import { trialBannerModel } from "@/lib/billing/trial-banner";
import { cn } from "@/lib/utils";

// ============================================================
// TrialBanner — banner de suscripción del dashboard (T5.2).
// Server component: resuelve la suscripción viva y los días de trial
// EN EL SERVIDOR (trial_ends_at → modelo puro trial-banner.ts) y no
// renderiza nada cuando la cuenta está al día (active) o no tiene
// suscripción. trialing → "Te quedan N días de trial <plan>" con CTA
// a /settings/billing; past_due → pago pendiente con la misma CTA.
//
// Falla silencioso (null): sin sesión resolvible o sin billing, el
// dashboard se renderiza igual — un banner jamás tumba la página.
// ============================================================

export async function TrialBanner() {
  let accountId: string;
  try {
    ({ accountId } = await getCurrentAccount());
  } catch {
    return null; // shell/middleware ya manejan la falta de sesión
  }

  const model = trialBannerModel(
    await getCurrentSubscription(accountId),
    new Date(),
  );
  if (!model) return null;

  const t = await getTranslations("Onboarding.trialBanner");

  if (model.kind === "trial") {
    return (
      <div
        role="status"
        className="mb-4 flex flex-col gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <p className="text-sm font-medium text-foreground">
          {t("trialTitle", { days: model.daysLeft, plan: model.planName })}
        </p>
        <Link
          href="/settings/billing"
          className={cn(buttonVariants({ size: "sm" }), "shrink-0")}
        >
          {t("trialCta")}
        </Link>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="mb-4 flex flex-col gap-3 rounded-xl border border-status-critical/40 bg-status-critical/10 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle
          className="mt-0.5 size-4 shrink-0 text-status-critical"
          aria-hidden
        />
        <div className="space-y-0.5">
          <p className="text-sm font-medium text-foreground">
            {t("pastDueTitle")}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("pastDueBody", { plan: model.planName })}
          </p>
        </div>
      </div>
      <Link
        href="/settings/billing"
        className={cn(buttonVariants({ size: "sm" }), "shrink-0")}
      >
        {t("pastDueCta")}
      </Link>
    </div>
  );
}
