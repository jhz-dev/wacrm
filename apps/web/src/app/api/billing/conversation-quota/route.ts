// ============================================================
// GET /api/billing/conversation-quota?conversation_id=<uuid>
//
// Send entitlement status for one conversation in the current UTC
// period (migration 093 + over-limit gate). Consumed by the inbox
// banner to disable the composer and offer an upgrade.
//
// Any member (viewer+) may read it; the conversation is validated
// scoped to the caller's account (foreign/missing → 404 without data).
// The entitlement is evaluated with the service role and always filters
// by the session account_id.
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getConversationSendEntitlement } from "@/lib/billing/conversation-quota";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Api");

export async function GET(request: Request) {
  try {
    const ctx = await requireRole("viewer");

    const limit = checkRateLimit(
      `conversation-quota:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const conversationId =
      new URL(request.url).searchParams.get("conversation_id")?.trim() ?? "";
    if (!conversationId) {
      return NextResponse.json(
        { error: t("billing.conversationIdRequired") },
        { status: 400 },
      );
    }

    const { data: conversation, error: convErr } = await ctx.supabase
      .from("conversations")
      .select("id")
      .eq("id", conversationId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();

    if (convErr) {
      console.error(
        "[GET /api/billing/conversation-quota] conversation lookup failed:",
        convErr.message,
      );
      return NextResponse.json(
        { error: t("common.failedToLoadConversation") },
        { status: 500 },
      );
    }
    if (!conversation) {
      return NextResponse.json(
        { error: t("common.conversationNotFound") },
        { status: 404 },
      );
    }

    const entitlement = await getConversationSendEntitlement(
      supabaseAdmin(),
      ctx.accountId,
      conversationId,
    );

    return NextResponse.json(entitlement);
  } catch (err) {
    return toErrorResponse(err);
  }
}
