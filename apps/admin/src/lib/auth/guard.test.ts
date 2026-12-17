import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAdminRecord } from '@/lib/admin/types';

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}));

vi.mock('@/lib/admin/db', () => ({
  getPlatformAdminRow: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

import { getPlatformAdminRow } from '@/lib/admin/db';
import { createClient } from '@/lib/supabase/server';
import { getAdminAuth, requireAdminPage } from './guard';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function adminRow(role: PlatformAdminRecord['role']): PlatformAdminRecord {
  return {
    user_id: USER_ID,
    role,
    notes: null,
    created_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

function mockUser(
  user: { id: string; email?: string | null } | null,
  error: unknown = null
) {
  vi.mocked(createClient).mockResolvedValue({
    auth: { getUser: async () => ({ data: { user }, error }) },
  } as unknown as Awaited<ReturnType<typeof createClient>>);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getAdminAuth', () => {
  it('returns unauthenticated when there is no Supabase user', async () => {
    mockUser(null);
    expect(await getAdminAuth()).toEqual({ status: 'unauthenticated' });
    expect(getPlatformAdminRow).not.toHaveBeenCalled();
  });

  it('validates the session with getUser and looks up platform_admins', async () => {
    mockUser({ id: USER_ID, email: 'admin@example.com' });
    vi.mocked(getPlatformAdminRow).mockResolvedValue({
      ok: true,
      data: adminRow('superadmin'),
    });
    expect(await getAdminAuth()).toEqual({
      status: 'ok',
      admin: {
        userId: USER_ID,
        email: 'admin@example.com',
        role: 'superadmin',
      },
    });
    expect(getPlatformAdminRow).toHaveBeenCalledWith(USER_ID);
  });

  it('returns not_admin when the user has no platform_admins row', async () => {
    mockUser({ id: USER_ID, email: 'tenant@example.com' });
    vi.mocked(getPlatformAdminRow).mockResolvedValue({ ok: true, data: null });
    expect(await getAdminAuth()).toEqual({ status: 'not_admin' });
  });

  it('fails closed with error on DB lookup failure or thrown exception', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUser({ id: USER_ID, email: 'admin@example.com' });
    vi.mocked(getPlatformAdminRow).mockResolvedValue({
      ok: false,
      code: '08006',
    });
    expect(await getAdminAuth()).toEqual({ status: 'error' });

    vi.mocked(createClient).mockRejectedValue(new Error('no env'));
    expect(await getAdminAuth()).toEqual({ status: 'error' });
    errorSpy.mockRestore();
  });
});

describe('requireAdminPage', () => {
  it('returns the admin identity for valid admins', async () => {
    mockUser({ id: USER_ID, email: 'admin@example.com' });
    vi.mocked(getPlatformAdminRow).mockResolvedValue({
      ok: true,
      data: adminRow('support'),
    });
    await expect(requireAdminPage()).resolves.toEqual({
      userId: USER_ID,
      email: 'admin@example.com',
      role: 'support',
    });
  });

  it('redirects unauthenticated users to /login', async () => {
    mockUser(null);
    await expect(requireAdminPage()).rejects.toThrow('NEXT_REDIRECT:/login');
  });

  it('redirects authenticated non-admins to /login?reason=not_admin', async () => {
    mockUser({ id: USER_ID, email: 'tenant@example.com' });
    vi.mocked(getPlatformAdminRow).mockResolvedValue({ ok: true, data: null });
    await expect(requireAdminPage()).rejects.toThrow(
      'NEXT_REDIRECT:/login?reason=not_admin'
    );
  });

  it('redirects to unavailable on lookup failures', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUser({ id: USER_ID, email: 'admin@example.com' });
    vi.mocked(getPlatformAdminRow).mockResolvedValue({
      ok: false,
      code: '08006',
    });
    await expect(requireAdminPage()).rejects.toThrow(
      'NEXT_REDIRECT:/login?reason=unavailable'
    );
    errorSpy.mockRestore();
  });
});
