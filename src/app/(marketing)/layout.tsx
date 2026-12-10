import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

import { MarketingShell } from '@/components/marketing/marketing-shell';

// ============================================================
// Layout del grupo público de marketing (landing + /pricing).
//
// Sin chrome del dashboard: este grupo no usa sidebar, presence
// ni nada de (dashboard) — solo el shell de marketing (header +
// footer propios).
//
// Robots: el layout raíz marca TODO el sitio como no-indexable
// (es un CRM privado); estas son las únicas páginas pensadas para
// SERPs, así que acá se sobreescribe a index/follow. Cada página
// aporta su propio <title>/<description> vía generateMetadata.
// ============================================================

export const metadata: Metadata = {
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
    },
  },
};

// El themeColor raíz (#020617, slate del dashboard) no casa con la
// crema de la marca; el segmento público pinta la barra del navegador
// con el fondo real de la landing.
export const viewport: Viewport = {
  themeColor: '#FFFBEB',
};

export default function MarketingLayout({ children }: { children: ReactNode }) {
  return <MarketingShell>{children}</MarketingShell>;
}
