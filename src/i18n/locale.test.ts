// ============================================================
// resolveLocale — el default de chatteo es ESPAÑOL (Colombia-first,
// regla dura "UI y copy en español"). El override por env sigue
// valiendo para en/pt/ko; cualquier valor desconocido o ausente
// cae a 'es', no a 'en'.
//
// Este default lo consumen los tres puntos donde se resuelve el
// locale: next.config.ts (alias de build @app-messages),
// src/i18n/request.ts (next-intl runtime) y src/lib/i18n/translate.ts
// (getT fuera de React). Los tres importan este módulo para que el
// default no pueda derivar en uno de ellos.
// ============================================================
import { describe, expect, it } from 'vitest';

import { DEFAULT_LOCALE, SUPPORTED_LOCALES, resolveLocale } from './locale';

describe('resolveLocale', () => {
  it('el default es español', () => {
    expect(DEFAULT_LOCALE).toBe('es');
    expect(SUPPORTED_LOCALES).toContain('es');
  });

  it('sin env (undefined o vacío) cae a es', () => {
    expect(resolveLocale(undefined)).toBe('es');
    expect(resolveLocale('')).toBe('es');
  });

  it.each(['en', 'pt', 'es', 'ko'] as const)(
    'override por env: %s pasa tal cual',
    (locale) => {
      expect(resolveLocale(locale)).toBe(locale);
    }
  );

  it.each(['fr', 'ES', 'es-ES', 'english'])(
    'valor desconocido "%s" cae a es',
    (value) => {
      expect(resolveLocale(value)).toBe('es');
    }
  );
});
