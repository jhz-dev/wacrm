// ============================================================
// appUrl — los cruces landing → app SIEMPRE absolutos. Sin env,
// default local http://localhost:3000 (dev sin .env funciona).
// ============================================================
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_APP_URL, appUrl } from './app-url';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('appUrl', () => {
  it('sin env (o vacía) cae al default local', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect(appUrl('/signup')).toBe(`${DEFAULT_APP_URL}/signup`);
    vi.unstubAllEnvs();
    delete process.env.NEXT_PUBLIC_APP_URL;
    expect(appUrl()).toBe('http://localhost:3000');
  });

  it('absolutiza contra NEXT_PUBLIC_APP_URL', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.chatteo.co');
    expect(appUrl('/login')).toBe('https://app.chatteo.co/login');
  });

  it('recorta trailing slash de la env y normaliza el path', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.chatteo.co/');
    expect(appUrl('/signup')).toBe('https://app.chatteo.co/signup');
    expect(appUrl('signup')).toBe('https://app.chatteo.co/signup');
    expect(appUrl()).toBe('https://app.chatteo.co');
  });
});
