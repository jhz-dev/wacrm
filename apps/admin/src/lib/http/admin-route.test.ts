import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutationOutcome } from '@/lib/admin/types';

vi.mock('@/lib/auth/guard', () => ({
  getAdminAuth: vi.fn(),
}));

import { getAdminAuth } from '@/lib/auth/guard';
import { runAdminFormAction, safeAdminPath } from './admin-route';

const ACTOR = {
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  email: 'admin@example.com',
  role: 'superadmin' as const,
};

function makeRequest(
  url = 'https://admin.test/api/flags/update',
  headers: Record<string, string> = { origin: 'https://admin.test' },
  body = 'a=1'
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body,
  });
}

const execute = vi.fn<() => Promise<MutationOutcome>>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAdminAuth).mockResolvedValue({ status: 'ok', admin: ACTOR });
  execute.mockResolvedValue({ ok: true, notice: 'flag_updated' });
});

describe('runAdminFormAction', () => {
  it('rejects cross-origin and missing-origin requests before auth', async () => {
    const cross = await runAdminFormAction(
      makeRequest('https://admin.test/api/x', {
        origin: 'https://evil.example',
      }),
      { path: '/flags', authorize: () => true, execute }
    );
    expect(cross.status).toBe(403);
    expect(await cross.json()).toEqual({ error: 'forbidden_origin' });
    expect(getAdminAuth).not.toHaveBeenCalled();

    const missing = await runAdminFormAction(
      new Request('https://admin.test/api/x', { method: 'POST', body: 'a=1' }),
      { path: '/flags', authorize: () => true, execute }
    );
    expect(missing.status).toBe(403);
  });

  it('maps auth states to 401/403/503 JSON', async () => {
    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'unauthenticated' });
    let res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });

    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'not_admin' });
    res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not_admin' });

    vi.mocked(getAdminAuth).mockResolvedValue({ status: 'error' });
    res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable' });
  });

  it('enforces the route authorize callback', async () => {
    const res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => false,
      execute,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('redirects 303 with the notice code after a successful mutation', async () => {
    const res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags?notice=flag_updated'
    );
    expect(execute).toHaveBeenCalledWith(ACTOR, expect.any(FormData));
  });

  it('redirects using the forwarded public origin behind the Render proxy', async () => {
    const res = await runAdminFormAction(
      makeRequest('http://0.0.0.0:10000/api/flags/update', {
        host: '0.0.0.0:10000',
        'x-forwarded-host': 'admin.chatteo.co',
        'x-forwarded-proto': 'https',
        origin: 'https://admin.chatteo.co',
      }),
      {
        path: '/flags',
        authorize: () => true,
        execute,
      }
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.chatteo.co/flags?notice=flag_updated'
    );
  });

  it('redirects 303 with error codes for failed outcomes and invalid forms', async () => {
    execute.mockResolvedValue({ ok: false, error: 'last_superadmin' });
    let res = await runAdminFormAction(
      makeRequest('https://admin.test/api/admins/remove'),
      {
        path: '/admins',
        authorize: () => true,
        execute,
      }
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/admins?error=last_superadmin'
    );

    const invalidForm = new Request('https://admin.test/api/flags/update', {
      method: 'POST',
      headers: {
        origin: 'https://admin.test',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    res = await runAdminFormAction(invalidForm, {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags?error=invalid_form'
    );
  });

  it('catches unexpected errors, logs only the error name and redirects safely', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    execute.mockRejectedValue(new Error('secret detail'));
    const res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags?error=unexpected'
    );
    expect(errorSpy).toHaveBeenCalledWith(
      '[admin-route] action failed',
      JSON.stringify({ path: '/flags', code: 'Error' })
    );
    errorSpy.mockRestore();
  });

  it('sanitizes unsafe codes before writing the query string', async () => {
    execute.mockResolvedValue({
      ok: false,
      error: '<script>alert(1)</script>',
    });
    const res = await runAdminFormAction(makeRequest(), {
      path: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags?error=unexpected'
    );
  });

  it('returns 405 for non-POST requests', async () => {
    const res = await runAdminFormAction(
      new Request('https://admin.test/api/x'),
      {
        path: '/flags',
        authorize: () => true,
        execute,
      }
    );
    expect(res.status).toBe(405);
  });

  it('resolves a path callback from parsed FormData exactly once', async () => {
    const path = vi.fn(
      (form: FormData) => `/flags/${String(form.get('key') ?? '')}`
    );
    const res = await runAdminFormAction(
      makeRequest(
        'https://admin.test/api/flags/update',
        undefined,
        'key=scheduling_enabled'
      ),
      {
        path,
        fallbackPath: '/flags',
        authorize: () => true,
        execute,
      }
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags/scheduling_enabled?notice=flag_updated'
    );
    expect(path).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(ACTOR, expect.any(FormData));
  });

  it('falls back to a safe path when a callback returns an unsafe target', async () => {
    for (const unsafe of [
      '//evil.example/phish',
      'https://evil.example/phish',
      '/\\evil.example',
      '/flags?next=https://evil.example',
      '/flags/../admins',
    ]) {
      const res = await runAdminFormAction(makeRequest(), {
        path: () => unsafe,
        fallbackPath: '/flags',
        authorize: () => true,
        execute,
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(
        'https://admin.test/flags?notice=flag_updated'
      );
    }
  });

  it('uses the fallback path for invalid forms without invoking a path callback', async () => {
    const path = vi.fn(() => '/flags/scheduling_enabled');
    const invalidForm = new Request('https://admin.test/api/flags/update', {
      method: 'POST',
      headers: {
        origin: 'https://admin.test',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const res = await runAdminFormAction(invalidForm, {
      path,
      fallbackPath: '/flags',
      authorize: () => true,
      execute,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags?error=invalid_form'
    );
    expect(path).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not run a path callback before authorization passes', async () => {
    const path = vi.fn(() => '/flags/scheduling_enabled');
    const res = await runAdminFormAction(makeRequest(), {
      path,
      fallbackPath: '/flags',
      authorize: () => false,
      execute,
    });
    expect(res.status).toBe(403);
    expect(path).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('logs the resolved callback path on unexpected errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    execute.mockRejectedValue(new Error('secret detail'));
    const res = await runAdminFormAction(
      makeRequest(
        'https://admin.test/api/flags/update',
        undefined,
        'key=scheduling_enabled'
      ),
      {
        path: () => '/flags/scheduling_enabled',
        fallbackPath: '/flags',
        authorize: () => true,
        execute,
      }
    );
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags/scheduling_enabled?error=unexpected'
    );
    expect(errorSpy).toHaveBeenCalledWith(
      '[admin-route] action failed',
      JSON.stringify({ path: '/flags/scheduling_enabled', code: 'Error' })
    );
    errorSpy.mockRestore();
  });
});

describe('safeAdminPath', () => {
  it('keeps internal paths and rejects unsafe redirect targets', () => {
    expect(safeAdminPath('/flags/scheduling_enabled')).toBe(
      '/flags/scheduling_enabled'
    );
    expect(safeAdminPath('/overrides')).toBe('/overrides');
    expect(safeAdminPath('', '/flags')).toBe('/flags');
    expect(safeAdminPath('//evil.example/phish', '/flags')).toBe('/flags');
    expect(safeAdminPath('https://evil.example/phish', '/flags')).toBe(
      '/flags'
    );
    expect(safeAdminPath('/\\evil.example', '/flags')).toBe('/flags');
    expect(safeAdminPath('/flags?x=1', '/flags')).toBe('/flags');
    expect(safeAdminPath('/flags/../admins', '/flags')).toBe('/flags');
  });
});
