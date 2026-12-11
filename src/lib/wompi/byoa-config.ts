// ============================================================
// byoa-config — credenciales Wompi del cliente (BYOA, M4).
//
// El cliente conecta SU propia cuenta Wompi; chatteo orquesta el
// cobro y nunca retiene fondos. Regla dura (plan Fase 1 + 065):
// la llave privada y el webhook secret se cifran en reposo
// (AES-256-GCM, ENCRYPTION_KEY — el mismo encrypt()/decrypt() de
// whatsapp_config.access_token y ai_configs.api_key) y NUNCA se
// devuelven al cliente.
//
// La RLS no puede ocultar columnas por política (opera sobre
// filas), así que el invariante vive en esta capa:
//
//   getWompiConfig()  → vista pública para rutas/UI: status,
//                       llave pública enmascarada y booleanos de
//                       presencia. Selecciona los *_enc SOLO para
//                       derivar los booleanos y los descarta antes
//                       de retornar (molde: api/ai/config/route.ts).
//   setWompiConfig()  → guardado admin: valida, cifra y upsertea
//                       (UNIQUE account_id → idempotente).
//   getWompiSecrets() → SOLO server-side (route handlers internos,
//                       motor de cobro bajo service role): devuelve
//                       las claves descifradas para firmar llamadas
//                       a Wompi. Ninguna respuesta de API debe
//                       serializar este objeto.
//
// Todo pasa por el cliente service-role: los *_enc jamás deben
// viajar por una conexión client-scoped.
// ============================================================

import { decrypt, encrypt } from "@/lib/whatsapp/encryption";

import { supabaseAdmin } from "./admin-client";

/** Estado de la conexión BYOA — la máquina de estados vive acá, no
 *  en un CHECK de la migración (molde: billing_invoices.status). */
export type WompiByoaStatus = "disconnected" | "connected";

/** Vista segura para el cliente. NUNCA incluye material secreto. */
export interface WompiConfigView {
  status: WompiByoaStatus;
  publicKeyMasked: string;
  hasPrivateKey: boolean;
  hasWebhookSecret: boolean;
}

export interface SetWompiConfigInput {
  privateKey: string;
  publicKey: string;
  /** Opcional: el webhook secret solo existe cuando la cuenta
   *  habilita eventos; vacío/ausente → NULL. */
  webhookSecret?: string | null;
  /** Default 'connected' — guardar las claves ES la conexión. */
  status?: WompiByoaStatus;
}

/** Secretos descifrados — exclusivo server-side. */
export interface WompiSecrets {
  status: WompiByoaStatus;
  publicKey: string;
  privateKey: string;
  webhookSecret: string | null;
}

interface WompiConfigRow {
  status: WompiByoaStatus;
  public_key: string;
  private_key_enc: string | null;
  webhook_secret_enc: string | null;
}

const CONFIG_COLUMNS =
  "status, public_key, private_key_enc, webhook_secret_enc";

const DISCONNECTED_VIEW: WompiConfigView = {
  status: "disconnected",
  publicKeyMasked: "",
  hasPrivateKey: false,
  hasWebhookSecret: false,
};

/**
 * Enmascara la llave pública para la UI: conserva el prefijo de
 * entorno (pub_test_/pub_prod_, útil para saber dónde apunta la
 * cuenta) y los últimos 4 caracteres; el resto son bullets. Claves
 * cortas/vacías no filtran nada.
 */
export function maskPublicKey(publicKey: string): string {
  const key = publicKey.trim();
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  const prefixMatch = key.match(/^pub_(test|prod)_/);
  const prefix = prefixMatch ? prefixMatch[0] : "";
  return `${prefix}••••••••${key.slice(-4)}`;
}

async function loadRow(accountId: string): Promise<WompiConfigRow | null> {
  const { data, error } = await supabaseAdmin()
    .from("wompi_configs")
    .select(CONFIG_COLUMNS)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) throw error;
  return (data as WompiConfigRow | null) ?? null;
}

