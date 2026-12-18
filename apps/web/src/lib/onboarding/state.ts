// ============================================================
// Modelo de estado del wizard de onboarding self-serve (T5.2).
//
// El estado persiste en `accounts.onboarding_state` (JSONB, 083) —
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
//    repetirse. El flujo nuevo agrega `businessPending: true` para
//    retomar "Tu negocio" tras un reload; cuentas legacy (vertical +
//    completedAt sin marker) conservan el cierre histórico.
//  - El paso business (S4) persiste `businessDescription`,
//    `businessProfile`, `websiteUrl`, `knowledgeDocIds` y
//    `kbCapturedAt`; su `done` sale de `kbCapturedAt`. Las claves son
//    opcionales y tolerantes (cuentas viejas sin ellas siguen
//    normalizando sin lanzar).
//  - El wizard es skippable: `skipped: true` lo cierra sin exigir
//    pasos (recomendado, nunca obligatorio).
//  - `normalizeOnboardingState` acepta `unknown` (lo que venga del
//    JSONB) y devuelve SIEMPRE un estado válido: campos basura se
//    descartan, jamás lanza.
// ============================================================

import { isVertical, type Vertical } from "@/lib/ai/verticals";
import {
  normalizeTemplateSuggestionsState,
  type TemplateSuggestionsState,
} from "@/lib/whatsapp/template-catalog";
import {
  BUSINESS_ANSWER_MAX,
  BUSINESS_DESCRIPTION_MAX,
  BUSINESS_FAQ_MAX_ITEMS,
  BUSINESS_PROFILE_STRING_KEYS,
  normalizeBusinessProfileValue,
  normalizeBusinessWebsiteUrl,
  type BusinessProfile,
} from "./business";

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
  /** ISO when the optional templates step was completed or skipped. */
  templatesCompletedAt?: string;
  /** Vertical confirmada por el flujo nuevo con el paso business
   *  todavía pendiente: distingue cuentas nuevas (que deben retomar en
   *  "Tu negocio" tras un reload) de cuentas legacy (vertical +
   *  completedAt sin marker, que siguen cerrando en pantalla final). */
  businessPending?: boolean;
  /** Business capture finished and the templates step is still pending
   *  for new-flow accounts. Legacy accounts (kbCapturedAt without this
   *  marker) stay closed. */
  templatesPending?: boolean;
  /** Personalized templates generated from onboarding business info. */
  templateSuggestions?: TemplateSuggestionsState;
  /** Descripción libre del negocio capturada en el paso business. */
  businessDescription?: string;
  /** Respuestas del Q&A guiado del paso business. */
  businessProfile?: BusinessProfile;
  /** Sitio web crawleado en el paso business (opcional). */
  websiteUrl?: string;
  /** Ids de documentos de KB creados/asociados al paso business. */
  knowledgeDocIds?: string[];
  /** ISO de la última captura del paso business (= paso done). */
  kbCapturedAt?: string;
}

/** Estado detectado EN VIVO de los pasos 1 y 2 (no persistido). */
export interface OnboardingDetected {
  /** whatsapp_config con status='connected' para la cuenta. */
  whatsapp: boolean;
  /** Credenciales Wompi BYOA conectadas (getWompiConfig). */
  payments: boolean;
}

export const ONBOARDING_STEPS = [
  "whatsapp",
  "payments",
  "vertical",
  "business",
  "templates",
] as const;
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

function normalizeKnowledgeDocIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 50) break;
  }
  return ids.length > 0 ? ids : undefined;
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
  const templatesCompletedAt = optionalString(obj.templatesCompletedAt);
  if (templatesCompletedAt !== undefined) {
    state.templatesCompletedAt = templatesCompletedAt;
  }
  if (obj.businessPending === true) state.businessPending = true;
  if (obj.templatesPending === true) state.templatesPending = true;
  const templateSuggestions = normalizeTemplateSuggestionsState(
    obj.templateSuggestions,
  );
  if (templateSuggestions !== undefined) {
    state.templateSuggestions = templateSuggestions;
  }

  const businessDescription = optionalString(obj.businessDescription);
  if (
    businessDescription !== undefined &&
    businessDescription.length <= BUSINESS_DESCRIPTION_MAX
  ) {
    state.businessDescription = businessDescription;
  }
  const businessProfile = normalizeBusinessProfileValue(obj.businessProfile);
  if (businessProfile !== undefined) state.businessProfile = businessProfile;
  const websiteUrl = normalizeBusinessWebsiteUrl(obj.websiteUrl);
  if (websiteUrl !== undefined) state.websiteUrl = websiteUrl;
  const knowledgeDocIds = normalizeKnowledgeDocIds(obj.knowledgeDocIds);
  if (knowledgeDocIds !== undefined) state.knowledgeDocIds = knowledgeDocIds;
  const kbCapturedAt = optionalString(obj.kbCapturedAt);
  if (kbCapturedAt !== undefined) state.kbCapturedAt = kbCapturedAt;

  return state;
}

