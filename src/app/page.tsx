import { redirect } from "next/navigation";

// ============================================================
// `/` del app — ya no hay landing acá.
//
// El sitio público (landing, /pricing, /gracias) se extrajo al
// workspace `landing/` (static export, dominio de marketing). Lo
// que queda en el app es un CRM privado: la raíz no tiene
// contenido propio y redirige a /login.
//
// Decisión de auth (sigue el patrón existente del middleware):
// el middleware ya redirige a un usuario CON sesión que pisa
// /login hacia /dashboard (src/middleware.ts, bloque "Auth
// pages"), así que esta redirección simple compone el flujo
// completo: anónimo → /login, autenticado → /login → /dashboard.
// No hace falta consultar la sesión acá — sería duplicar una
// llamada a Supabase que el middleware ya hace en el hop
// siguiente.
//
// force-dynamic: sin esto la ruta se prerenderiza en el build y
// el redirect() degradaría a un redirect client-side (meta tag en
// el HTML estático); así cada GET / recibe un 307 real del
// servidor.
// ============================================================

export const dynamic = "force-dynamic";

export default function RootPage() {
  redirect("/login");
}
