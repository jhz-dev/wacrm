// ============================================================
// POST /api/dian/config/certificate — admin+ .p12 upload/base64.
//
// Accepts multipart (file/certificate + password) or JSON base64.
// Limits size to CERT_MAX_BYTES, validates type/extension loosely per
// design, encrypts in setConfigCertificate and never echoes secrets.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  isPlainObject,
  parseJsonBody,
  requireDianContext,
} from "@/lib/dian/api";
import { setConfigCertificate } from "@/lib/dian/config";
import { CERT_MAX_BYTES } from "@/lib/dian/limits";

const ALLOWED_CERT_MIMES = new Set([
  "application/x-pkcs12",
  "application/x-pkcs12-compressed",
  "application/octet-stream",
  "",
]);
const CERT_FILENAME_RE = /\.(p12|pfx)$/i;

interface UploadedCertificate {
  name: string;
  type: string;
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

function isUploadedCertificate(value: unknown): value is UploadedCertificate {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.type === "string" &&
    typeof candidate.size === "number" &&
    typeof candidate.arrayBuffer === "function"
  );
}

function optionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  return value;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;

    const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
    let p12Base64: string;
    let password: string | null;
    let expiresAt: string | null | undefined;
    let subject: string | null | undefined;

    if (contentType.includes("multipart/form-data")) {
      const declared = Number(request.headers.get("content-length") ?? "");
      if (
        Number.isFinite(declared) &&
        declared > CERT_MAX_BYTES + 1024 * 1024
      ) {
        return dianCodeResponse("certificate_too_large");
      }
      const form = await request.formData().catch(() => null);
      if (!form) return dianCodeResponse("invalid_certificate");
      const file = form.get("file") ?? form.get("certificate");
      if (!isUploadedCertificate(file)) {
        return dianCodeResponse("invalid_certificate");
      }
      if (file.size > CERT_MAX_BYTES) {
        return dianCodeResponse("certificate_too_large");
      }
      const mime = file.type.trim().toLowerCase();
      if (file.name && !CERT_FILENAME_RE.test(file.name)) {
        return dianCodeResponse("invalid_certificate_type");
      }
      if (!ALLOWED_CERT_MIMES.has(mime)) {
        return dianCodeResponse("invalid_certificate_type");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > CERT_MAX_BYTES) {
        return dianCodeResponse("certificate_too_large");
      }
      if (bytes.byteLength === 0) {
        return dianCodeResponse("invalid_certificate");
      }
      p12Base64 = Buffer.from(bytes).toString("base64");
      const rawPassword = form.get("password");
      password = typeof rawPassword === "string" ? rawPassword : null;
      const rawExpires = form.get("expiresAt") ?? form.get("expires_at");
      expiresAt =
        rawExpires === null
          ? null
          : typeof rawExpires === "string"
            ? rawExpires
            : undefined;
      const rawSubject = form.get("subject");
      subject =
        rawSubject === null
          ? null
          : typeof rawSubject === "string"
            ? rawSubject
            : undefined;
    } else {
      const parsed = await parseJsonBody(request);
      if (!parsed.ok) return dianCodeResponse("invalid_body");
      const body = parsed.value;
      if (!isPlainObject(body)) return dianCodeResponse("invalid_body");
      const rawCert =
        body.p12Base64 ?? body.certificateBase64 ?? body.certificate;
      if (typeof rawCert !== "string" || rawCert.trim() === "") {
        return dianCodeResponse("invalid_certificate");
      }
      // Reject oversized base64 before decoding/encrypting.
      if (rawCert.length > Math.ceil(CERT_MAX_BYTES / 3) * 4 + 1024) {
        return dianCodeResponse("certificate_too_large");
      }
      p12Base64 = rawCert;
      password = typeof body.password === "string" ? body.password : null;
      expiresAt = optionalString(body.expiresAt);
      subject = optionalString(body.subject);
    }

    if (!password) return dianCodeResponse("invalid_certificate");

    const config = await setConfigCertificate(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      { p12Base64, password, expiresAt, subject },
    );
    return NextResponse.json({ config });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
