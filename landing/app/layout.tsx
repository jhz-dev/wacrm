import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Inter } from 'next/font/google';
import { getLocale } from 'next-intl/server';

import './globals.css';
import { MarketingShell } from '@/components/marketing/marketing-shell';

// ============================================================
// Layout raíz del landing estático.
//
// Fusiona lo que en el app eran el layout raíz (html/body/fuente) y
// el layout del route group (marketing) (robots indexables + shell):
// el landing ES el segmento público completo, así que no hay grupo
// intermedio — las tres páginas (/, /pricing, /gracias) viven dentro
// del MarketingShell (header + footer de marca).
//
// Robots: index/follow por defecto (este sitio existe para las
// SERPs); /gracias los sobreescribe a no-index en su propia
// metadata porque es una página transaccional post-pago.
//
// Sin ThemeProvider ni toaster del dashboard: la paleta de marca es
// fija (#065F46 / #92400E / #FFFBEB / #D97706) y no la cambia el
// usuario. Los tokens de globals.css (:root = dark/violet) siguen
// disponibles para /gracias, que usa bg-card/text-foreground como
// en el app.
// ============================================================

const inter = Inter({
  variable: '--font-sans',
  subsets: ['latin'],
});

// ISR para TODO el segmento público. Sin esto, `/` y `/gracias` se
// emiten como estáticas y Next manda `s-maxage=31536000` (un año), que
// es exactamente lo que NO querés en una landing: el precio o el copy
// nuevos quedarían clavados en el borde durante meses.
export const revalidate = 300;

export const metadata: Metadata = {
  title: {
    default: 'chatteo',
    template: '%s — chatteo',
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
    },
  },
};

// El crema de la marca en la barra del navegador (era el override
// del themeColor raíz #020617 del dashboard en el app).
export const viewport: Viewport = {
  themeColor: '#FFFBEB',
};

export default async function LandingRootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const locale = await getLocale();

  return (
    <html lang={locale} className={`${inter.variable} antialiased`}>
      <body className="min-h-full bg-background font-sans text-foreground">
        <MarketingShell>{children}</MarketingShell>
      </body>
    </html>
  );
}
