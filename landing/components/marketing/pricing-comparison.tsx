import { getLocale, getTranslations } from 'next-intl/server';
import { Check, X } from 'lucide-react';

import { MODULE_IDS } from '@/lib/billing/types';
import {
  COMPARISON_LIMIT_ROWS,
  COMPARISON_PRICING_ROWS,
  comparisonPricingRowMessage,
  comparisonRowMessage,
  localizePricingValues,
} from '@/lib/marketing/pricing-format';
import type { PricingTier } from '@/lib/marketing/pricing';

// ============================================================
// Tabla comparativa semántica de /pricing: precios (mensual, anual,
// ahorro y asiento adicional), límites (usuarios del equipo,
// conversaciones de WhatsApp/mes, conversaciones con IA/mes,
// respuestas por chat, prueba) y módulos incluidos por tier.
//
// Accesibilidad: table con caption sr-only, th scope=col para planes
// (con label sr-only en la esquina), th scope=row para cada fila,
// th scope=rowgroup para el grupo de módulos, y texto sr-only junto a
// Check/X (íconos aria-hidden). El wrapper de scroll es una region
// enfocable por teclado; la primera columna queda sticky con fondo
// opaco y en móvil hay una pista de scroll.
// ============================================================

export async function PricingComparison({ tiers }: { tiers: PricingTier[] }) {
  const t = await getTranslations('Marketing');
  const locale = await getLocale();

  return (
    <section className="mt-16" aria-labelledby="pricing-comparison-title">
      <h2
        id="pricing-comparison-title"
        className="text-balance text-center text-2xl font-bold tracking-tight text-[#065F46] sm:text-3xl"
      >
        {t('pricing.comparisonTitle')}
      </h2>
      <p className="mt-2 text-center text-xs text-[#92400E] sm:hidden">
        {t('pricing.scrollHint')}
      </p>
      <div
        role="region"
        tabIndex={0}
        aria-label={t('pricing.comparisonRegionLabel')}
        className="mt-6 overflow-x-auto rounded-2xl border border-[#065F46]/15 bg-[#FFFBEB]"
      >
        <table className="w-full min-w-[44rem] border-collapse text-left text-sm">
          <caption className="sr-only">
            {t('pricing.comparisonTitle')}
          </caption>
          <thead>
            <tr className="border-b border-[#065F46]/15">
              <th
                scope="col"
                className="sticky left-0 z-10 bg-[#FFFBEB] p-4"
              >
                <span className="sr-only">{t('pricing.planColumnLabel')}</span>
              </th>
              {tiers.map((tier) => (
                <th
                  key={tier.id}
                  scope="col"
                  className="p-4 text-base font-semibold text-[#065F46]"
                >
                  {tier.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {COMPARISON_PRICING_ROWS.map((row) => (
              <tr key={row} className="border-b border-[#065F46]/10">
                <th
                  scope="row"
                  className="sticky left-0 z-10 bg-[#FFFBEB] p-4 font-medium text-[#065F46]"
                >
                  {t(`pricing.rows.${row}`)}
                </th>
                {tiers.map((tier) => {
                  const message = comparisonPricingRowMessage(row, tier);
                  return (
                    <td key={tier.id} className="p-4 align-top text-[#92400E]">
                      {message ? (
                        t(
                          message.key,
                          localizePricingValues(message.values, locale)
                        )
                      ) : (
                        <>
                          <span aria-hidden>—</span>
                          <span className="sr-only">
                            {t('pricing.notSpecified')}
                          </span>
                        </>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
            {COMPARISON_LIMIT_ROWS.map((row) => (
              <tr key={row} className="border-b border-[#065F46]/10">
                <th
                  scope="row"
                  className="sticky left-0 z-10 bg-[#FFFBEB] p-4 font-medium text-[#065F46]"
                >
                  {t(`pricing.rows.${row}`)}
                </th>
                {tiers.map((tier) => {
                  const message = comparisonRowMessage(row, tier);
                  return (
                    <td
                      key={tier.id}
                      className="p-4 align-top text-[#92400E]"
                    >
                      {message ? (
                        t(
                          message.key,
                          localizePricingValues(message.values, locale)
                        )
                      ) : (
                        <>
                          <span aria-hidden>—</span>
                          <span className="sr-only">
                            {t('pricing.notSpecified')}
                          </span>
                        </>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          <tbody>
            <tr className="border-b border-[#065F46]/15 bg-[#D97706]/10">
              <th
                scope="rowgroup"
                colSpan={tiers.length + 1}
                className="p-4 text-xs font-semibold tracking-wide text-[#92400E] uppercase"
              >
                {t('pricing.comparisonModulesTitle')}
              </th>
            </tr>
            {MODULE_IDS.map((mod) => (
              <tr
                key={mod}
                className="border-b border-[#065F46]/10 last:border-b-0"
              >
                <th
                  scope="row"
                  className="sticky left-0 z-10 bg-[#FFFBEB] p-4 font-medium text-[#065F46]"
                >
                  {t(`modules.${mod}`)}
                </th>
                {tiers.map((tier) => {
                  const included = tier.modules.includes(mod);
                  return (
                    <td key={tier.id} className="p-4 align-top">
                      <span className="inline-flex items-center gap-2 text-[#92400E]">
                        {included ? (
                          <Check
                            className="h-4 w-4 shrink-0 text-[#065F46]"
                            aria-hidden
                          />
                        ) : (
                          <X
                            className="h-4 w-4 shrink-0 text-[#92400E]"
                            aria-hidden
                          />
                        )}
                        <span className="sr-only">
                          {included
                            ? t('pricing.comparisonIncluded')
                            : t('pricing.comparisonNotIncluded')}
                        </span>
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
