/**
 * MarketingShell — el chrome público del landing (header + footer),
 * renderizado por el layout raíz en TODAS las páginas (/, /pricing,
 * las legales, /gracias, 404).
 *
 * Verifica: enlaces legales del footer, CTA consistentes a
 * /signup?plan=free, aria-current en /pricing, targets táctiles y
 * nowrap del header móvil.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '@app-messages';
import { appUrl } from '@/lib/app-url';

const nav = vi.hoisted(() => ({ pathname: '/' }));

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
}));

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
const navCopy = enMessages.Marketing.nav;
const legal = enMessages.Legal.common;

async function renderShell(): Promise<string> {
  return renderToStaticMarkup(await MarketingShell({ children: null }));
}

afterEach(() => {
  nav.pathname = '/';
});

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

  it('unifica CTA de header/footer a /signup?plan=free', async () => {
    const html = await renderShell();
    expect(html).toContain(`href="${appUrl('/signup?plan=free')}"`);
    expect(html.split(`href="${appUrl('/signup?plan=free')}"`)).toHaveLength(3);
    expect(html).toContain(navCopy.cta);
    expect(html).toContain(footer.signup);
  });

  it('marca aria-current="page" en Precios solo cuando el pathname es /pricing', async () => {
    const homeHtml = await renderShell();
    expect(homeHtml).not.toContain('aria-current="page"');

    nav.pathname = '/pricing';
    const pricingHtml = await renderShell();
    expect(pricingHtml).toContain('aria-current="page"');
    expect(pricingHtml).toMatch(
      /<a[^>]*aria-current="page"[^>]*href="\/pricing"/
    );
    // Solo el link del header lleva aria-current, no el del footer.
    expect(pricingHtml.split('aria-current="page"')).toHaveLength(2);
  });

  it('header móvil usa nowrap y targets de 44px (min-h-11)', async () => {
    const html = await renderShell();
    const header = html.slice(0, html.indexOf('</header>'));
    expect(header).toContain('whitespace-nowrap');
    expect(header).toContain('min-h-11');
    expect(header).toContain('flex-nowrap');
  });
});
