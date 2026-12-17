import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { LandingCta } from '@/components/marketing/landing-cta';
import { LandingHero } from '@/components/marketing/landing-hero';
import { LandingHowItWorks } from '@/components/marketing/landing-how-it-works';
import { LandingPricing } from '@/components/marketing/landing-pricing';
import { LandingValueProps } from '@/components/marketing/landing-value-props';
import { loadPublicPricingTiers } from '@/lib/marketing/pricing-server';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';

// ============================================================
// Landing pública — la raíz `/` de Chatteo.
//
// Accesible sin sesión (el middleware no protege `/` ni
// `/pricing`): hero con la visión y la conversación ilustrativa,
// los 3 bloques de valor, los 3 pasos de cómo funciona, la sección
// de precios (tiers leídos de Supabase vía ISR con fallback al
// catálogo espejo, enlaza a /pricing) y la banda de CTA al signup.
// Los usuarios con sesión igual la ven — su casa sigue siendo
// /dashboard, y agregar un redirect por sesión acá solo sumaría una
// llamada a Supabase en la ruta más pública del sitio.
//
// ISR: la sección de precios se regenera cada 5 min (mismo
// revalidate que el layout y /pricing), así un cambio en `plans` se
// ve sin rebuild.
// ============================================================

export const revalidate = 300;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Marketing');
  const title = t('meta.landingTitle');
  const description = t('meta.landingDescription');
  const url = canonicalUrl('/');
  return {
    // absolute: el título ya trae la marca ("Chatteo — …") y no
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

export default async function LandingPage() {
  const tiers = await loadPublicPricingTiers();

  return (
    <>
      <LandingHero />
      <LandingValueProps />
      <LandingHowItWorks />
      <LandingPricing tiers={tiers} />
      <LandingCta />
    </>
  );
}
