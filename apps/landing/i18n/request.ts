import { getRequestConfig } from 'next-intl/server';

import { DEFAULT_LOCALE, resolveLocale } from './locale';

// next-intl request mínimo del landing: mismo patrón que el app
// (src/i18n/request.ts), pero sobre el subconjunto de mensajes de
// landing/messages/*.json (solo Marketing + Collections.thanks).
// Con `output: "export"` esto se resuelve en BUILD time.
export default getRequestConfig(async () => {
  const locale = resolveLocale(process.env.NEXT_PUBLIC_APP_LOCALE);

  let messages;
  try {
    messages = (await import(`../messages/${locale}.json`)).default;
  } catch {
    // Fallback to the default catalogue if a supported dictionary is
    // unavailable.
    messages = (await import(`../messages/${DEFAULT_LOCALE}.json`)).default;
  }

  return {
    locale,
    messages,
  };
});
