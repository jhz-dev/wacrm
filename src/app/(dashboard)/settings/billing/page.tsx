import { BillingDashboard } from "@/components/billing/billing-dashboard";

// ============================================================
// /settings/billing — suscripción partrio (plan, trial, uso,
// facturas). Ruta propia (no un `?tab=` de /settings) porque el
// checkout de E3A vivirá debajo: /settings/billing/checkout.
// Todo el trabajo de datos ocurre en el componente cliente contra
// las rutas /api/billing/* (T2.3).
// ============================================================

export default function BillingSettingsPage() {
  return <BillingDashboard />;
}
