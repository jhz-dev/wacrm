import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

// ============================================================
// Banda de cierre de la landing — CTA final sobre esmeralda con
// botón crema (contraste máximo dentro de la paleta).
// ============================================================

export async function LandingCta() {
  const t = await getTranslations('Marketing');

  return (
    <section className="bg-[#065F46] px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
        <h2 className="text-2xl font-bold tracking-tight text-[#FFFBEB] sm:text-3xl">
          {t('cta.title')}
        </h2>
        <p className="mt-4 max-w-xl text-base leading-relaxed text-[#FFFBEB]/85">
          {t('cta.subtitle')}
        </p>
        <Link
          href="/signup"
          className="mt-8 rounded-lg bg-[#FFFBEB] px-8 py-3 text-base font-bold text-[#065F46] shadow-sm transition-colors hover:bg-[#FFFBEB]/90"
        >
          {t('cta.button')}
        </Link>
      </div>
    </section>
  );
}
