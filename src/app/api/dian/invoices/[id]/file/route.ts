// ============================================================
// GET /api/dian/invoices/[id]/file?kind=xml|pdf — private proxy.
//
// viewer+; resolves bucket path from the account-scoped invoice row,
// validates the path belongs to the session account, downloads with
// service role and returns attachment/no-store/nosniff headers.
// ============================================================

import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  requireDianContext,
} from "@/lib/dian/api";
import { getInvoice } from "@/lib/dian/invoices";
import {
  DIAN_BUCKET,
  assertAccountPath,
  downloadObject,
  maxBytesForKind,
  type DianDocumentKind,
  type DianStorageClient,
} from "@/lib/dian/storage";
import { DianError } from "@/lib/dian/types";

type Params = { params: Promise<{ id: string }> };

function safeFilename(invoiceId: string, kind: DianDocumentKind): string {
  return `documento-${invoiceId.replace(/[^A-Za-z0-9_-]/g, "")}.${kind}`;
}

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireDianContext("viewer");
    const limited = enforceDianRateLimit("read", ctx.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return dianCodeResponse("not_found");
    const kindRaw = new URL(request.url).searchParams.get("kind");
    if (kindRaw !== "xml" && kindRaw !== "pdf") {
      return dianCodeResponse("invalid_kind");
    }
    const kind = kindRaw as DianDocumentKind;
    const db = supabaseAdmin();
    const invoice = await getInvoice(db, ctx.accountId, id);
    if (!invoice) return dianCodeResponse("not_found");
    const path = kind === "xml" ? invoice.xml_path : invoice.pdf_path;
    if (!path) return dianCodeResponse("not_found");
    let safePath: string;
    try {
      safePath = assertAccountPath(path, ctx.accountId);
    } catch {
      return dianCodeResponse("not_found");
    }
    let bytes: Uint8Array;
    try {
      bytes = await downloadObject(
        db as unknown as DianStorageClient,
        DIAN_BUCKET,
        safePath,
        maxBytesForKind(kind),
      );
    } catch (err) {
      if (err instanceof DianError && err.code === "too_large") {
        return dianCodeResponse("too_large");
      }
      return dianCodeResponse("not_found");
    }
    const contentType =
      kind === "xml" ? "application/xml" : "application/pdf";
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": `attachment; filename="${safeFilename(id, kind)}"`,
        "Cache-Control": "no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
