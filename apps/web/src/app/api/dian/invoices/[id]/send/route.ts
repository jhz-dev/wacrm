// ============================================================
// POST /api/dian/invoices/[id]/send — enqueue WhatsApp/email delivery.
//
// agent+; accepted document with stored XML/PDF; whatsapp requires a
// conversation of the invoice contact in the same account; email
// requires DIAN_EMAIL_ENABLED + DIAN_EMAIL_FROM and a valid recipient.
// Dedupe key includes the client requestId (double click does not
// enqueue a second job). Returns 202 with the outbox job status.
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
import { enqueueDelivery } from "@/lib/dian/delivery";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("agent");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const body = parsed.value;

    const channelRaw = body.channel;
    if (channelRaw !== "whatsapp" && channelRaw !== "email") {
      return dianCodeResponse("invalid_channel");
    }
    const channel = channelRaw;
    const conversationRaw =
      body.conversationId !== undefined
        ? body.conversationId
        : body.conversation_id;
    if (
      conversationRaw !== undefined &&
      conversationRaw !== null &&
      (typeof conversationRaw !== "string" || conversationRaw.length > 100)
    ) {
      return dianCodeResponse("invalid_body");
    }
    const emailRaw = body.email;
    if (
      emailRaw !== undefined &&
      emailRaw !== null &&
      (typeof emailRaw !== "string" || emailRaw.length > 254)
    ) {
      return dianCodeResponse("invalid_email");
    }
    const requestIdRaw =
      body.requestId !== undefined ? body.requestId : body.request_id;
    if (typeof requestIdRaw !== "string") {
      return dianCodeResponse("invalid_body");
    }

    const result = await enqueueDelivery(
      supabaseAdmin(),
      ctx.accountId,
      id,
      ctx.userId,
      {
        channel,
        conversationId:
          typeof conversationRaw === "string" ? conversationRaw : null,
        email: typeof emailRaw === "string" ? emailRaw : null,
        requestId: requestIdRaw,
      },
    );
    return NextResponse.json(
      {
        job_id: result.job.id,
        status: result.job.status,
        channel,
        replayed: result.replayed,
      },
      { status: 202 },
    );
  } catch (err) {
    return dianErrorResponse(err);
  }
}
