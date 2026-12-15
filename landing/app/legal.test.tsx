/**
 * Páginas legales públicas (/privacidad, /terminos, /eliminacion-datos):
 * metadata indexable con canonical, copy traducido y enlaces cruzados
 * entre los tres documentos.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('renderiza los términos del servicio con los enlaces cruzados', async () => {
    const html = renderToStaticMarkup(await TerminosPage());
    expect(html).toContain('<h1');
    expect(html).toContain(enMessages.Legal.terms.title);
    expect(html).toContain(enMessages.Legal.common.updated);
    expect(html).toContain(enMessages.Legal.terms.sections.payments.title);
    expect(html).toContain('href="/privacidad"');
    expect(html).toContain('href="/eliminacion-datos"');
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
});
