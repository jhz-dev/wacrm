"use client";

import { useEffect, useState } from "react";

import { resolveModuleGrant } from "@/components/auth/require-module";
import type { ModuleId } from "@/lib/billing/types";

/**
 * Client-side module entitlement check for navigation chrome. Same
 * fail-closed contract as `<RequireModule>`: false until the
 * subscription resolves; errors resolve to false.
 */
export function useModuleGrant(module: ModuleId): boolean {
  const [granted, setGranted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/billing/subscription");
        const data = res.ok ? await res.json() : null;
        if (!cancelled) setGranted(resolveModuleGrant(data, module));
      } catch {
        if (!cancelled) setGranted(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [module]);

  return granted;
}
