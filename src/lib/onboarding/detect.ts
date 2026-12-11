// ============================================================
// detectOnboardingSteps — detección EN VIVO de los pasos 1 y 2 del
// wizard de onboarding (T5.2).
//
// Vive en src/lib (no en la ruta) porque toca byoa-config, módulo
// server-only con frontera estática (byoa-boundary.test.ts): las
// rutas/UI consumen la detección ya resuelta y jamás ven
// getWompiSecrets ni el service-role client.
//
// Criterios (los mismos que el resto del producto):
//  - whatsapp → whatsapp_config.status='connected' (dashboard_overview
//    059 usa exactamente este filtro).
//  - payments → credenciales Wompi BYOA en estado 'connected'
//    (getWompiConfig, vista segura de 4 campos).
// FAIL-CLOSED: cualquier error de una detección la deja en false (el
// wizard muestra el paso pendiente; nunca un checkmark mentiroso) y
// la otra se evalúa igual — son independientes.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { getWompiConfig } from "@/lib/wompi/byoa-config";
import type { OnboardingDetected } from "./state";

export async function detectOnboardingSteps(
  supabase: SupabaseClient,
  accountId: string,
): Promise<OnboardingDetected> {
  let whatsapp = false;
  try {
    const { data } = await supabase
      .from("whatsapp_config")
      .select("id")
      .eq("account_id", accountId)
      .eq("status", "connected")
      .maybeSingle();
    whatsapp = data !== null;
  } catch (err) {
    console.error("[onboarding] detección de WhatsApp falló:", err);
  }

  let payments = false;
  try {
    payments = (await getWompiConfig(accountId)).status === "connected";
  } catch (err) {
    console.error("[onboarding] detección de BYOA falló:", err);
  }

  return { whatsapp, payments };
}
