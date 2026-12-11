import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";

import { canonicalUrl } from "@/lib/marketing/seo";

// ============================================================
// /gracias — landing pública post-pago (redirect_url de los links
// de pago BYOA de M4/E3B; la ruta /api/wompi/payment-links la deriva
// con canonicalUrl('/gracias') — sin NEXT_PUBLIC_SITE_URL no se pasa
// redirect_url y Wompi decide su propio final de flujo).
//
// Sin auth: quien paga NO es un usuario de chatteo (es el cliente
// del comercio) — vive en el route group (marketing), que no tiene
// middleware de sesión. Robots index:false: sobreescribe el
// index:true del layout del grupo; una página transaccional de
// confirmación no es contenido indexable (evita canibalizar SERPs
// y no aporta valor público).
// ============================================================

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Collections.thanks");
  return {
    title: { absolute: t("title") },
    description: t("description"),
    // Transaccional: ni esta página ni sus enlaces deben indexarse.
    robots: {
      index: false,
      follow: false,
      googleBot: {
        index: false,
        follow: false,
      },
    },
    alternates: { canonical: canonicalUrl("/gracias") ?? undefined },
  };
}

export default async function GraciasPage() {
  const t = await getTranslations("Collections.thanks");
  return (
    <main className="flex min-h-[60vh] items-center justify-center px-4 py-16">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-8 text-center shadow-sm">
        <div
          aria-hidden
          className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-500/15 text-2xl"
        >
          ✅
        </div>
        <h1 className="mt-4 text-xl font-semibold text-foreground">
          {t("heading")}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          {t("body")}
        </p>
        <a
          href="/"
          className="mt-6 inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          {t("back")}
        </a>
      </div>
    </main>
  );
}
