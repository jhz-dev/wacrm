import { getTranslations } from 'next-intl/server';
import { BadgeCheck, Banknote } from 'lucide-react';

// ============================================================
// Illustrative hero conversation mock — product evidence for the
// landing: how selling with Chatteo looks (AI replies, the payment
// link or bank transfer/Bre-B option lives in the chat, the customer
// sends the receipt and the business confirms the payment).
//
// Pure markup, no images or third-party marks: no #25D366 or
// WhatsApp logo, only the brand palette (#065F46, #92400E,
// #FFFBEB, #D97706). Values ($45.000, contact) are illustrative and
// the figcaption says so explicitly.
//
// Motion: one choreographed moment — messages enter staggered
// (opacity + translate + blur, exponential ease-out). With
// prefers-reduced-motion everything stays visible and static.
// ============================================================

// Choreography delays (seconds): customer asks, AI replies with the
// payment options, customer pays and sends the receipt, business
// confirms the payment after review.
const DELAYS = ['0.1s', '0.45s', '0.8s', '1.15s', '1.5s'] as const;

const MOTION_CSS = `
@keyframes chatteo-chat-in {
  from { opacity: 0; transform: translateY(10px); filter: blur(6px); }
  to { opacity: 1; transform: translateY(0); filter: blur(0); }
}
.chatteo-chat-step {
  opacity: 0;
  animation: chatteo-chat-in 0.6s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}
@media (prefers-reduced-motion: reduce) {
  .chatteo-chat-step { animation: none; opacity: 1; transform: none; filter: none; }
}
`;

export async function LandingChatMock() {
  const t = await getTranslations('Marketing');

  return (
    <figure aria-label={t('hero.mockLabel')} className="mx-auto w-full max-w-md">
      <style>{MOTION_CSS}</style>
      <div className="overflow-hidden rounded-2xl border border-[#065F46]/15 bg-[#FFFBEB] shadow-[0_24px_48px_-24px_rgba(6,95,70,0.45)]">
        <header className="flex items-center gap-3 bg-[#065F46] px-4 py-3">
          <span
            aria-hidden
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#FFFBEB]/15 text-sm font-bold text-[#FFFBEB]"
          >
            L
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-[#FFFBEB]">
              {t('hero.mockContact')}
            </p>
            <p className="flex items-center gap-1.5 text-xs text-[#FFFBEB]/75">
              <span
                aria-hidden
                className="h-1.5 w-1.5 rounded-full bg-[#D97706]"
              />
              {t('hero.mockStatus')}
            </p>
          </div>
        </header>

        <div className="flex flex-col gap-3 px-4 py-5">
          <p
            className="chatteo-chat-step self-start max-w-[85%] rounded-2xl rounded-bl-sm border border-[#065F46]/10 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-[#92400E]"
            style={{ animationDelay: DELAYS[0] }}
          >
            {t('hero.mockMsg1')}
          </p>

          <div
            className="chatteo-chat-step flex max-w-[90%] flex-col items-start self-end"
            style={{ animationDelay: DELAYS[1] }}
          >
            <p className="mb-1 text-xs font-medium text-[#92400E]">
              {t('hero.mockSender')}
            </p>
            <div className="rounded-2xl rounded-br-sm bg-[#065F46]/10 px-3.5 py-2.5 text-sm leading-relaxed text-[#065F46]">
              {t('hero.mockMsg2')}
              <span
                className="chatteo-chat-step mt-2.5 flex items-center gap-3 rounded-xl border border-[#065F46]/20 bg-[#FFFBEB] px-3 py-2.5"
                style={{ animationDelay: DELAYS[2] }}
              >
                <Banknote className="h-5 w-5 shrink-0 text-[#D97706]" aria-hidden />
                <span className="flex min-w-0 flex-col">
                  <span className="text-xs font-medium text-[#92400E]">
                    {t('hero.mockPayTitle')}
                  </span>
                  <span className="text-sm font-bold text-[#065F46]">
                    {t('hero.mockPayAmount')}
                  </span>
                </span>
              </span>
            </div>
          </div>

          <p
            className="chatteo-chat-step self-start max-w-[85%] rounded-2xl rounded-bl-sm border border-[#065F46]/10 bg-white px-3.5 py-2.5 text-sm leading-relaxed text-[#92400E]"
            style={{ animationDelay: DELAYS[3] }}
          >
            {t('hero.mockMsg3')}
          </p>

          <p
            className="chatteo-chat-step inline-flex items-center gap-1.5 self-center rounded-full bg-[#065F46] px-3 py-1 text-xs font-semibold text-[#FFFBEB]"
            style={{ animationDelay: DELAYS[4] }}
          >
            <BadgeCheck className="h-3.5 w-3.5 text-[#D97706]" aria-hidden />
            {t('hero.mockConfirmed')}
          </p>
        </div>
      </div>
      <figcaption className="mt-3 text-center text-xs text-[#92400E]">
        {t('hero.mockCaption')}
      </figcaption>
    </figure>
  );
}
