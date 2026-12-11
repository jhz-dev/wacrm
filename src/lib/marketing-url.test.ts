// ============================================================
// MARKETING_URL — el link de marca del app apunta al landing
// público. Default https://chatteo.co; la env permite apuntar a
// otro dominio (staging/forks) sin tocar código.
// ============================================================
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('MARKETING_URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('sin env cae al default https://chatteo.co', async () => {
    vi.stubEnv('NEXT_PUBLIC_MARKETING_URL', '');
    const { MARKETING_URL, DEFAULT_MARKETING_URL } = await import(
      './marketing-url'
    );
    expect(MARKETING_URL).toBe('https://chatteo.co');
    expect(DEFAULT_MARKETING_URL).toBe('https://chatteo.co');
  });

  it('respeta NEXT_PUBLIC_MARKETING_URL y recorta trailing slash', async () => {
    vi.stubEnv('NEXT_PUBLIC_MARKETING_URL', 'https://staging.chatteo.co/');
    const { MARKETING_URL } = await import('./marketing-url');
    expect(MARKETING_URL).toBe('https://staging.chatteo.co');
  });
});
