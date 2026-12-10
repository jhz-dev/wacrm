/**
 * payments-form-logic — lógica pura del formulario BYOA de
 * /settings/payments (T3B.2).
 *
 * Sin React ni I/O para poder testearla en node: validación,
 * construcción del payload (la regla clave: webhookSecret en blanco =
 * AUSENTE = preserva el guardado, espejo de la ruta) y derivación del
 * estado de conexión desde la vista segura.
 */
/**
 * Vista segura de la conexión — espejo estructural de WompiConfigView
 * (byoa-config). El código de cliente NO puede importar ese módulo
 * server-only ni siquiera como tipo: byoa-boundary.test.ts escanea
 * src/app y src/components y los type-imports también caen en el scan.
 * La paridad con el tipo canónico la verifica payments-form-logic.test.ts
 * (importa WompiConfigView real y lo pasa por connectionState).
 */
export interface WompiConfigViewDto {
  status: "disconnected" | "connected";
  publicKeyMasked: string;
  hasPrivateKey: boolean;
  hasWebhookSecret: boolean;
}

export interface PaymentsFormState {  privateKey: string;
  publicKey: string;
  webhookSecret: string;
}

export const EMPTY_PAYMENTS_FORM: PaymentsFormState = {
  privateKey: "",
  publicKey: "",
  webhookSecret: "",
};

export type PaymentsFormError = "missingPrivateKey" | "missingPublicKey";

/** Primer error de validación del formulario, o null si es válido. */
export function validatePaymentsForm(
  state: PaymentsFormState,
): PaymentsFormError | null {
  if (!state.privateKey.trim()) return "missingPrivateKey";
  if (!state.publicKey.trim()) return "missingPublicKey";
  return null;
}

/**
 * Payload del POST /api/wompi/config. `webhookSecret` en blanco se
 * OMITE (undefined → la ruta no toca la columna y el secret guardado
 * sobrevive); con texto se manda trimmed. Nunca se manda "" — eso lo
 * interpretaría la ruta como limpieza explícita.
 */
export function buildSavePayload(
  state: PaymentsFormState,
): { privateKey: string; publicKey: string; webhookSecret?: string } {
  const payload: {
    privateKey: string;
    publicKey: string;
    webhookSecret?: string;
  } = {
    privateKey: state.privateKey.trim(),
    publicKey: state.publicKey.trim(),
  };
  const webhookSecret = state.webhookSecret.trim();
  if (webhookSecret) payload.webhookSecret = webhookSecret;
  return payload;
}

/**
 * ¿Debe el effect de carga resetear el formulario? Solo cuando la
 * cuenta CAMBIÓ (o se carga por primera vez): un cambio de cuenta en
 * caliente — ownership transfer, multi-cuenta — no debe dejar claves
 * tipeadas para la cuenta anterior en pantalla, ni mostrar su estado.
 * Misma cuenta (o cuenta aún sin resolver) → false: el refetch lo
 * dispara el retry explícito, no este guard.
 */
export function shouldResetForm(
  prevAccountId: string | null,
  nextAccountId: string | null | undefined,
): boolean {
  if (!nextAccountId) return false;
  return prevAccountId !== nextAccountId;
}

/**
 * Estado de conexión para la UI. Fail-closed: sin vista (cargando /
 * error de carga) o sin llave privada guardada → 'disconnected',
 * aunque la fila diga 'connected'.
 */
export function connectionState(
  view: WompiConfigViewDto | null,
): "connected" | "disconnected" {
  if (!view || !view.hasPrivateKey) return "disconnected";
  return view.status === "connected" ? "connected" : "disconnected";
}
