// ============================================================
// canonicalUrl — absolutiza rutas contra NEXT_PUBLIC_SITE_URL.
// Port de landing/lib/marketing/seo.test.ts (mismo contrato): sin
// env devuelve null, es preferible no emitir canonical/og:url a
// emitir uno inventado. Se testea con env stubbeada.
// ============================================================
import { afterEach, describe, expect, it, vi } from 'vitest';

import { canonicalUrl } from './site-url';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('canonicalUrl', () => {
  it('absolutiza contra NEXT_PUBLIC_SITE_URL (con o sin trailing slash)', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co');
    expect(canonicalUrl('/gracias')).toBe('https://chatteo.co/gracias');
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co/');
    expect(canonicalUrl('/gracias')).toBe('https://chatteo.co/gracias');
  });

  it('la raíz canonicaliza a la URL base sin doble slash', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chatteo.co');
    expect(canonicalUrl('/')).toBe('https://chatteo.co/');
  });

  it('sin env (o vacío) devuelve null', () => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', '');
    expect(canonicalUrl('/gracias')).toBeNull();
    vi.unstubAllEnvs();
    delete process.env.NEXT_PUBLIC_SITE_URL;
    expect(canonicalUrl('/gracias')).toBeNull();
  });
});
