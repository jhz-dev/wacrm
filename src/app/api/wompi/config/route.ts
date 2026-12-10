// ============================================================
// /api/wompi/config — credenciales BYOA de la cuenta (T3B.2).
//
//   GET  (viewer+) → vista segura de getWompiConfig: status, llave
//          pública enmascarada y booleanos de presencia. El accountId
//          sale SIEMPRE de la sesión, nunca de input.
//   POST (admin+)  → setWompiConfig: valida en claro (400 antes que
//          una fila inservible), cifra y upsertea. `webhookSecret`
//          ausente = patch parcial (preserva el guardado); null o
//          vacío = limpieza explícita.
//
// Ninguna respuesta serializa plaintext ni ciphertext: la ruta
// devuelve exactamente la WompiConfigView de 4 campos (invariante de
// byoa-config, espejo de api/ai/config).
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import {
  getWompiConfig,
  setWompiConfig,
  type WompiByoaStatus,
} from "@/lib/wompi/byoa-config";

const t = getT("Payments.api");

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

export async function GET() {
  try {
    const { accountId } = await requireRole("viewer");
    const config = await getWompiConfig(accountId);
    return NextResponse.json({ config });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole("admin");

    const limit = checkRateLimit(
      `wompi-config:${userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object") return bad(t("invalidBody"));

    const privateKey =
      typeof body.privateKey === "string" ? body.privateKey.trim() : "";
    const publicKey =
      typeof body.publicKey === "string" ? body.publicKey.trim() : "";
    if (!privateKey) return bad(t("privateKeyRequired"));
    if (!publicKey) return bad(t("publicKeyRequired"));

    // webhookSecret: ausente → undefined (byoa-config preserva la
    // columna); null o string vacío/blanco → limpieza explícita.
    let webhookSecret: string | null | undefined;
    if ("webhookSecret" in body) {
      const raw =
        typeof body.webhookSecret === "string"
          ? body.webhookSecret.trim()
          : "";
      webhookSecret = raw || null;
    }

    let status: WompiByoaStatus | undefined;
    if ("status" in body) {
      if (body.status !== "connected" && body.status !== "disconnected") {
        return bad(t("statusInvalid"));
      }
      status = body.status;
    }

    const config = await setWompiConfig(accountId, {
      privateKey,
      publicKey,
      webhookSecret,
      status,
    });
    return NextResponse.json({ config });
  } catch (err) {
    return toErrorResponse(err);
  }
}
