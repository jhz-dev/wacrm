import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { appUrl } from '@/lib/app-url';

// ============================================================
// 404 pública del landing.
//
// Vive dentro del layout raíz, que ya envuelve todo en
// MarketingShell (header + footer con la marca). La paleta es la
// fija de marketing — crema #FFFBEB, verde #065F46 y ámbar
// #92400E — y el CTA al app sale absoluto vía appUrl().
// ============================================================

export default async function NotFound() {
  const t = await getTranslations('Marketing.notFound');

  return (
    <section className="flex min-h-[60vh] items-center justify-center px-4 py-16 sm:px-6 sm:py-24">
      <div className="mx-auto max-w-xl text-center">
        <p className="text-sm font-semibold uppercase tracking-widest text-[#92400E]">
          404
        </p>
        <h1 className="mt-4 text-balance text-3xl font-extrabold tracking-tight text-[#065F46] sm:text-4xl">
          {t('title')}
        </h1>
        <p className="mt-4 text-pretty text-base leading-relaxed text-[#92400E]">
          {t('description')}
        </p>
        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <Link
            href="/"
            className="rounded-lg bg-[#065F46] px-6 py-3 text-base font-semibold text-[#FFFBEB] transition-colors hover:bg-[#065F46]/90"
          >
            {t('home')}
          </Link>
          <a
            href={appUrl()}
            className="rounded-lg border border-[#065F46]/25 px-6 py-3 text-base font-semibold text-[#065F46] transition-colors hover:bg-[#065F46]/5"
          >
            {t('app')}
          </a>
        </div>
      </div>
    </section>
  );
}
