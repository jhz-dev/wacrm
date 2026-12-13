// ============================================================
// Locales soportados + default — copia del src/i18n/locale.ts del
// app (el landing es un workspace independiente y la duplicación
// v1 es deliberada; ver landing/README.md).
//
// chatteo es Colombia-first y la regla dura del proyecto es "UI y
// copy en español": el default es 'es', no 'en'. El override por
// NEXT_PUBLIC_APP_LOCALE sigue valiendo para todo el catálogo.
//
// En el landing este valor se resuelve en BUILD time (static
// export): cambiar el idioma del sitio implica rebuild.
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
