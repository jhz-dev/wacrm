import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import type { ReactNode } from 'react';

import { appUrl } from '@/lib/app-url';
import { PricingNavLink } from '@/components/marketing/pricing-nav-link';

// ============================================================
// Shell público de marketing — header + footer propios, sin nada
// del chrome del dashboard (sidebar, presence, toasts de cuenta).
//
// Paleta fija de marca (no usa los tokens de tema del dashboard,
// que el usuario puede cambiar): #065F46 esmeralda, #92400E ámbar
// oscuro, #FFFBEB crema, #D97706 ámbar. Móvil-first: el nav se
// mantiene en una sola línea, con targets de 44 px y nowrap.
//
// Links cruzados al app (login/signup) salen ABSOLUTOS vía
// appUrl() — el landing y el app viven en dominios distintos;
// las rutas internas (/, /pricing) siguen siendo <Link> relativos.
//
// El footer expone los tres documentos legales (/privacidad,
// /terminos, /eliminacion-datos) con las etiquetas de
// Legal.common — las mismas que enlazan entre sí las páginas
// legales. Rutas relativas: viven en este mismo sitio.
// ============================================================

export async function MarketingShell({ children }: { children: ReactNode }) {
  const t = await getTranslations('Marketing');
  const legal = await getTranslations('Legal');
  const year = new Date().getFullYear();

  return (
    <div className="flex min-h-screen flex-col bg-[#FFFBEB]">
      {/* Superficies del navegador tematizadas desde la paleta:
          selección de texto y anillo de foco visibles tanto sobre
          crema como sobre esmeralda. */}
      <style>
        {`
          header ::selection, #main-content ::selection { background-color: #065F46; color: #FFFBEB; }
          footer ::selection { background-color: #FFFBEB; color: #065F46; }
          header :focus-visible, #main-content :focus-visible { outline: 2px solid #92400E; outline-offset: 2px; }
          footer :focus-visible { outline: 2px solid #FFFBEB; outline-offset: 2px; }
        `}
      </style>
      {/* Skip-link: primer foco del documento, visible solo al enfocar. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-[#065F46] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[#FFFBEB]"
      >
        {t('a11y.skipToContent')}
      </a>
      <header className="sticky top-0 z-40 border-b border-[#065F46]/10 bg-[#FFFBEB]/95 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-1.5 px-2 sm:gap-4 sm:px-6">
          <Link
            href="/"
            className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap text-lg font-bold tracking-tight text-[#065F46] sm:text-xl"
          >
            Chatteo
          </Link>
          <nav
            aria-label={t('a11y.mainNav')}
            className="flex flex-nowrap items-center gap-1 sm:gap-3"
          >
            <PricingNavLink label={t('nav.pricing')} />
            <a
              href={appUrl('/login')}
              className="inline-flex min-h-11 items-center whitespace-nowrap rounded-md px-1.5 text-xs font-medium text-[#92400E] transition-colors hover:text-[#065F46] sm:px-3 sm:text-sm"
            >
              {t('nav.login')}
            </a>
            <a
              href={appUrl('/signup?plan=free')}
              className="inline-flex min-h-11 items-center whitespace-nowrap rounded-lg bg-[#065F46] px-2 text-xs font-semibold text-[#FFFBEB] transition-colors hover:bg-[#065F46]/90 sm:px-4 sm:text-sm"
            >
              {t('nav.cta')}
            </a>
          </nav>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="flex-1">
        {children}
      </main>

      <footer className="bg-[#065F46] text-[#FFFBEB]">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-10 sm:px-6 md:flex-row md:items-start md:justify-between">
          <div className="max-w-sm">
            <p className="text-lg font-bold tracking-tight">Chatteo</p>
            <p className="mt-2 text-sm text-[#FFFBEB]/80">
              {t('footer.tagline')}
            </p>
          </div>
          <nav
            aria-label={t('a11y.footerNav')}
            className="flex flex-col gap-1 text-sm"
          >
            <Link
              href="/pricing"
              className="inline-flex min-h-11 items-center text-[#FFFBEB]/80 transition-colors hover:text-[#FFFBEB]"
            >
              {t('footer.pricing')}
            </Link>
            <a
              href={appUrl('/login')}
              className="inline-flex min-h-11 items-center text-[#FFFBEB]/80 transition-colors hover:text-[#FFFBEB]"
            >
              {t('footer.login')}
            </a>
            <a
              href={appUrl('/signup?plan=free')}
              className="inline-flex min-h-11 items-center text-[#FFFBEB]/80 transition-colors hover:text-[#FFFBEB]"
            >
              {t('footer.signup')}
            </a>
          </nav>
        </div>
        <div className="border-t border-[#FFFBEB]/15">
          <div className="mx-auto flex w-full max-w-7xl flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-6">
            <p className="text-xs text-[#FFFBEB]/80">
              {t('footer.rights', { year })}
            </p>
            <nav
              aria-label={t('a11y.legalNav')}
              className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs"
            >
              <Link
                href="/privacidad"
                className="inline-flex min-h-11 items-center text-[#FFFBEB]/80 transition-colors hover:text-[#FFFBEB]"
              >
                {legal('common.privacy')}
              </Link>
              <Link
                href="/terminos"
                className="inline-flex min-h-11 items-center text-[#FFFBEB]/80 transition-colors hover:text-[#FFFBEB]"
              >
                {legal('common.terms')}
              </Link>
              <Link
                href="/eliminacion-datos"
                className="inline-flex min-h-11 items-center text-[#FFFBEB]/80 transition-colors hover:text-[#FFFBEB]"
              >
                {legal('common.deletion')}
              </Link>
            </nav>
          </div>
        </div>
      </footer>
    </div>
  );
}
