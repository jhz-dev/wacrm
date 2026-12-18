"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";

import { useFeatureFlags } from "@/components/providers/feature-flags-provider";
import type { ModuleId } from "@/lib/billing/types";

interface RequireModuleProps {
  /** Módulo que debe estar contratado para renderizar `children`. */
  module: ModuleId;
  /** Qué renderizar cuando el módulo no está contratado (una vez
   *  resuelta la suscripción). Default `null` — fail-closed. */
  fallback?: ReactNode;
  /** Placeholder mientras el snapshot de features está cargando.
   *  Distinto de `fallback` para no mostrar un muro de "mejora tu
   *  plan" mientras el fetch está en vuelo. Default `null`. */
  loadingFallback?: ReactNode;
  children: ReactNode;
}

/**
 * Placeholder neutro para gates de módulo mientras carga el snapshot.
 * Evita el flash de "tu plan no incluye…" en páginas como Agenda,
 * Documentos o Facturación DIAN.
 */
export function ModuleGateLoading() {
  const t = useTranslations("DashboardShell");
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="mx-auto w-full max-w-5xl animate-pulse space-y-4"
    >
      <span className="sr-only">{t("loading")}</span>
      <div className="h-8 w-48 rounded-lg bg-muted" />
      <div className="h-4 w-72 rounded bg-muted/70" />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="h-28 rounded-xl border border-border bg-card" />
        <div className="h-28 rounded-xl border border-border bg-card" />
        <div className="h-28 rounded-xl border border-border bg-card sm:col-span-2" />
      </div>
    </div>
  );
}

/**
 * `<RequireModule module="collections">…</RequireModule>` — gate
 * cliente por módulo, espejo de `requireModule` (server,
 * `@/lib/billing/require-module`).
 *
 * Lee el snapshot compartido de `FeatureFlagsProvider` (precargado en
 * el layout del dashboard desde `getAccountFeatures`), así no hace un
 * fetch propio por cada gate:
 *   1. snapshot cargando → `loadingFallback` (nunca children).
 *   2. módulo contratado → `children`.
 *   3. módulo no contratado → `fallback`.
 *
 * El gate real SIEMPRE ocurre en el server — este componente es solo
 * UX: no renderizar CTAs que el backend va a rechazar con 403.
 */
export function RequireModule({
  module,
  fallback = null,
  loadingFallback = null,
  children,
}: RequireModuleProps) {
  const { features, loading } = useFeatureFlags();

  if (loading) return <>{loadingFallback}</>;
  if (features[module] !== true) return <>{fallback}</>;
  return <>{children}</>;
}
