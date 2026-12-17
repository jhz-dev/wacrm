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

/** Cota defensiva: las llaves de Wompi rondan los ~100 caracteres;
 *  512 deja margen y evita guardar basura enorme cifrada. */
const MAX_KEY_LENGTH = 512;

const PRIVATE_KEY_RE = /^prv_(test|prod)_/;
const PUBLIC_KEY_RE = /^pub_(test|prod)_/;

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

export async function GET() {
  try {
    const { accountId, userId } = await requireRole("viewer");

    // Ruta de dinero (T6.2): lectura presupuestada por usuario (el POST
    // ya tiene su cota adminAction — no se duplica acá).
    const limit = checkRateLimit(
      `wompi-config-read:${userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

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
    // Prefijo conocido + cota: validamos en claro (400) antes de cifrar.
    // byoaBaseUrl (config/test) depende de este prefijo para elegir
    // sandbox vs producción — una clave sin prefijo rompería el ping.
    if (privateKey.length > MAX_KEY_LENGTH || !PRIVATE_KEY_RE.test(privateKey)) {
      return bad(t("privateKeyInvalid"));
    }
    if (publicKey.length > MAX_KEY_LENGTH || !PUBLIC_KEY_RE.test(publicKey)) {
      return bad(t("publicKeyInvalid"));
    }

    // webhookSecret: ausente (o undefined explícito) → no se toca la
    // columna (byoa-config preserva el guardado); null o string
    // vacío/blanco → limpieza explícita; cualquier OTRO tipo → 400.
    // Coercionar un tipo inválido a "" acá sería destructivo: borraría
    // el secret guardado por un typo del cliente.
    let webhookSecret: string | null | undefined;
    if ("webhookSecret" in body) {
      const raw = body.webhookSecret;
      if (raw === null) {
        webhookSecret = null; // limpieza explícita
      } else if (typeof raw === "string") {
        webhookSecret = raw.trim() || null;
      } else if (raw !== undefined) {
        return bad(t("webhookSecretInvalid"));
      }
      // raw === undefined → preserva el guardado (no se toca la columna)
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
