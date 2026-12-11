// ============================================================
// Locale soportados + default — fuente única de verdad.
//
// chatteo es Colombia-first y la regla dura del proyecto es "UI y
// copy en español": el default es 'es', no 'en'. El override por
// NEXT_PUBLIC_APP_LOCALE sigue valiendo para el resto del catálogo.
//
// Los tres puntos que resuelven locale importan de acá para que el
// default no pueda derivar:
//   1. next.config.ts        — alias de build @app-messages
//   2. src/i18n/request.ts   — next-intl runtime (getRequestConfig)
//   3. src/lib/i18n/translate.ts — getT fuera de React
// ============================================================

export const SUPPORTED_LOCALES = ['en', 'pt', 'es', 'ko'] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** Default del proyecto: español (Colombia-first). */
export const DEFAULT_LOCALE: SupportedLocale = 'es';

/**
 * Env → locale válido. Desconocido/ausente cae a DEFAULT_LOCALE.
 * Estricto a propósito: no lowercasea ni recorta variantes BCP-47
 * ('ES' o 'es-ES' no existen como catálogo y caen al default).
 */
export function resolveLocale(
  requested: string | undefined | null
): SupportedLocale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(requested ?? '')
    ? (requested as SupportedLocale)
    : DEFAULT_LOCALE;
}
