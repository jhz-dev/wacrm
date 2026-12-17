/**
 * Páginas legales públicas (/privacidad, /terminos, /eliminacion-datos):
 * metadata indexable con canonical, copy traducido y enlaces cruzados
 * entre los tres documentos.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import enMessages from '@app-messages';

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

import PrivacidadPage, { generateMetadata as privacyMetadata } from './privacidad/page';
import TerminosPage, { generateMetadata as termsMetadata } from './terminos/page';
import EliminacionDatosPage, { generateMetadata as deletionMetadata } from './eliminacion-datos/page';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('páginas legales públicas', () => {
  it('genera metadata con título, descripción y canonical', async () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co');

    const privacy = await privacyMetadata();
    expect((privacy.title as { absolute: string }).absolute).toBe(
      enMessages.Legal.privacy.meta.title,
    );
    expect(privacy.description).toBe(enMessages.Legal.privacy.meta.description);
    expect(privacy.alternates?.canonical).toBe('https://chatteo.co/privacidad');
    expect(privacy.robots).toBeUndefined();

    const terms = await termsMetadata();
    expect((terms.title as { absolute: string }).absolute).toBe(
      enMessages.Legal.terms.meta.title,
    );
    expect(terms.description).toBe(enMessages.Legal.terms.meta.description);
    expect(terms.alternates?.canonical).toBe('https://chatteo.co/terminos');

    const deletion = await deletionMetadata();
    expect((deletion.title as { absolute: string }).absolute).toBe(
      enMessages.Legal.deletion.meta.title,
    );
    expect(deletion.description).toBe(
      enMessages.Legal.deletion.meta.description,
    );
    expect(deletion.alternates?.canonical).toBe(
      'https://chatteo.co/eliminacion-datos',
    );
  });

  it('renderiza la política de privacidad con fecha y enlace a eliminación', async () => {
    const html = renderToStaticMarkup(await PrivacidadPage());
    expect(html).toContain('<h1');
    expect(html).toContain(enMessages.Legal.privacy.title);
    expect(html).toContain(enMessages.Legal.common.updated);
    expect(html).toContain(enMessages.Legal.privacy.sections.responsible.title);
    expect(html).toContain('jonathan.udem@gmail.com');
    expect(html).toContain('href="/eliminacion-datos"');
    expect(html).toContain('href="/terminos"');
  });

  it('lista proveedores de infraestructura, IA y modo BYOK en privacidad', async () => {
    const html = renderToStaticMarkup(await PrivacidadPage());
    const items = enMessages.Legal.privacy.sections.processors.items;
    for (const key of [
      'supabase',
      'render',
      'cloudflare',
      'resend',
      'wompi',
      'meta',
      'openrouter',
      'mistral',
      'openai',
      'ai',
    ] as const) {
      expect(html, `privacy processor ${key}`).toContain(items[key]);
    }
    expect(html).toContain('zero data retention (ZDR)');
    expect(html).toContain('processed outside Colombia');
    expect(html).toContain(enMessages.Legal.privacy.sections.rights.title);
  });

  it('renderiza los términos del servicio con los enlaces cruzados', async () => {
    const html = renderToStaticMarkup(await TerminosPage());
    expect(html).toContain('<h1');
    expect(html).toContain(enMessages.Legal.terms.title);
    expect(html).toContain(enMessages.Legal.common.updated);
    expect(html).toContain(enMessages.Legal.terms.sections.payments.title);
    expect(html).toContain(enMessages.Legal.terms.sections.ai.title);
    expect(html).toContain(
      'currently including OpenRouter, Mistral AI and OpenAI',
    );
    expect(html).toContain('not guaranteed');
    expect(html).toContain('href="/privacidad"');
    expect(html).toContain('href="/eliminacion-datos"');
  });

  it('los términos explican IVA (art. 476 num. 21 ET), pago anual 11+1 y trial sin cobro automático', async () => {
    const html = renderToStaticMarkup(await TerminosPage());
    const body = enMessages.Legal.terms.sections.payments.body;
    expect(body).toContain('article 476, numeral 21');
    expect(body).toContain('VAT does not apply');
    expect(body).toContain('11 months plus the 12th month free');
    expect(body).toContain('no automatic charge');
    expect(body).toContain('15 days on Starter and 20 days on Pro and Business');
    expect(body).toContain('renew every year until you cancel');
    expect(html).toContain('article 476, numeral 21');
    expect(html).toContain('VAT does not apply');
    expect(html).toContain('11 months plus the 12th month free');
    expect(html).toContain('no automatic charge');
  });

  it('renderiza la página de eliminación de datos con el correo y Meta', async () => {
    const html = renderToStaticMarkup(await EliminacionDatosPage());
    expect(html).toContain('<h1');
    expect(html).toContain(enMessages.Legal.deletion.title);
    expect(html).toContain(enMessages.Legal.common.updated);
    expect(html).toContain('jonathan.udem@gmail.com');
    expect(html).toContain('WhatsApp');
    expect(html).toContain('href="/privacidad"');
    expect(html).toContain('href="/terminos"');
  });

  it('mantiene paridad exacta de claves Legal en es/en/pt/ko', () => {
    const locales = ['es', 'en', 'pt', 'ko'] as const;
    const loadLegalKeys = (locale: string): string[] => {
      const catalogue = JSON.parse(
        readFileSync(
          join(process.cwd(), 'messages', `${locale}.json`),
          'utf8',
        ),
      ) as { Legal: unknown };
      const keys: string[] = [];
      const walk = (node: unknown, path: string) => {
        if (node && typeof node === 'object' && !Array.isArray(node)) {
          for (const [key, value] of Object.entries(node)) {
            walk(value, path ? `${path}.${key}` : key);
          }
          return;
        }
        keys.push(path);
        expect(typeof node, `${locale} ${path}`).toBe('string');
        expect((node as string).trim().length, `${locale} ${path}`).toBeGreaterThan(0);
      };
      walk(catalogue.Legal, 'Legal');
      return keys.sort();
    };
    const sourceKeys = loadLegalKeys('en');
    for (const locale of locales.filter((l) => l !== 'en')) {
      expect(loadLegalKeys(locale), `${locale}.json Legal keys`).toEqual(
        sourceKeys,
      );
    }
  });
});
