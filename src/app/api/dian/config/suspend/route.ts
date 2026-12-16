// ============================================================
// POST /api/dian/config/suspend — admin+ suspend config (blocks issue).
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  parseJsonBody,
  requireDianContext,
} from "@/lib/dian/api";
import { suspendConfig } from "@/lib/dian/config";

export async function POST(request: Request) {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const parsed = await parseJsonBody(request, { allowEmpty: true });
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const rawReason = parsed.value.reason;
    if (rawReason !== undefined && rawReason !== null && typeof rawReason !== "string") {
      return dianCodeResponse("invalid_body");
    }
    if (typeof rawReason === "string" && rawReason.length > 300) {
      return dianCodeResponse("invalid_config");
    }
    const config = await suspendConfig(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      typeof rawReason === "string" ? rawReason : null,
    );
    return NextResponse.json({ config });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
