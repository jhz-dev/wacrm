// ============================================================
// POST /api/wompi/config/test — "Probar conexión" de la UI BYOA.
//
// Ping mínimo con las claves YA GUARDADAS (getWompiSecrets, solo
// server-side): GET /payment_links?limit=1 autenticado con la llave
// privada del cliente. No crea nada en su cuenta Wompi y responde:
//
//   { ok: true }              → credenciales aceptadas
//   { ok: false, reason }     → motivo en español del catálogo
//
// Regla dura: el `reason` NUNCA incluye el payload del gateway ni
// material de las claves — los detalles crudos solo van al log del
// server. Un 401/403 de Wompi se traduce a "claves rechazadas";
// cualquier otro fallo (5xx, red) a un genérico "no pudimos
// verificar". Los errores de auth de la ruta (401/403 nuestros) sí
// usan el HTTP status vía toErrorResponse.
// ============================================================

import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import { getWompiSecrets } from "@/lib/wompi/byoa-config";
import {
  WompiApiError,
  WompiClient,
  WOMPI_PRODUCTION_BASE_URL,
  WOMPI_SANDBOX_BASE_URL,
} from "@/lib/wompi/client";

const t = getT("Payments.api");

type EnvLike = Record<string, string | undefined>;

/**
 * Base URL para credenciales BYOA: el entorno vive en el prefijo de la
 * llave pública de CADA cuenta (pub_prod_ vs pub_test_), no en nuestro
 * env — a diferencia del checkout propio (wompiConfigFromEnv).
 * WOMPI_BASE_URL sigue mandando para túneles/proxies.
 */
export function byoaBaseUrl(
  publicKey: string,
  env: EnvLike = process.env,
): string {
  const override = env.WOMPI_BASE_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  return publicKey.startsWith("pub_prod_")
    ? WOMPI_PRODUCTION_BASE_URL
    : WOMPI_SANDBOX_BASE_URL;
}

export async function POST() {
  try {
    const { accountId, userId } = await requireRole("admin");

    const limit = checkRateLimit(
      `wompi-config-test:${userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const secrets = await getWompiSecrets(accountId);
    if (!secrets) {
      return NextResponse.json({
        ok: false,
        reason: t("testNotConnected"),
      });
    }

    const client = new WompiClient({
      baseUrl: byoaBaseUrl(secrets.publicKey),
      privateKey: secrets.privateKey,
      publicKey: secrets.publicKey,
      // El ping no firma transacciones; la llave de integridad no
      // viaja en el listado de payment links.
      integrityKey: "",
    });

    try {
      await client.listPaymentLinks(1);
      return NextResponse.json({ ok: true });
    } catch (err) {
      // Detalles crudos SOLO al log del server — jamás a la respuesta.
      console.error("[wompi config test] ping falló:", err);
      if (
        err instanceof WompiApiError &&
        (err.status === 401 || err.status === 403)
      ) {
        return NextResponse.json({
          ok: false,
          reason: t("testInvalidCredentials"),
        });
      }
      return NextResponse.json({ ok: false, reason: t("testFailed") });
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
