import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { MessageSquare } from "lucide-react";

// ============================================================
// 404 del app.
//
// Server Component sin auth: Next lo renderiza bajo el layout raíz
// (tema + next-intl) para cualquier ruta desconocida que no esté
// protegida por el middleware. Sigue los tokens semánticos del app
// —como el login— para respetar el tema y el modo del usuario.
// El enlace a "/" lo resuelve el root page + middleware: anónimo →
// /login, con sesión → /dashboard.
// ============================================================

export default async function NotFound() {
  const t = await getTranslations("NotFound");

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-background px-6 py-16 text-center">
      <div className="mx-auto w-full max-w-md">
        <div className="flex items-center justify-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <MessageSquare className="h-5 w-5" aria-hidden />
          </span>
          <span className="text-lg font-semibold tracking-tight text-foreground">
            Chatteo
          </span>
        </div>
        <p className="mt-8 text-sm font-semibold uppercase tracking-widest text-primary">
          404
        </p>
        <h1 className="mt-3 text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          {t("title")}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          {t("description")}
        </p>
        <Link
          href="/"
          className="mt-8 inline-flex h-11 items-center justify-center rounded-lg bg-primary px-6 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {t("home")}
        </Link>
      </div>
    </main>
  );
}
