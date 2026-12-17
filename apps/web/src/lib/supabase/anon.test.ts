// ============================================================
// createAnonClient — cliente Supabase SIN cookies/sesión para las
// páginas públicas. El cliente SSR (supabase/server.ts) llama a
// cookies() y fuerza render dinámico por request; /pricing no
// necesita identidad: la RLS `plans_read_active` (061) no tiene
// cláusula TO, o sea que aplica también al rol anon, y no hay
// REVOKE de SELECT sobre plans. Sin env → null (la fuente de
// datos de pricing degrada al catálogo espejo).
// ============================================================
import { afterEach, describe, expect, it, vi } from 'vitest';

const createClientMock = vi.fn();

vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => createClientMock(...args),
}));

import { createAnonClient } from './anon';

afterEach(() => {
  vi.unstubAllEnvs();
  createClientMock.mockReset();
});

describe('createAnonClient', () => {
  it('sin env devuelve null y no crea cliente', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    expect(createAnonClient()).toBeNull();

    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    expect(createAnonClient()).toBeNull();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('con env crea un cliente anon sin persistencia de sesión', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key');
    createClientMock.mockReturnValue({ marker: 'client' });

    const client = createAnonClient();

    expect(client).toEqual({ marker: 'client' });
    expect(createClientMock).toHaveBeenCalledWith(
      'https://x.supabase.co',
      'anon-key',
      { auth: { persistSession: false, autoRefreshToken: false } }
    );
  });
});
