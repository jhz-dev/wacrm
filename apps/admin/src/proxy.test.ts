import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

let mockUser: { id: string; email?: string } | null = null;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];
let lookupResult: { ok: true; data: unknown } | { ok: false; code: string } = {
  ok: true,
  data: null,
};

vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: { cookies: { setAll: (c: typeof refreshedCookies) => void } }
  ) => ({
    auth: {
      getUser: async () => {
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        return { data: { user: mockUser } };
      },
    },
  }),
}));

vi.mock('@/lib/admin/db', () => ({
  getPlatformAdminRow: async () => lookupResult,
}));

const { proxy } = await import('./proxy');

function makeRequest(path: string): NextRequest {
  return new NextRequest(`https://admin.test${path}`);
}

beforeEach(() => {
  mockUser = null;
  refreshedCookies = [];
  lookupResult = { ok: true, data: null };
});

describe('admin proxy', () => {
  it('lets /login and /api/auth/* through without a session lookup', async () => {
    const login = await proxy(makeRequest('/login'));
    expect(login.status).toBe(200);
    expect(login.headers.get('location')).toBeNull();

    const logout = await proxy(makeRequest('/api/auth/logout'));
    expect(logout.status).toBe(200);
  });

  it('redirects unauthenticated page requests to /login', async () => {
    const res = await proxy(makeRequest('/flags'));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.pathname).toBe('/login');
    expect(location.search).toBe('');
  });

  it('returns 401 for unauthenticated API requests', async () => {
    const res = await proxy(makeRequest('/api/flags/update'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });
  });

  it('redirects authenticated non-admins to /login?reason=not_admin', async () => {
    mockUser = { id: 'user-1' };
    lookupResult = { ok: true, data: null };
    const res = await proxy(makeRequest('/flags'));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('reason')).toBe('not_admin');
  });

  it('returns 403 for authenticated non-admin API requests', async () => {
    mockUser = { id: 'user-1' };
    const res = await proxy(makeRequest('/api/flags/update'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not_admin' });
  });

  it('fails closed on lookup errors (page redirect / API 503)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUser = { id: 'user-1' };
    lookupResult = { ok: false, code: '08006' };

    const page = await proxy(makeRequest('/'));
    expect(page.status).toBe(307);
    expect(
      new URL(page.headers.get('location') ?? '').searchParams.get('reason')
    ).toBe('unavailable');

    const api = await proxy(makeRequest('/api/overrides/upsert'));
    expect(api.status).toBe(503);
    expect(await api.json()).toEqual({ error: 'unavailable' });
    errorSpy.mockRestore();
  });

  it('lets valid platform admins through', async () => {
    mockUser = { id: 'user-1', email: 'admin@example.com' };
    lookupResult = {
      ok: true,
      data: {
        user_id: 'user-1',
        role: 'superadmin',
        notes: null,
        created_by: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    };
    const res = await proxy(makeRequest('/flags'));
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('copies refreshed Supabase cookies onto redirect responses', async () => {
    mockUser = null;
    refreshedCookies = [
      { name: 'sb-admin-auth-token', value: 'rotated', options: { path: '/' } },
    ];
    const res = await proxy(makeRequest('/flags'));
    expect(res.status).toBe(307);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('sb-admin-auth-token=rotated');
  });
});
