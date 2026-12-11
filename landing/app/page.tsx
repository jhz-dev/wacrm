import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { LandingCta } from '@/components/marketing/landing-cta';
import { LandingHero } from '@/components/marketing/landing-hero';
import { LandingHowItWorks } from '@/components/marketing/landing-how-it-works';
import { LandingValueProps } from '@/components/marketing/landing-value-props';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';

// ============================================================
// Landing pública — la raíz `/` de chatteo.
//
// Accesible sin sesión (el middleware no protege `/` ni
// `/pricing`): hero con la visión y la conversación ilustrativa,
// los 3 bloques de valor, los 3 pasos de cómo funciona y la banda
// de CTA al signup. Los usuarios con sesión igual la ven —
// su casa sigue siendo /dashboard, y agregar un redirect por
// sesión acá solo sumaría una llamada a Supabase en la ruta más
// pública del sitio.
// ============================================================

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Marketing');
  const title = t('meta.landingTitle');
  const description = t('meta.landingDescription');
  const url = canonicalUrl('/');
  return {
    // absolute: el título ya trae la marca ("chatteo — …") y no
    // debe pasar por el template del layout raíz.
    title: { absolute: title },
    description,
    alternates: { canonical: url ?? undefined },
    // Sin openGraph.images a propósito: el repo no tiene ningún
    // asset OG binario y no se inventan; title+description alcanzan
    // para un share decente (card 'summary').
    openGraph: {
      type: 'website',
      siteName: SITE_NAME,
      locale: OG_LOCALE,
      title,
      description,
      url: url ?? undefined,
    },
    twitter: {
      card: 'summary',
      title,
      description,
    },
  };
}

export default function LandingPage() {
  return (
    <>
      <LandingHero />
      <LandingValueProps />
      <LandingHowItWorks />
      <LandingCta />
    </>
  );
}
