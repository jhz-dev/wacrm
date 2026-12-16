// ============================================================
// POST /api/dian/config/ready — admin+ mark validated config ready.
//
// Requires status validated + provider_verified_at + certificate not
// expired + completed test set (or explicit markTestSetCompleted) and
// prod environment; domain enforces every rule and returns 409 codes.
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
import { markConfigReady } from "@/lib/dian/config";

export async function POST(request: Request) {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const parsed = await parseJsonBody(request, { allowEmpty: true });
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const body = parsed.value;
    let markTestSetCompleted = false;
    if (Object.prototype.hasOwnProperty.call(body, "markTestSetCompleted")) {
      if (typeof body.markTestSetCompleted !== "boolean") {
        return dianCodeResponse("invalid_body");
      }
      markTestSetCompleted = body.markTestSetCompleted;
    } else if (Object.prototype.hasOwnProperty.call(body, "confirmTestSet")) {
      if (typeof body.confirmTestSet !== "boolean") {
        return dianCodeResponse("invalid_body");
      }
      markTestSetCompleted = body.confirmTestSet;
    }
    const config = await markConfigReady(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      { markTestSetCompleted },
    );
    return NextResponse.json({ config });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
