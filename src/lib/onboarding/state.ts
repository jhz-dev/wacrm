// ============================================================
// Modelo de estado del wizard de onboarding self-serve (T5.2).
//
// El estado persiste en `accounts.onboarding_state` (JSONB, 071) —
// un documento chico por cuenta, sin tabla nueva. La DB no impone
// schema: estas funciones puras son la única autoridad de forma.
//
// Reglas de dominio:
//  - Los pasos WhatsApp y Wompi BYOA NO se marcan a mano: su `done`
//    sale de la detección en vivo (whatsapp_config.status='connected'
//    — mismo criterio que dashboard_overview, 059 — y credenciales
//    BYOA 'connected'). Un flag persistido mentiría si el usuario
//    desconecta después; la detección se autocorrige.
//  - El paso vertical sí persiste (`vertical` + `completedAt`): la
//    elección dispara seed de KB + clonado de plantilla y no debe
//    repetirse.
//  - El wizard es skippable: `skipped: true` lo cierra sin exigir
//    pasos (recomendado, nunca obligatorio).
//  - `normalizeOnboardingState` acepta `unknown` (lo que venga del
//    JSONB) y devuelve SIEMPRE un estado válido: campos basura se
//    descartan, jamás lanza.
// ============================================================

import { isVertical, type Vertical } from "@/lib/ai/vertical-knowledge";

/** Estado persistido en `accounts.onboarding_state`. */
export interface OnboardingState {
  /** Vertical elegida en el paso 3; ausente si no se confirmó. */
  vertical?: Vertical;
  /** Nombre del negocio con el que se sembró la KB (trim, opcional). */
  businessName?: string;
  /** El usuario omitió el wizard (skippable por diseño). */
  skipped?: boolean;
  /** ISO del cierre (vertical confirmada o skip). */
  completedAt?: string;
}

/** Estado detectado EN VIVO de los pasos 1 y 2 (no persistido). */
export interface OnboardingDetected {
  /** whatsapp_config con status='connected' para la cuenta. */
  whatsapp: boolean;
  /** Credenciales Wompi BYOA conectadas (getWompiConfig). */
  payments: boolean;
}

export const ONBOARDING_STEPS = ["whatsapp", "payments", "vertical"] as const;
export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingStepStatus {
  id: OnboardingStepId;
  done: boolean;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** JSONB de la DB (o de un body HTTP) → estado válido. Nunca lanza. */
export function normalizeOnboardingState(raw: unknown): OnboardingState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const state: OnboardingState = {};
  if (isVertical(obj.vertical)) state.vertical = obj.vertical;
  const businessName = optionalString(obj.businessName);
  if (businessName !== undefined) state.businessName = businessName;
  if (obj.skipped === true) state.skipped = true;
  const completedAt = optionalString(obj.completedAt);
  if (completedAt !== undefined) state.completedAt = completedAt;
  return state;
}

/** Done por paso: 1 y 2 por detección en vivo, 3 por estado persistido. */
export function stepStatus(
  state: OnboardingState,
  detected: OnboardingDetected,
): OnboardingStepStatus[] {
  return [
    { id: "whatsapp", done: detected.whatsapp },
    { id: "payments", done: detected.payments },
    { id: "vertical", done: state.vertical !== undefined },
  ];
}

/** Wizard cerrado: los 3 pasos done, o el usuario lo skipeó.
 *  OJO: `completedAt` NO se consulta — un completedAt huérfano (sin
 *  vertical y sin skipped, p.ej. JSONB escrito a mano) deja el estado
 *  PENDIENTE: la autoridad de cierre son los hechos (vertical/skipped/
 *  detección), no el sello (K2c FIX 1b). */
export function isOnboardingFinished(
  state: OnboardingState,
  detected: OnboardingDetected,
): boolean {
  if (state.skipped === true) return true;
  return stepStatus(state, detected).every((s) => s.done);
}

/** Transición pura: paso 3 confirmado (seed + clone ya ejecutados). */
export function withVerticalCompleted(
  state: OnboardingState,
  vertical: Vertical,
  businessName: string,
  nowIso: string,
): OnboardingState {
  const trimmed = businessName.trim();
  return {
    ...state,
    vertical,
    ...(trimmed.length > 0 ? { businessName: trimmed } : {}),
    completedAt: nowIso,
  };
}

/** Transición pura: wizard omitido.
 *
 *  K2c FIX 1a — skip DESPUÉS de cerrado es NO-OP: si la cuenta ya
 *  confirmó una vertical o ya skipeó, el estado vuelve intacto (ni
 *  `skipped` se agrega encima de una confirmación, ni `completedAt`
 *  se pisa). El cierre del wizard es un hecho histórico, no un flag
 *  reescribible. */
export function withSkipped(
  state: OnboardingState,
  nowIso: string,
): OnboardingState {
  if (state.vertical !== undefined || state.skipped === true) return state;
  return { ...state, skipped: true, completedAt: nowIso };
}
