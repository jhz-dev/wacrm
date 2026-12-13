import { getTranslations } from 'next-intl/server';

// ============================================================
// "Cómo funciona" de la landing — la secuencia que el visitante
// necesita para poder imaginarse usando chatteo: conectar el
// número, dejar que la IA responda y cobrar en el mismo chat.
//
// Los números 1-2-3 no son decoración: la secuencia ES la
// información (pasos en orden), por eso van visibles y en un <ol>.
// Sobre un tintado ámbar cálido (el mismo del badge de marca) para
// marcar el ritmo entre la sección de valor (crema) y la banda de
// CTA (esmeralda) sin enfriar la página.
// ============================================================

const STEPS = ['step1', 'step2', 'step3'] as const;

export async function LandingHowItWorks() {
  const t = await getTranslations('Marketing');

  return (
    <section className="bg-[#D97706]/10 px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto max-w-6xl">
        <h2 className="text-balance text-center text-2xl font-bold tracking-tight text-[#065F46] sm:text-3xl">
          {t('howItWorks.title')}
        </h2>
        <ol className="mt-12 grid gap-10 md:grid-cols-3 md:gap-8">
          {STEPS.map((step, index) => (
            <li key={step} className="flex items-start gap-4">
              <span
                aria-hidden
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#065F46] text-base font-bold text-[#FFFBEB]"
              >
                {index + 1}
              </span>
              <div>
                <h3 className="text-balance text-lg font-semibold text-[#065F46]">
                  {t(`howItWorks.${step}Title`)}
                </h3>
                <p className="mt-2 text-pretty text-sm leading-relaxed text-[#92400E]">
                  {t(`howItWorks.${step}Description`)}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
