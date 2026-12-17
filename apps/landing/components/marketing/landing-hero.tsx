import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { LandingChatMock } from '@/components/marketing/landing-chat-mock';
import { appUrl } from '@/lib/app-url';

// ============================================================
// Hero de la landing — la visión completa en el H1:
// "Del primer mensaje al dinero en tu bolsillo, sin salir de
// WhatsApp". CTA principal al signup del APP (absoluto vía
// appUrl(): trial de 15 días, D3) y secundario a /pricing
// (interno, <Link>).
//
// Composición: una columna centrada hasta lg; desde lg el copy
// queda a la izquierda y la conversación ilustrativa
// (LandingChatMock) a la derecha, para que la evidencia de
// producto viva en el primer viewport. Sin eyebrow sobre el H1:
// el título carga solo su propio peso.
// ============================================================

export async function LandingHero() {
  const t = await getTranslations('Marketing');

  return (
    <section className="px-4 pt-12 pb-16 sm:px-6 sm:pt-16 lg:pb-24">
      <div className="mx-auto grid max-w-6xl items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] lg:gap-16">
        <div className="flex flex-col items-center text-center lg:items-start lg:text-left">
          <h1 className="text-balance text-3xl leading-tight font-extrabold tracking-tight text-[#065F46] sm:text-5xl sm:leading-[1.1]">
            {t('hero.title')}
          </h1>
          <p className="mt-5 max-w-2xl text-pretty text-base leading-relaxed text-[#92400E] sm:text-lg">
            {t('hero.subtitle')}
          </p>
          <div className="mt-8 flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
            <a
              href={appUrl('/signup?plan=free')}
              className="rounded-lg bg-[#065F46] px-6 py-3 text-center text-base font-semibold text-[#FFFBEB] shadow-sm transition-colors hover:bg-[#065F46]/90"
            >
              {t('hero.ctaPrimary')}
            </a>
            <Link
              href="/pricing"
              className="rounded-lg px-3 py-3 text-center text-base font-medium text-[#92400E] underline-offset-4 transition-colors hover:text-[#065F46] hover:underline"
            >
              {t('hero.ctaSecondary')}
            </Link>
          </div>
          <p className="mt-4 text-xs text-[#92400E] sm:text-sm">
            {t('hero.noCard')}
          </p>
        </div>
        <LandingChatMock />
      </div>
    </section>
  );
}
