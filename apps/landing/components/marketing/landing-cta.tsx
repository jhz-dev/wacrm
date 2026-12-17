import { getTranslations } from 'next-intl/server';
import { Check } from 'lucide-react';

import { appUrl } from '@/lib/app-url';

// ============================================================
// Banda de cierre de la landing — CTA final sobre esmeralda con
// botón crema (contraste máximo dentro de la paleta) y una fila
// de reassurance en el momento de decidir: sin tarjeta, cancela
// cuando quieras y todo en pesos colombianos. El CTA cruza al
// signup del APP (absoluto vía appUrl()).
// ============================================================

const ASSURANCES = [
  'assuranceNoCard',
  'assuranceCancel',
  'assuranceCop',
] as const;

export async function LandingCta() {
  const t = await getTranslations('Marketing');

  return (
    <section className="bg-[#065F46] px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
        <h2 className="text-balance text-2xl font-bold tracking-tight text-[#FFFBEB] sm:text-3xl">
          {t('cta.title')}
        </h2>
        <p className="mt-4 max-w-xl text-pretty text-base leading-relaxed text-[#FFFBEB]/85">
          {t('cta.subtitle')}
        </p>
        <a
          href={appUrl('/signup?plan=free')}
          className="mt-8 rounded-lg bg-[#FFFBEB] px-8 py-3 text-base font-bold text-[#065F46] shadow-sm transition-colors hover:bg-[#FFFBEB]/90"
        >
          {t('cta.button')}
        </a>
        <ul className="mt-6 flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
          {ASSURANCES.map((key) => (
            <li
              key={key}
              className="flex items-center gap-2 text-sm text-[#FFFBEB]/85"
            >
              <Check className="h-4 w-4 shrink-0 text-[#D97706]" aria-hidden />
              {t(`cta.${key}`)}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
