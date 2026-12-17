// Shared gate for admin form POST route handlers:
//   1. same-origin CSRF check (fail closed)
//   2. Supabase session + platform_admins lookup
//   3. permission check
//   4. execute mutation (which validates and audits) and redirect 303
//      back to the page with a safe notice/error code.

import { NextResponse } from 'next/server';
import { getAdminAuth, type AdminIdentity } from '@/lib/auth/guard';
import type { MutationOutcome } from '@/lib/admin/types';
import { isSameOriginRequest, requestPublicOrigin } from './same-origin';

export type AdminFormPath = string | ((form: FormData) => string);

export interface AdminFormRouteOptions {
  /**
   * Page to redirect back to (e.g. /flags or /admins). Static by default;
   * routes that redirect to a row may pass a callback resolved from the
   * parsed FormData once. Always validated by safeAdminPath.
   */
  path: AdminFormPath;
  /** Safe destination used when a path callback cannot be resolved. */
  fallbackPath?: string;
  authorize: (actor: AdminIdentity) => boolean;
  execute: (actor: AdminIdentity, form: FormData) => Promise<MutationOutcome>;
}

const SAFE_ADMIN_PATH_RE = /^\/[A-Za-z0-9\-._~%/]*$/;

/**
 * Restrict redirect targets to same-origin absolute paths without query,
 * fragments, backslashes, control characters or protocol-relative forms.
 */
export function safeAdminPath(value: string, fallback = '/'): string {
  const raw = value.trim();
  if (!raw.startsWith('/') || raw.startsWith('//')) return fallback;
  if (!SAFE_ADMIN_PATH_RE.test(raw)) return fallback;
  const segments = raw.split('/');
  if (segments.includes('..') || segments.includes('.')) return fallback;
  try {
    const url = new URL(raw, 'https://admin.invalid');
    if (url.origin !== 'https://admin.invalid') return fallback;
    return url.pathname;
  } catch {
    return fallback;
  }
}

function sanitizeCode(value: string): string {
  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9_]{1,64}$/.test(normalized) ? normalized : 'unexpected';
}

function resolvePath(options: AdminFormRouteOptions, form: FormData | null) {
  const fallback = safeAdminPath(options.fallbackPath ?? '/', '/');
  if (typeof options.path === 'string') {
    return safeAdminPath(options.path, fallback);
  }
  if (!form) return fallback;
  try {
    return safeAdminPath(options.path(form), fallback);
  } catch {
    return fallback;
  }
}

function redirectWithCode(
  request: Request,
  path: string,
  key: 'notice' | 'error',
  code: string
): NextResponse {
  const origin = requestPublicOrigin(request, {
    canonicalOrigin: process.env.NEXT_PUBLIC_ADMIN_URL,
  });
  const url = new URL(path, origin);
  url.search = '';
  url.searchParams.set(key, sanitizeCode(code));
  return NextResponse.redirect(url, 303);
}

export async function runAdminFormAction(
  request: Request,
  options: AdminFormRouteOptions
): Promise<NextResponse> {
  if (request.method !== 'POST') {
    return NextResponse.json(
      { error: 'method_not_allowed' },
      { status: 405, headers: { Allow: 'POST' } }
    );
  }

  if (
    !isSameOriginRequest(request, {
      allowedOrigins: [process.env.NEXT_PUBLIC_ADMIN_URL],
    })
  ) {
    return NextResponse.json({ error: 'forbidden_origin' }, { status: 403 });
  }

  const auth = await getAdminAuth();
  if (auth.status === 'unauthenticated') {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (auth.status === 'not_admin') {
    return NextResponse.json({ error: 'not_admin' }, { status: 403 });
  }
  if (auth.status === 'error') {
    return NextResponse.json({ error: 'unavailable' }, { status: 503 });
  }
  if (!options.authorize(auth.admin)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return redirectWithCode(
      request,
      resolvePath(options, null),
      'error',
      'invalid_form'
    );
  }

  const path = resolvePath(options, form);
  try {
    const outcome = await options.execute(auth.admin, form);
    if (outcome.ok) {
      return redirectWithCode(
        request,
        path,
        'notice',
        outcome.notice ?? 'saved'
      );
    }
    return redirectWithCode(request, path, 'error', outcome.error);
  } catch (err) {
    console.error(
      '[admin-route] action failed',
      JSON.stringify({
        path,
        code: err instanceof Error ? err.name : 'exception',
      })
    );
    return redirectWithCode(request, path, 'error', 'unexpected');
  }
}
