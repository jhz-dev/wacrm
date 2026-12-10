import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { LandingCta } from '@/components/marketing/landing-cta';
import { LandingHero } from '@/components/marketing/landing-hero';
import { LandingValueProps } from '@/components/marketing/landing-value-props';

// ============================================================
// Landing pública — la raíz `/` de partrio.
//
// Accesible sin sesión (el middleware no protege `/` ni
// `/pricing`): hero con la visión, los 3 bloques de valor y la
// banda de CTA al signup. Los usuarios con sesión igual la ven —
// su casa sigue siendo /dashboard, y agregar un redirect por
// sesión acá solo sumaría una llamada a Supabase en la ruta más
// pública del sitio.
// ============================================================

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Marketing');
  return {
    // absolute: el título ya trae la marca ("partrio — …") y no
    // debe pasar por el template del layout raíz.
    title: { absolute: t('meta.landingTitle') },
    description: t('meta.landingDescription'),
  };
}

export default function LandingPage() {
  return (
    <>
      <LandingHero />
      <LandingValueProps />
      <LandingCta />
    </>
  );
}
