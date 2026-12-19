"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Radio, Sparkles } from "lucide-react";

import {
  ModuleGateLoading,
  RequireModule,
} from "@/components/auth/require-module";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Upgrade fallback shown when the account does not have `broadcasts`. */
export function BroadcastsUpgradeFallback() {
  const t = useTranslations("Broadcasts.gate");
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
        <Radio className="h-4 w-4" />
        {t("upgradeCta")}
      </Link>
    </section>
  );
}

export function BroadcastsModuleGate({ children }: { children: ReactNode }) {
  return (
    <RequireModule
      module="broadcasts"
      fallback={<BroadcastsUpgradeFallback />}
      loadingFallback={<ModuleGateLoading />}
    >
      {children}
    </RequireModule>
  );
}
