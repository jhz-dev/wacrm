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

// ------------------------------------------------------------
// Flujos asíncronos del panel — extraídos del componente para que la
// mutación crítica (form VACÍO tras guardar: las claves nunca quedan
// tipeadas en pantalla) sea testeable en node, sin DOM. El componente
// queda como cableado fino: setForm(outcome.nextForm) + toasts.
// ------------------------------------------------------------

export type SaveOutcome =
  | { status: "invalid"; errorText: string }
  | { status: "saved"; nextForm: PaymentsFormState; text: string }
  | { status: "failed"; nextForm: PaymentsFormState; text: string };

/**
 * Valida, POSTea /api/wompi/config y decide el próximo estado del
 * form: éxito → EMPTY (contrato de seguridad de la pantalla), fallo →
 * se conserva lo tipeado para poder corregir. `t` viene del catálogo
 * activo (useTranslations en el componente; createTranslator en tests).
 */
export async function savePaymentsConfig(deps: {
  form: PaymentsFormState;
  t: (key: string) => string;
  fetcher?: typeof fetch;
}): Promise<SaveOutcome> {
  const { form, t, fetcher = fetch } = deps;
  const validationError = validatePaymentsForm(form);
  if (validationError) {
    return { status: "invalid", errorText: t(`form.${validationError}`) };
  }
  try {
    const res = await fetcher("/api/wompi/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildSavePayload(form)),
    });
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (res.ok) {
      return {
        status: "saved",
        nextForm: EMPTY_PAYMENTS_FORM,
        text: t("form.saveSuccess"),
      };
    }
    return {
      status: "failed",
      nextForm: form,
      text:
        (typeof data?.error === "string" && data.error) || t("form.saveFailed"),
    };
  } catch {
    return { status: "failed", nextForm: form, text: t("form.saveFailed") };
  }
}

export type TestOutcome = { kind: "ok" | "error"; text: string };

/**
 * Mapea la respuesta de /api/wompi/config/test al banner de resultado.
 * La ruta ya devuelve el `reason` localizado y sin detalles del
 * gateway; acá solo elegimos qué texto mostrar y con qué tono.
 */
export function resolveTestOutcome(
  res: { httpOk: boolean; data: Record<string, unknown> | null },
  t: (key: string) => string,
): TestOutcome {
  if (!res.httpOk) {
    return {
      kind: "error",
      text:
        (typeof res.data?.error === "string" && res.data.error) ||
        t("test.networkError"),
    };
  }
  if (res.data?.ok === true) {
    return { kind: "ok", text: t("test.success") };
  }
  return {
    kind: "error",
    text:
      (typeof res.data?.reason === "string" && res.data.reason) ||
      t("test.failed"),
  };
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
