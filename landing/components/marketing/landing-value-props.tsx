import { getTranslations } from 'next-intl/server';
import { Banknote, Bot, Coins } from 'lucide-react';

// ============================================================
// Los 3 bloques de valor de la landing: CRM+IA, cobranza por
// WhatsApp y todo en COP. Íconos genéricos de lucide (nada de
// logos ni marcas de WhatsApp).
//
// Composición: tres columnas separadas por filetes verticales,
// con el ícono al lado del título y sin cajas ni sombras — el
// contenido estructura la sección, no un template de cards.
// Grid de 1 columna en móvil, 3 desde md.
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
        <h2 className="text-balance text-center text-2xl font-bold tracking-tight text-[#065F46] sm:text-3xl">
          {t('valueProps.title')}
        </h2>
        <div className="mt-12 grid gap-10 md:grid-cols-3 md:gap-0 md:divide-x md:divide-[#065F46]/10">
          {BLOCKS.map(({ key, Icon }) => (
            <div key={key} className="md:px-8 md:first:pl-0 md:last:pr-0">
              <div className="flex items-center gap-3">
                <Icon className="h-6 w-6 shrink-0 text-[#D97706]" aria-hidden />
                <h3 className="text-balance text-lg font-semibold text-[#065F46]">
                  {t(`valueProps.${key}.title`)}
                </h3>
              </div>
              <p className="mt-3 text-pretty text-sm leading-relaxed text-[#92400E]">
                {t(`valueProps.${key}.description`)}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
