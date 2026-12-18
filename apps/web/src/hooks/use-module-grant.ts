"use client";

import { useFeature } from "@/components/providers/feature-flags-provider";
import type { ModuleId } from "@/lib/billing/types";

/**
 * Client-side module entitlement check for navigation chrome.
 *
 * Reads the shared feature-flags snapshot (preloaded server-side in the
 * dashboard layout) instead of firing its own `/api/billing/subscription`
 * request per menu item — that per-hook fetch was what made sidebar
 * links appear late and jump into place.
 */
export function useModuleGrant(module: ModuleId): boolean {
  return useFeature(module);
}
