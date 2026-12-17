// ============================================================
// /api/dian/contact-profiles/[contactId] — GET (viewer+), PUT/PATCH
// and DELETE (agent+). Cross-tenant/unknown contacts return 404.
// ============================================================

import { NextResponse } from "next/server";

import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  parseJsonBody,
  requireDianContext,
} from "@/lib/dian/api";
import {
  deleteContactProfile,
  getContactProfile,
  parseContactProfileBody,
  upsertContactProfile,
} from "@/lib/dian/contact-profiles";

type Params = { params: Promise<{ contactId: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("viewer");
    const limited = enforceDianRateLimit("read", ctx.userId);
    if (limited) return limited;
    const { contactId } = await params;
    if (!isUuid(contactId)) return dianCodeResponse("not_found");
    const profile = await getContactProfile(
      supabaseAdmin(),
      ctx.accountId,
      contactId,
    );
    if (!profile) return dianCodeResponse("not_found");
    return NextResponse.json({ profile });
  } catch (err) {
    return dianErrorResponse(err);
  }
}

async function save(request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { contactId } = await params;
    if (!isUuid(contactId)) return dianCodeResponse("not_found");
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const input = parseContactProfileBody(parsed.value);
    if (!input) return dianCodeResponse("invalid_contact_profile");
    const profile = await upsertContactProfile(
      supabaseAdmin(),
      ctx.accountId,
      contactId,
      input,
      ctx.userId,
    );
    return NextResponse.json({ profile });
  } catch (err) {
    return dianErrorResponse(err);
  }
}

export async function PUT(request: Request, context: Params) {
  return save(request, context);
}

export async function PATCH(request: Request, context: Params) {
  return save(request, context);
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { contactId } = await params;
    if (!isUuid(contactId)) return dianCodeResponse("not_found");
    const deleted = await deleteContactProfile(
      supabaseAdmin(),
      ctx.accountId,
      contactId,
    );
    if (!deleted) return dianCodeResponse("not_found");
    return NextResponse.json({ ok: true });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
