"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { CalendarDays, ShieldAlert, Sparkles } from "lucide-react";

import {
  ModuleGateLoading,
  RequireModule,
} from "@/components/auth/require-module";
import { RequireRole } from "@/components/auth/require-role";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Upgrade fallback shown when the account does not have `scheduling`. */
export function SchedulingUpgradeFallback() {
  const t = useTranslations("Scheduling.gate");
  return (
    <section className="mx-auto flex max-w-lg flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Sparkles className="h-5 w-5" />
      </div>
      <h1 className="mt-4 text-xl font-semibold text-foreground">
        {t("upgradeTitle")}
      </h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("upgradeDescription")}
      </p>
      <Link
        href="/settings/billing"
        className={cn(buttonVariants({ variant: "default" }), "mt-5")}
      >
        {t("upgradeCta")}
      </Link>
    </section>
  );
}

export function SchedulingAdminFallback() {
  const t = useTranslations("Scheduling.gate");
  return (
    <section className="mx-auto flex max-w-lg flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <ShieldAlert className="h-5 w-5" />
      </div>
      <h1 className="mt-4 text-xl font-semibold text-foreground">
        {t("adminOnlyTitle")}
      </h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("adminOnlyDescription")}
      </p>
      <Link
        href="/agenda"
        className={cn(buttonVariants({ variant: "outline" }), "mt-5")}
      >
        <CalendarDays className="h-4 w-4" />
        {t("title")}
      </Link>
    </section>
  );
}

export function SchedulingModuleGate({ children }: { children: ReactNode }) {
  return (
    <RequireModule
      module="scheduling"
      fallback={<SchedulingUpgradeFallback />}
      loadingFallback={<ModuleGateLoading />}
    >
      {children}
    </RequireModule>
  );
}

export function SchedulingSettingsGate({ children }: { children: ReactNode }) {
  return (
    <SchedulingModuleGate>
      <RequireRole min="admin" fallback={<SchedulingAdminFallback />}>
        {children}
      </RequireRole>
    </SchedulingModuleGate>
  );
}
