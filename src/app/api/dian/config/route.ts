// ============================================================
// /api/dian/config — masked DIAN configuration (admin+).
//
// GET  returns only the masked view (has* booleans, never secrets).
// PATCH applies a partial patch: omitted fields/secrets are preserved,
// null/empty clears nullable fields/secrets, and sensitive edits
// degrade the validation/ready status in the domain service.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianErrorResponse,
  dianCodeResponse,
  enforceDianRateLimit,
  parseJsonBody,
  requireDianContext,
} from "@/lib/dian/api";
import {
  getDianConfig,
  upsertDianConfig,
  type UpsertDianConfigInput,
} from "@/lib/dian/config";
import type { DianEnvironment, DianProviderName } from "@/lib/dian/types";

const STRING_FIELDS: ReadonlyArray<
  [string, keyof UpsertDianConfigInput, number]
> = [
  ["legalName", "legalName", 300],
  ["tradeName", "tradeName", 300],
  ["organizationType", "organizationType", 20],
  ["taxLevelCode", "taxLevelCode", 10],
  ["nit", "nit", 15],
  ["dv", "dv", 1],
  ["municipalityCode", "municipalityCode", 5],
  ["municipalityName", "municipalityName", 120],
  ["departmentName", "departmentName", 120],
  ["address", "address", 300],
  ["email", "email", 254],
  ["phone", "phone", 40],
  ["prefix", "prefix", 10],
  ["resolutionNumber", "resolutionNumber", 80],
  ["resolutionDate", "resolutionDate", 10],
  ["providerAccountRef", "providerAccountRef", 120],
  ["softwareId", "softwareId", 80],
  ["providerToken", "providerToken", 8192],
  ["providerWebhookSecret", "providerWebhookSecret", 2048],
  ["softwarePin", "softwarePin", 512],
];

function parseConfigPatch(
  body: Record<string, unknown>,
): UpsertDianConfigInput | null {
  const input: UpsertDianConfigInput = {};
  if (Object.prototype.hasOwnProperty.call(body, "provider")) {
    const value = body.provider;
    if (value !== null && typeof value !== "string") return null;
    if (typeof value === "string") {
      input.provider = value as DianProviderName;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, "environment")) {
    const value = body.environment;
    if (value !== null && typeof value !== "string") return null;
    if (typeof value === "string") {
      input.environment = value as DianEnvironment;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, "documentTypeIssuer")) {
    if (typeof body.documentTypeIssuer !== "string") return null;
    input.documentTypeIssuer = body.documentTypeIssuer;
  }
  if (Object.prototype.hasOwnProperty.call(body, "taxResponsibilities")) {
    const value = body.taxResponsibilities;
    if (value !== null && !Array.isArray(value)) return null;
    input.taxResponsibilities = value === null ? null : (value as string[]);
  }
  if (Object.prototype.hasOwnProperty.call(body, "rangeFrom")) {
    const value = body.rangeFrom;
    if (value !== null && typeof value !== "number") return null;
    input.rangeFrom = value as number | null;
  }
  if (Object.prototype.hasOwnProperty.call(body, "rangeTo")) {
    const value = body.rangeTo;
    if (value !== null && typeof value !== "number") return null;
    input.rangeTo = value as number | null;
  }
  for (const [key, target, max] of STRING_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = body[key];
    if (value === null) {
      (input as Record<string, unknown>)[target] = null;
      continue;
    }
    if (typeof value !== "string") return null;
    if (value.length > max) return null;
    (input as Record<string, unknown>)[target] = value;
  }
  return input;
}

export async function GET() {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("read", ctx.userId);
    if (limited) return limited;
    const config = await getDianConfig(supabaseAdmin(), ctx.accountId);
    return NextResponse.json({ config });
  } catch (err) {
    return dianErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return dianCodeResponse("invalid_body");
    const patch = parseConfigPatch(parsed.value);
    if (!patch) return dianCodeResponse("invalid_config");
    const config = await upsertDianConfig(
      supabaseAdmin(),
      ctx.accountId,
      ctx.userId,
      patch,
    );
    return NextResponse.json({ config });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