/**
 * Vista pública de la conexión Wompi de la cuenta. Sin fila →
 * 'disconnected' vacío (la UI muestra el formulario de alta).
 * Los ciphertexts se seleccionan solo para derivar presencia y se
 * descartan: la vista tiene exactamente 4 campos, ningún secreto.
 */
export async function getWompiConfig(accountId: string): Promise<WompiConfigView> {
  const row = await loadRow(accountId);
  if (!row) return { ...DISCONNECTED_VIEW };
  return {
    status: row.status,
    publicKeyMasked: maskPublicKey(row.public_key ?? ""),
    hasPrivateKey: !!row.private_key_enc,
    hasWebhookSecret: !!row.webhook_secret_enc,
  };
}

/**
 * Guarda (upsert idempotente por account_id) las credenciales BYOA.
 * `privateKey` y `publicKey` son obligatorias — sin llave privada no
 * hay cuenta conectada y preferimos fallar acá, en claro, antes que
 * escribir una fila inservible.
 *
 * `webhookSecret` ausente = patch parcial: la columna NO se incluye
 * en el upsert y el valor guardado sobrevive (un re-guardado de
 * claves no debe borrar el secret). String vacío o `null` = limpieza
 * explícita → NULL.
 *
 * Devuelve la vista segura (nunca el plaintext ni el ciphertext).
 */
export async function setWompiConfig(
  accountId: string,
  input: SetWompiConfigInput,
): Promise<WompiConfigView> {
  const privateKey = input.privateKey?.trim() ?? "";
  const publicKey = input.publicKey?.trim() ?? "";
  if (!privateKey) {
    throw new Error("La llave privada de Wompi es obligatoria (prv_test_/prv_prod_)");
  }
  if (!publicKey) {
    throw new Error("La llave pública de Wompi es obligatoria (pub_test_/pub_prod_)");
  }
  const status: WompiByoaStatus = input.status ?? "connected";

  const upsertRow: Record<string, unknown> = {
    account_id: accountId,
    private_key_enc: encrypt(privateKey),
    public_key: publicKey,
    status,
  };

  let hasWebhookSecret: boolean;
  if (input.webhookSecret === undefined) {
    // Patch parcial: no tocamos la columna; el flag refleja lo que ya
    // existe en la fila (si existe).
    const existing = await loadRow(accountId);
    hasWebhookSecret = !!existing?.webhook_secret_enc;
  } else {
    const webhookSecret = input.webhookSecret?.trim() || null;
    upsertRow.webhook_secret_enc = webhookSecret ? encrypt(webhookSecret) : null;
    hasWebhookSecret = !!webhookSecret;
  }

  const { error } = await supabaseAdmin().from("wompi_configs").upsert(
    upsertRow,
    { onConflict: "account_id" },
  );
  if (error) throw error;

  return {
    status,
    publicKeyMasked: maskPublicKey(publicKey),
    hasPrivateKey: true,
    hasWebhookSecret,
  };
}

/**
 * SOLO server-side: secretos descifrados para firmar llamadas a la
 * API de Wompi (WompiClient) y verificar webhooks. Sin fila o sin
 * llave privada → null ("cuenta no conectada"). Un fallo de decrypt
 * (ENCRYPTION_KEY rotada) SE PROPAGA: cobrar con una clave corrupta
 * es peor que un 500 explícito — espejo de loadAiConfig (ai/config).
 */
export async function getWompiSecrets(
  accountId: string,
): Promise<WompiSecrets | null> {
  const row = await loadRow(accountId);
  if (!row?.private_key_enc) return null;
  return {
    status: row.status,
    publicKey: row.public_key,
    privateKey: decrypt(row.private_key_enc),
    webhookSecret: row.webhook_secret_enc
      ? decrypt(row.webhook_secret_enc)
      : null,
  };
}
