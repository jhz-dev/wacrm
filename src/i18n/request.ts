import { getRequestConfig } from 'next-intl/server';

import { DEFAULT_LOCALE, resolveLocale } from './locale';

export default getRequestConfig(async () => {
  // Keep the runtime locale in sync with the build-time catalogue alias.
  // An invalid value must not be returned alongside the default fallback:
  // next-intl uses the locale for formatting as well as dictionary lookup.
  // Default is 'es' — partrio is Colombia-first (src/i18n/locale.ts).
  const locale = resolveLocale(process.env.NEXT_PUBLIC_APP_LOCALE);

  let messages;
  try {
    messages = (await import(`../../messages/${locale}.json`)).default;
  } catch {
    // Fallback to the default catalogue if a supported dictionary is
    // unavailable.
    messages = (await import(`../../messages/${DEFAULT_LOCALE}.json`)).default;
  }

  return {
    locale,
    messages,
  };
});
