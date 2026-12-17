// ============================================================
// POST /api/dian/config/test-connection — admin+ provider ping.
//
// Only allowed for configs in validated/ready; draft/suspended return
// 409 config_not_ready WITHOUT calling the provider adapter. Success
// stores provider_verified_at/provider_account_ref via the domain
// service; every error message is redacted before returning/logging.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianCodeResponse,
  dianErrorResponse,
  enforceDianRateLimit,
  requireDianContext,
} from "@/lib/dian/api";
import { getDianConfig, getDianSecrets, markProviderVerified } from "@/lib/dian/config";
import { sanitizeProviderError } from "@/lib/dian/credentials";
import { resolveDianProvider } from "@/lib/dian/provider";
import type { ProviderContext } from "@/lib/dian/provider/types";

export async function POST() {
  try {
    const ctx = await requireDianContext("admin");
    const limited = enforceDianRateLimit("write", ctx.userId);
    if (limited) return limited;

    const db = supabaseAdmin();
    const config = await getDianConfig(db, ctx.accountId);
    if (
      !config ||
      (config.status !== "validated" && config.status !== "ready") ||
      !config.hasProviderToken
    ) {
      return dianCodeResponse("config_not_ready", { status: 409 });
    }
    const secrets = await getDianSecrets(db, ctx.accountId);
    if (!secrets || !secrets.providerToken) {
      return dianCodeResponse("config_not_ready", { status: 409 });
    }
    const secretValues = [
      secrets.providerToken,
      secrets.providerWebhookSecret,
      secrets.softwarePin,
      secrets.certificateBase64,
      secrets.certificatePassword,
    ];

    const providerContext: ProviderContext = {
      environment: secrets.environment,
      providerAccountRef: secrets.providerAccountRef,
      providerToken: secrets.providerToken,
      webhookSecret: secrets.providerWebhookSecret,
      softwareId: secrets.softwareId,
      softwarePin: secrets.softwarePin,
      companyUuid: process.env.MATIAS_COMPANY_UUID?.trim() || null,
      certificateBase64: secrets.certificateBase64,
      certificatePassword: secrets.certificatePassword,
    };
    let result;
    try {
      const provider = resolveDianProvider(secrets.provider);
      result = await provider.verifyConnection(providerContext);
    } catch (err) {
      const message = sanitizeProviderError(err, secretValues);
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code)
          : "provider_verify_failed";
      console.warn(
        "[dian test-connection]",
        JSON.stringify({ accountId: ctx.accountId, code }),
      );
      return NextResponse.json({ ok: false, error: message });
    }
    if (!result.ok || result.environment !== secrets.environment) {
      const message = sanitizeProviderError(
        result.message ?? "Provider connection could not be verified",
        secretValues,
      );
      return NextResponse.json({ ok: false, error: message });
    }
    const verified: {
      providerAccountRef?: string | null;
      certificateExpiresAt?: string | null;
    } = {};
    if (
      typeof result.providerAccountRef === "string" &&
      result.providerAccountRef.trim().length > 0
    ) {
      verified.providerAccountRef = result.providerAccountRef.trim();
    }
    if (result.certificateExpiresAt !== undefined) {
      verified.certificateExpiresAt = result.certificateExpiresAt;
    }
    const updated = await markProviderVerified(db, ctx.accountId, verified);
    return NextResponse.json({ ok: true, config: updated });
  } catch (err) {
    return dianErrorResponse(err);
  }
}
