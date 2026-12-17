// ============================================================
// confirmVertical — orquestación del paso 3 del wizard (T5.2).
//
// Al confirmar la vertical corren DOS acciones best-effort, en este
// orden:
//   1. `cloneFlowTemplate(slug)` — clona la plantilla de flow de la
//      vertical vía la API existente (POST /api/flows con
//      template_slug=vertical_<slug>).
//   2. `completeVertical(vertical, businessName)` — POST
//      /api/onboarding: siembra la KB inicial (seedVerticalKnowledge,
//      server-side, también best-effort) y marca el paso completo.
//
// NINGUNA de las dos puede romper el wizard: los fallos se absorben y
// viajan en `errors` para que la UI degrade con honestidad (el paso
// queda confirmable de nuevo; seedVerticalKnowledge es idempotente
// por documento y el clone fallido se rehace desde /flows).
//
// Extraída del componente para testearla sin DOM: las acciones se
// inyectan (fetch real en el wizard, fakes en los tests).
// ============================================================

import type { Vertical } from "@/lib/ai/vertical-knowledge";

/** Slug de la plantilla de flow por vertical (flows/templates.ts). */
export function verticalTemplateSlug(vertical: Vertical): string {
  return `vertical_${vertical}`;
}

export interface ConfirmVerticalInput {
  vertical: Vertical;
  businessName: string;
  /**
   * L4: la cuenta YA confirmó esta misma vertical antes (el wizard lo
   * lee de state.vertical). POST /api/flows inserta un draft nuevo en
   * cada llamada (sin idempotencia server-side), así que reconfirmar
   * (doble click, segunda pestaña, retry tras un partial) duplicaría
   * el flow clonado: el clonado se omite. El seed SÍ corre de nuevo —
   * seedVerticalKnowledge es idempotente por documento y completa una
   * siembra que hubiera quedado a mitad.
   */
  alreadyConfirmed?: boolean;
  /** Best-effort: clona la plantilla vía POST /api/flows. */
  cloneFlowTemplate: (slug: string) => Promise<unknown>;
  /** Best-effort: seed de KB + marca el paso vía POST /api/onboarding. */
  completeVertical: (
    vertical: Vertical,
    businessName: string,
  ) => Promise<unknown>;
}

export interface ConfirmVerticalResult {
  cloned: boolean;
  completed: boolean;
  /** Mensajes de fallos absorbidos (vacío en el camino feliz). */
  errors: string[];
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function confirmVertical(
  input: ConfirmVerticalInput,
): Promise<ConfirmVerticalResult> {
  const errors: string[] = [];
  let cloned = false;
  let completed = false;

  if (input.alreadyConfirmed) {
    // L4: el flow de esta vertical ya fue clonado en la confirmación
    // anterior — nada que clonar (cloned=true: no queda nada pendiente).
    cloned = true;
  } else {
    try {
      await input.cloneFlowTemplate(verticalTemplateSlug(input.vertical));
      cloned = true;
    } catch (err) {
      errors.push(`flow: ${describeError(err)}`);
    }
  }

  try {
    await input.completeVertical(input.vertical, input.businessName);
    completed = true;
  } catch (err) {
    errors.push(`onboarding: ${describeError(err)}`);
  }

  return { cloned, completed, errors };
}
