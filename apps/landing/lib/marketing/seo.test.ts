// ============================================================
// canonicalUrl — absolutiza rutas para canonical/openGraph.url con
// NEXT_PUBLIC_SITE_URL. Sin env devuelve null: es preferible no
// emitir canonical/og:url a emitir uno inventado (Google ignora
// canonicals relativos a dominios equivocados y un og:url falso
// rompe el share). Se testea con env stubbeada.
// ============================================================
import { afterEach, describe, expect, it, vi } from 'vitest';

import { canonicalUrl } from './seo';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('canonicalUrl', () => {
  it('absolutiza contra NEXT_PUBLIC_SITE_URL (con o sin trailing slash)', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co');
    expect(canonicalUrl('/pricing')).toBe('https://chatteo.co/pricing');
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co/');
    expect(canonicalUrl('/pricing')).toBe('https://chatteo.co/pricing');
  });

  it('la raíz canonicaliza a la URL base sin doble slash', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co');
    expect(canonicalUrl('/')).toBe('https://chatteo.co/');
  });

  it('sin env (o vacío) devuelve null', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    expect(canonicalUrl('/pricing')).toBeNull();
    vi.unstubAllEnvs();
    delete process.env.NEXT_PUBLIC_SITE_URL;
    expect(canonicalUrl('/pricing')).toBeNull();
  });
});
