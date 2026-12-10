import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Sparkles } from 'lucide-react';

// ============================================================
// Hero de la landing — la visión completa en el H1:
// "Del primer mensaje al dinero en tu bolsillo, sin salir de
// WhatsApp". CTA principal al signup (trial de 15 días, D3) y
// secundario a /pricing. Móvil-first: una columna hasta sm.
// ============================================================

export async function LandingHero() {
  const t = await getTranslations('Marketing');

  return (
    <section className="px-4 pt-14 pb-16 sm:px-6 sm:pt-20">
      <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
        <p className="inline-flex items-center gap-1.5 rounded-full border border-[#D97706]/30 bg-[#D97706]/10 px-3 py-1 text-xs font-semibold text-[#92400E] sm:text-sm">
          <Sparkles className="h-3.5 w-3.5 text-[#D97706]" aria-hidden />
          {t('hero.badge')}
        </p>
        <h1 className="mt-5 text-3xl leading-tight font-extrabold tracking-tight text-[#065F46] sm:text-5xl sm:leading-[1.1]">
          {t('hero.title')}
        </h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-[#92400E] sm:text-lg">
          {t('hero.subtitle')}
        </p>
        <div className="mt-8 flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
          <Link
            href="/signup"
            className="rounded-lg bg-[#065F46] px-6 py-3 text-center text-base font-semibold text-[#FFFBEB] shadow-sm transition-colors hover:bg-[#065F46]/90"
          >
            {t('hero.ctaPrimary')}
          </Link>
          <Link
            href="/pricing"
            className="rounded-lg border-2 border-[#D97706] px-6 py-3 text-center text-base font-semibold text-[#D97706] transition-colors hover:bg-[#D97706]/10"
          >
            {t('hero.ctaSecondary')}
          </Link>
        </div>
        <p className="mt-4 text-xs text-[#92400E]/80 sm:text-sm">
          {t('hero.noCard')}
        </p>
      </div>
    </section>
  );
}
