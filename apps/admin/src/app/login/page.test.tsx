import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/guard', () => ({
  getAdminAuth: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

vi.mock('@/components/login-form', async () => {
  const { createElement } = await import('react');
  return {
    LoginForm: ({ reason }: { reason: string | null }) =>
      createElement('div', { 'data-reason': reason ?? 'none' }),
  };
});

import { getAdminAuth } from '@/lib/auth/guard';
import LoginPage from './page';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('login page', () => {
  it('redirects already-authorized platform admins to /', async () => {
    vi.mocked(getAdminAuth).mockResolvedValue({
      status: 'ok',
      admin: {
        userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        email: 'admin@example.com',
        role: 'superadmin',
      },
    });
    await expect(
      LoginPage({ searchParams: Promise.resolve({}) })
    ).rejects.toThrow('NEXT_REDIRECT:/');
  });

  it('renders the login form without a banner for anonymous visitors', async () => {
    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'unauthenticated' });
    const html = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({}) })
    );
    expect(html).toContain('data-reason="none"');
  });

  it('passes the not_admin reason from the query or auth state', async () => {
    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'unauthenticated' });
    const byQuery = renderToStaticMarkup(
      await LoginPage({
        searchParams: Promise.resolve({ reason: 'not_admin' }),
      })
    );
    expect(byQuery).toContain('data-reason="not_admin"');

    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'not_admin' });
    const byState = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({}) })
    );
    expect(byState).toContain('data-reason="not_admin"');
  });

  it('passes unavailable for auth errors or explicit query', async () => {
    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'error' });
    const byState = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({}) })
    );
    expect(byState).toContain('data-reason="unavailable"');

    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'unauthenticated' });
    const byQuery = renderToStaticMarkup(
      await LoginPage({
        searchParams: Promise.resolve({ reason: ['unavailable'] }),
      })
    );
    expect(byQuery).toContain('data-reason="unavailable"');
  });
});
