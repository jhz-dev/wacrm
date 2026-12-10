import { getTranslations } from 'next-intl/server';
import { Banknote, Bot, Coins } from 'lucide-react';

// ============================================================
// Los 3 bloques de valor de la landing: CRM+IA, cobranza por
// WhatsApp y todo en COP. Íconos genéricos de lucide (nada de
// logos ni marcas de WhatsApp). Grid de 1 columna en móvil, 3
// desde md.
// ============================================================

const BLOCKS = [
  { key: 'crmAi', Icon: Bot },
  { key: 'collections', Icon: Banknote },
  { key: 'cop', Icon: Coins },
] as const;

export async function LandingValueProps() {
  const t = await getTranslations('Marketing');

  return (
    <section className="border-y border-[#065F46]/10 bg-[#FFFBEB] px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto max-w-6xl">
        <h2 className="text-center text-2xl font-bold tracking-tight text-[#065F46] sm:text-3xl">
          {t('valueProps.title')}
        </h2>
        <div className="mt-10 grid gap-6 md:grid-cols-3">
          {BLOCKS.map(({ key, Icon }) => (
            <div
              key={key}
              className="rounded-2xl border border-[#065F46]/15 bg-[#FFFBEB] p-6 shadow-sm"
            >
              <span className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-[#D97706]/10">
                <Icon className="h-6 w-6 text-[#D97706]" aria-hidden />
              </span>
              <h3 className="mt-4 text-lg font-semibold text-[#065F46]">
                {t(`valueProps.${key}.title`)}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-[#92400E]">
                {t(`valueProps.${key}.description`)}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
