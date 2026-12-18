import type { Metadata } from "next";
import type { FlagSet } from "@chatteo/feature-flags";

import { getCurrentAccount } from "@/lib/auth/account";
import {
  getAccountFeatures,
  getFeatureFlags,
} from "@/lib/feature-flags/server";
import { DashboardShell } from "./dashboard-shell";

// Server layout whose only job is to declare "do not index" metadata
// for the authed app and preload the feature-flag / entitlement
// snapshot. robots.ts already disallows these paths at the
// crawler-level and middleware redirects unauthenticated visitors, so
// metadata is belt-and-suspenders — but SEO-critical if a URL ever leaks
// via a link shared externally.
//
// Preloading the snapshot here means the sidebar and module gates render
// their final state on the very first paint instead of hiding nav links
// or flashing an upgrade fallback while client fetches resolve.
export const metadata: Metadata = {
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
    },
  },
};

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  let initialFlags: FlagSet | undefined;
  let initialFeatures: Record<string, boolean> | undefined;
  try {
    const ctx = await getCurrentAccount();
    [initialFlags, initialFeatures] = await Promise.all([
      getFeatureFlags({ userId: ctx.userId, accountId: ctx.accountId }),
      getAccountFeatures(ctx.accountId),
    ]);
  } catch {
    // No session or unresolved account: let DashboardShell/AuthProvider
    // handle the redirect/loading state and the provider fall back to
    // its client-side fetch (fail-closed until then).
  }
  return (
    <DashboardShell
      initialFlags={initialFlags}
      initialFeatures={initialFeatures}
    >
      {children}
    </DashboardShell>
  );
}
