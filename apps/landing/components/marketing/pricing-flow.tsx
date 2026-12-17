import { getTranslations } from 'next-intl/server';
import { Link2, MessageCircle, ShieldCheck, Sparkles } from 'lucide-react';

// ============================================================
// Compact product-flow strip near /pricing:
// WhatsApp message → AI replies with your information → payment link
// or bank transfer/Bre-B → receipt reviewed and payment confirmed.
// Server component, icons + localized copy in all 4 locales only.
// ============================================================

const STEPS = [
  { key: 'flow.step1', icon: MessageCircle },
  { key: 'flow.step2', icon: Sparkles },
  { key: 'flow.step3', icon: Link2 },
  { key: 'flow.step4', icon: ShieldCheck },
] as const;

export async function PricingFlow() {
  const t = await getTranslations('Marketing');

  return (
    <section
      aria-labelledby="pricing-flow-title"
      className="mt-10 rounded-2xl border border-[#065F46]/15 bg-[#FFFBEB] p-4 sm:p-5"
    >
      <h2
        id="pricing-flow-title"
        className="text-center text-sm font-semibold tracking-wide text-[#065F46] uppercase"
      >
        {t('pricing.flow.title')}
      </h2>
      <ol className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((step, index) => {
          const Icon = step.icon;
          return (
            <li
              key={step.key}
              className="flex items-center gap-3 rounded-xl border border-[#065F46]/10 bg-[#065F46]/5 px-3 py-2.5 text-sm text-[#92400E]"
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#065F46]/10 text-[#065F46]">
                <Icon className="h-4 w-4" aria-hidden />
              </span>
              <span className="flex items-baseline gap-1.5">
                <span className="text-xs font-bold text-[#065F46]">
                  {index + 1}
                </span>
                <span className="font-medium">{t(`pricing.${step.key}`)}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
