// Next.js 16 Proxy (formerly middleware): protects every admin route
// except /login and /api/auth/*.
//
// Flow per protected request:
//   1. Refresh/validate the Supabase Auth session with getUser().
//   2. Look up platform_admins by user id through the service role.
//   3. Missing session -> /login (API: 401).
//      Authenticated non-platform-admin -> /login?reason=not_admin (API: 403).
//      Lookup failure -> /login?reason=unavailable (API: 503); fail closed.
//
// Refreshed Supabase cookies are copied onto redirect/error responses so a
// rotated refresh token is never lost (same fix as apps/web middleware).

import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { getPlatformAdminRow } from '@/lib/admin/db';

function isPublicPath(pathname: string): boolean {
  return pathname === '/login' || pathname.startsWith('/api/auth/');
}

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? '',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ?? '',
    {
      cookieOptions: { secure: process.env.NODE_ENV === 'production' },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  const withRefreshedCookies = <T extends NextResponse>(response: T): T => {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      response.cookies.set(cookie);
    });
    return response;
  };

  const isApi = pathname.startsWith('/api/');
  const loginRedirect = (reason: 'not_admin' | 'unavailable'): NextResponse => {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    url.searchParams.set('reason', reason);
    return withRefreshedCookies(NextResponse.redirect(url));
  };

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    if (isApi) {
      return withRefreshedCookies(
        NextResponse.json({ error: 'unauthenticated' }, { status: 401 })
      );
    }
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    return withRefreshedCookies(NextResponse.redirect(url));
  }

  const lookup = await getPlatformAdminRow(user.id);
  if (!lookup.ok) {
    console.error(
      '[admin-proxy] role lookup failed',
      JSON.stringify({ code: lookup.code })
    );
    if (isApi) {
      return withRefreshedCookies(
        NextResponse.json({ error: 'unavailable' }, { status: 503 })
      );
    }
    return loginRedirect('unavailable');
  }
  if (!lookup.data) {
    if (isApi) {
      return withRefreshedCookies(
        NextResponse.json({ error: 'not_admin' }, { status: 403 })
      );
    }
    return loginRedirect('not_admin');
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    '/((?!_next/|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