/** Done por paso: 1 y 2 por detección en vivo, 3-5 por estado persistido. */
export function stepStatus(
  state: OnboardingState,
  detected: OnboardingDetected,
): OnboardingStepStatus[] {
  return [
    { id: "whatsapp", done: detected.whatsapp },
    { id: "payments", done: detected.payments },
    { id: "vertical", done: state.vertical !== undefined },
    { id: "business", done: state.kbCapturedAt !== undefined },
    { id: "templates", done: state.templatesCompletedAt !== undefined },
  ];
}

/** Wizard cerrado: los 4 pasos done, o el usuario lo skipeó.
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
  const next: OnboardingState = {
    ...state,
    vertical,
    ...(trimmed.length > 0 ? { businessName: trimmed } : {}),
    completedAt: nowIso,
  };
  // Cuenta nueva: el paso business queda pendiente hasta capturarlo
  // (o skipear). Si ya había captura previa, el marker no aplica.
  if (next.kbCapturedAt === undefined) {
    next.businessPending = true;
  } else {
    delete next.businessPending;
  }
  return next;
}

/** Transición pura: paso business capturado y documentos creados. */
export function withBusinessCaptured(
  state: OnboardingState,
  payload: {
    businessDescription?: string;
    businessProfile?: BusinessProfile;
    websiteUrl?: string;
  },
  docIds: string[],
  nowIso: string,
): OnboardingState {
  const description = optionalString(payload.businessDescription);
  const profile = normalizeBusinessProfileValue(payload.businessProfile);
  const websiteUrl = normalizeBusinessWebsiteUrl(payload.websiteUrl);
  const mergedIds = normalizeKnowledgeDocIds([
    ...(state.knowledgeDocIds ?? []),
    ...docIds,
  ]);
  const next: OnboardingState = {
    ...state,
    ...(description !== undefined &&
    description.length <= BUSINESS_DESCRIPTION_MAX
      ? { businessDescription: description }
      : {}),
    ...(profile !== undefined
      ? { businessProfile: sanitizeProfileForState(profile) }
      : {}),
    ...(websiteUrl !== undefined ? { websiteUrl } : {}),
    ...(mergedIds !== undefined ? { knowledgeDocIds: mergedIds } : {}),
    kbCapturedAt: nowIso,
  };
  delete next.businessPending;
  if (next.templatesCompletedAt === undefined) {
    next.templatesPending = true;
  }
  return next;
}

function sanitizeProfileForState(profile: BusinessProfile): BusinessProfile {
  const next: BusinessProfile = {};
  for (const key of BUSINESS_PROFILE_STRING_KEYS) {
    const value = profile[key];
    if (typeof value === "string" && value.length <= BUSINESS_ANSWER_MAX) {
      next[key] = value;
    }
  }
  if (profile.faq && profile.faq.length > 0) {
    next.faq = profile.faq.slice(0, BUSINESS_FAQ_MAX_ITEMS);
  }
  return next;
}

/** Pure transition: templates step completed or explicitly skipped. */
export function withTemplatesCompleted(
  state: OnboardingState,
  nowIso: string,
): OnboardingState {
  if (state.templatesCompletedAt !== undefined) {
    if (state.templatesPending === undefined) return state;
    const next = { ...state };
    delete next.templatesPending;
    return next;
  }
  const next: OnboardingState = { ...state, templatesCompletedAt: nowIso };
  delete next.templatesPending;
  return next;
}

/** Pure transition: store or clear personalized template suggestions. */
export function withTemplateSuggestions(
  state: OnboardingState,
  suggestions: TemplateSuggestionsState | undefined,
): OnboardingState {
  if (suggestions === undefined) {
    if (state.templateSuggestions === undefined) return state;
    const next = { ...state };
    delete next.templateSuggestions;
    return next;
  }
  const normalized = normalizeTemplateSuggestionsState(suggestions);
  if (normalized === undefined) return state;
  return { ...state, templateSuggestions: normalized };
}

/** Pure transition: remove created suggestions from the cached list. */
export function withoutTemplateSuggestions(
  state: OnboardingState,
  names: readonly string[],
): OnboardingState {
  const current = state.templateSuggestions;
  if (!current || names.length === 0) return state;
  const remove = new Set(names);
  const remaining = current.items.filter((item) => !remove.has(item.name));
  if (remaining.length === current.items.length) return state;
  if (remaining.length === 0) {
    const next = { ...state };
    delete next.templateSuggestions;
    return next;
  }
  return {
    ...state,
    templateSuggestions: { ...current, items: remaining },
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
  if (state.skipped === true) return state;
  // El flujo nuevo con businessPending o templatesPending todavía NO
  // cerró el wizard: el skip sí lo cierra y limpia el marker. Una
  // vertical legacy (sin marker) mantiene el no-op histórico.
  if (
    state.vertical !== undefined &&
    state.businessPending !== true &&
    state.templatesPending !== true
  ) {
    return state;
  }
  const next: OnboardingState = {
    ...state,
    skipped: true,
    completedAt: nowIso,
  };
  delete next.businessPending;
  delete next.templatesPending;
  return next;
}
