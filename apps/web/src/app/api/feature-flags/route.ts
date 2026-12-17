// ============================================================
// GET /api/feature-flags — authenticated client snapshot.
//
// Returns only the evaluated flags for the caller's user/account and
// the account's effective plan entitlements. Rule ids, subjects and
// raw DB rows are never exposed. Cache-Control: no-store.
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import {
  getAccountFeatures,
  getFeatureFlags,
} from "@/lib/feature-flags/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const context = { userId: ctx.userId, accountId: ctx.accountId };
    const [flags, features] = await Promise.all([
      getFeatureFlags(context),
      getAccountFeatures(ctx.accountId),
    ]);
    return NextResponse.json(
      { flags, features },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
