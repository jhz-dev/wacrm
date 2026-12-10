"use client";

import { useEffect, useState, type ReactNode } from "react";

import type { ModuleId } from "@/lib/billing/types";

interface RequireModuleProps {
  /** Módulo que debe estar contratado para renderizar `children`. */
  module: ModuleId;
  /** Qué renderizar mientras se resuelve la suscripción o cuando el
   *  módulo no está contratado. Default `null` — mismo contrato que
   *  `RequireRole`: el contenido gated no se revela nunca antes de
   *  tener la respuesta (fail-closed). */
  fallback?: ReactNode;
  children: ReactNode;
}

/**
 * `<RequireModule module="collections">…</RequireModule>` — gate
 * cliente por módulo, espejo de `requireModule` (server,
 * `@/lib/billing/require-module`).
 *
 * Tres estados, como `RequireRole`:
 *   1. suscripción sin resolver → `fallback` (fail-closed: ni la
 *      fetch en vuelo ni una fetch fallida revelan el contenido).
 *   2. módulo contratado        → `children`.
 *   3. módulo no contratado     → `fallback`.
 *
 * La fuente es `GET /api/billing/subscription` (misma cuenta que la
 * sesión; RLS + service role respaldan del lado server). El gate
 * real SIEMPRE ocurre en el server — este componente es solo UX:
 * no renderizar CTAs que el backend va a rechazar con 403.
 */
export function RequireModule({
  module,
  fallback = null,
  children,
}: RequireModuleProps) {
  const [granted, setGranted] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/billing/subscription");
        const data = res.ok ? await res.json() : null;
        const modules: unknown[] = data?.subscription?.plan?.modules ?? [];
        if (!cancelled) setGranted(modules.includes(module));
      } catch {
        if (!cancelled) setGranted(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [module]);

  if (granted !== true) return <>{fallback}</>;
  return <>{children}</>;
}
