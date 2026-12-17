import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";

// ============================================================
// /onboarding — wizard self-serve post-signup (T5.2). Página fina
// (molde de /settings/payments): todo el trabajo vive en el
// componente cliente contra GET/POST /api/onboarding y la API
// existente POST /api/flows (clonado de plantilla vertical).
// El redirect post-signup aterriza acá (signup-options.ts).
// ============================================================

export default function OnboardingPage() {
  return <OnboardingWizard />;
}
