// ============================================================
// request.ts — el config de next-intl por request. Comportamiento
// clave de partrio: sin NEXT_PUBLIC_APP_LOCALE (o con valor
// desconocido) el locale runtime y el catálogo caen a ESPAÑOL, y el
// override por env sigue funcionando para en/pt/ko.
//
// getRequestConfig devuelve un callback invocable directamente, así
// que el test lo llama con y sin env stubbeada.
// ============================================================
import { afterEach, describe, expect, it, vi } from 'vitest';

import esMessages from '../../messages/es.json';
import koMessages from '../../messages/ko.json';

// `next-intl/server` solo se resuelve bajo la condición react-server
// (fuera de ella exporta stubs que lanzan). getRequestConfig es un
// wrapper pass-through del callback (ver su .d.ts), así que el mock lo
// reduce a identidad y el test ejercita nuestra lógica real: resolución
// de locale + carga del catálogo.
vi.mock('next-intl/server', () => ({
  getRequestConfig: (fn: unknown) => fn,
}));

const { default: createRequestConfig } = await import('./request');

async function resolveConfig() {
  return createRequestConfig({ requestLocale: Promise.resolve(undefined) });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('next-intl request config', () => {
  it('sin env devuelve locale es y el catálogo español', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', '');
    const config = await resolveConfig();
    expect(config.locale).toBe('es');
    expect(config.messages).toEqual(esMessages);
  });

  it('env desconocida cae a es (no a en)', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'fr');
    const config = await resolveConfig();
    expect(config.locale).toBe('es');
    expect(config.messages).toEqual(esMessages);
  });

  it('el override por env sigue valiendo (ko)', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'ko');
    const config = await resolveConfig();
    expect(config.locale).toBe('ko');
    expect(config.messages).toEqual(koMessages);
  });
});
