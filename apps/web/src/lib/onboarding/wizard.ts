// ============================================================
// Lógica del wizard de onboarding fuera del componente (T5.2).
//
// Adaptadores HTTP finos + navegación de pasos. El componente
// (components/onboarding/onboarding-wizard.tsx) solo renderiza y
// orquesta con confirmVertical; todo lo testeable vive acá:
//
//  - parseOnboardingSnapshot: valida la respuesta de GET
//    /api/onboarding sin lanzar (null = inválida).
//  - fetchOnboarding / skipOnboarding: lanzan en no-ok para que la
//    UI decida (el skip fallido SÍ se muestra: no es best-effort,
//    es la acción explícita del usuario).
//  - makeVerticalConfirmActions: las dos acciones inyectables de
//    confirmVertical — clonar la plantilla vía la API existente
//    (POST /api/flows) y confirmar la vertical (POST /api/onboarding,
//    que siembra la KB y persiste el paso). Lanzan con el error del
//    server; confirmVertical las absorbe.
// ============================================================

import type { Vertical } from "@/lib/ai/vertical-knowledge";
import {
  normalizeOnboardingState,
  type OnboardingDetected,
  type OnboardingState,
  type OnboardingStepId,
  type OnboardingStepStatus,
} from "./state";

/** Plan activo expuesto por GET /api/onboarding para el paso Business. */
export interface OnboardingPlanInfo {
  id: string;
  name: string;
  is_business: boolean;
  enforcement_enabled: boolean;
  plan_max_per_conversation: number;
  max_per_conversation_override: number | null;
  effective_max_per_conversation: number;
}

/** Respuesta validada de GET /api/onboarding. */
export interface OnboardingSnapshot {
  state: OnboardingState;
  detected: OnboardingDetected;
  accountName: string;
  finished: boolean;
  plan: OnboardingPlanInfo | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseIntegerInRange(
  value: unknown,
  min: number,
  max: number,
): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

/** Parse tolerante del plan (respuestas viejas sin `plan` → null). */
function parseOnboardingPlan(value: unknown): OnboardingPlanInfo | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" && value.id.trim() ? value.id.trim() : null;
  if (!id) return null;
  const name =
    typeof value.name === "string" && value.name.trim() ? value.name : id;
  const planMax =
    parseIntegerInRange(value.plan_max_per_conversation, 1, 1000) ?? 10;
  const override = parseIntegerInRange(
    value.max_per_conversation_override,
    1,
    50,
  );
  const effectiveMax =
    parseIntegerInRange(value.effective_max_per_conversation, 1, 1000) ??
    (value.is_business === true && override !== null ? override : planMax);
  return {
    id,
    name,
    is_business: value.is_business === true,
    enforcement_enabled: value.enforcement_enabled === true,
    plan_max_per_conversation: planMax,
    max_per_conversation_override: override,
    effective_max_per_conversation: effectiveMax,
  };
}

/** Valida y normaliza el cuerpo de GET /api/onboarding. Null si no
 *  tiene forma (state y detected presentes); jamás lanza. */
export function parseOnboardingSnapshot(json: unknown): OnboardingSnapshot | null {
  if (!isRecord(json)) return null;
  if (!isRecord(json.state) || !isRecord(json.detected)) return null;
  return {
    state: normalizeOnboardingState(json.state),
    detected: {
      whatsapp: json.detected.whatsapp === true,
      payments: json.detected.payments === true,
    },
    accountName:
      typeof json.accountName === "string" ? json.accountName : "",
    finished: json.finished === true,
    plan: parseOnboardingPlan(json.plan),
  };
}

async function readError(res: Response): Promise<never> {
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.length > 0) {
      message = body.error;
    }
  } catch {
    // cuerpo no-JSON: el status ya describe el fallo
  }
  throw new Error(message);
}

export async function fetchOnboarding(
  fetchImpl: typeof fetch = fetch,
): Promise<OnboardingSnapshot> {
  const res = await fetchImpl("/api/onboarding");
  if (!res.ok) await readError(res);
  const snapshot = parseOnboardingSnapshot(await res.json());
  if (!snapshot) throw new Error("Respuesta inválida de /api/onboarding");
  return snapshot;
}

export async function skipOnboarding(
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl("/api/onboarding", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ skipped: true }),
  });
  if (!res.ok) await readError(res);
}

export async function completeTemplatesStep(
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl("/api/onboarding", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ templatesCompleted: true }),
  });
  if (!res.ok) await readError(res);
}

/** Acciones inyectables de confirmVertical sobre las APIs existentes. */
export function makeVerticalConfirmActions(fetchImpl: typeof fetch = fetch): {
  cloneFlowTemplate: (slug: string) => Promise<unknown>;
  completeVertical: (vertical: Vertical, businessName: string) => Promise<unknown>;
} {
  return {
    // API existente: POST /api/flows con template_slug clona la
    // plantilla vertical en un draft (mismo camino que el picker de
    // plantillas de /flows).
    cloneFlowTemplate: async (slug: string) => {
      const res = await fetchImpl("/api/flows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template_slug: slug }),
      });
      if (!res.ok) await readError(res);
      return res.json();
    },
    completeVertical: async (vertical: Vertical, businessName: string) => {
      const res = await fetchImpl("/api/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vertical, businessName }),
      });
      if (!res.ok) await readError(res);
      return res.json();
    },
  };
}

/** Primer paso sin completar (null si el wizard ya cerró). */
export function firstPendingStep(
  steps: OnboardingStepStatus[],
): OnboardingStepId | null {
  return steps.find((s) => !s.done)?.id ?? null;
}
