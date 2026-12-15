/**
 * MarketingShell — el chrome público del landing (header + footer),
 * renderizado por el layout raíz en TODAS las páginas (/, /pricing,
 * las legales, /gracias, 404).
 *
 * El footer debe exponer los tres documentos legales que Meta exige
 * (/privacidad, /terminos, /eliminacion-datos) con las etiquetas del
 * catálogo Legal.common — las mismas que usan las páginas legales
 * entre sí. next-intl/server se mockea igual que en legal.test.tsx y
 * gracias/page.test.tsx: getTranslations -> createTranslator sobre el
 * catálogo en (locale pinneado por vitest.config.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '@app-messages';

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: namespace as never,
    }),
}));

import { MarketingShell } from './marketing-shell';

const footer = enMessages.Marketing.footer;
const legal = enMessages.Legal.common;

async function renderShell(): Promise<string> {
  return renderToStaticMarkup(await MarketingShell({ children: null }));
}

describe('MarketingShell (chrome público)', () => {
  it('el footer enlaza los tres documentos legales con sus etiquetas', async () => {
    const html = await renderShell();
    expect(html).toContain('href="/privacidad"');
    expect(html).toContain('href="/terminos"');
    expect(html).toContain('href="/eliminacion-datos"');
    expect(html).toContain(legal.privacy);
    expect(html).toContain(legal.terms);
    expect(html).toContain(legal.deletion);
  });

  it('el footer conserva los enlaces existentes y la marca', async () => {
    const html = await renderShell();
    expect(html).toContain('href="/pricing"');
    expect(html).toContain(footer.login);
    expect(html).toContain(footer.signup);
    expect(html).toContain(footer.tagline);
    expect(html).toContain('id="main-content"');
  });
});