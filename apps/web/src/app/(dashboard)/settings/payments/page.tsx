import { PaymentsConfig } from "@/components/settings/payments-config";

// ============================================================
// /settings/payments — conexión BYOA de la cuenta Wompi del
// cliente (T3B.2). Ruta propia bajo /settings, molde de
// /settings/billing (T2.4): página fina, todo el trabajo en el
// componente cliente contra /api/wompi/config[/test].
// ============================================================

export default function PaymentsSettingsPage() {
  return <PaymentsConfig />;
}
