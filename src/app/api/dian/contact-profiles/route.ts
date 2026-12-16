// ============================================================
// /api/dian/contact-profiles — fiscal profiles list/upsert.
//
// GET  (viewer+): account-scoped list.
// POST (agent+):  upsert body { contactId, ...profile }.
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
import {
  listContactProfiles,
  parseContactProfileBody,
  upsertContactProfile,
} from "@/lib/dian/contact-profiles";

export async function GET() {
  try {
    const ctx = await requireDianContext("viewer");
    const limited = enforceDianRateLimit("read", ctx.userId);
    if (limited) return limited;
    const profiles = await listContactProfiles(supabaseAdmin(), ctx.accountId);
    return NextResponse.json({ profiles });
  } catch (err) {
    return dianErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const rawContactId =
      parsed.value.contactId ?? parsed.value.contact_id;
    if (typeof rawContactId !== "string" || rawContactId.trim() === "") {
      return dianCodeResponse("invalid_body");
    }
    const input = parseContactProfileBody(parsed.value);
    if (!input) return dianCodeResponse("invalid_contact_profile");
    const profile = await upsertContactProfile(
      supabaseAdmin(),
      ctx.accountId,
      rawContactId.trim(),
      input,
      ctx.userId,
    );
    return NextResponse.json({ profile });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
