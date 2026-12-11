import { TrialBanner } from "@/components/billing/trial-banner";

import DashboardClient from "./dashboard-client";

// ============================================================
// /dashboard — página server (T5.2): monta el banner de suscripción
// (TrialBanner, server component que resuelve trial_ends_at en el
// servidor) sobre el dashboard cliente de siempre. El banner no
// renderiza nada con la cuenta al día; el resto de la página sigue
// siendo 100% cliente (overview RPC + realtime).
// ============================================================

export default function DashboardPage() {
  return (
    <>
      <TrialBanner />
      <DashboardClient />
    </>
  );
}
