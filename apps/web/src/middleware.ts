import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { getT } from '@/lib/i18n/translate'
import { isFeatureEnabled } from '@/lib/feature-flags/server'
import {
  clearSupabaseAuthCookies,
  LOGIN_PATH,
  readSessionIdFromClient,
  SESSION_REPLACED_REASON,
  shouldExemptFromSessionCheck,
} from '@/lib/auth/single-session'

const t = getT('Api')

export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: { secure: process.env.NODE_ENV === 'production' },
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()

  // getUser() transparently refreshes an expired access token, which
  // ROTATES the refresh token and writes the new cookies onto
  // `supabaseResponse` via setAll() above. Any response we return in
  // place of `supabaseResponse` (every redirect / JSON branch below)
  // is a fresh object that does NOT carry those Set-Cookie headers, so
  // the rotated token never reaches the browser. The next request then
  // replays the old, now-consumed refresh token, the refresh fails, and
  // the session wedges — the user gets a broken reload after idling and
  // can only recover by manually clearing cookies (issue #288). Copy the
  // refreshed cookies onto whatever response we hand back to fix that.
  const withRefreshedCookies = <T extends NextResponse>(response: T): T => {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      response.cookies.set(cookie)
    })
    return response
  }

  // Single active session per user (migration 108). Runs before the
  // auth-page redirects below so a replaced session on /login is sent
  // to /login?reason=session_replaced instead of bouncing to /dashboard
  // (and back) in a loop. Exempt callback/activate/logout paths to avoid
  // deadlocks while replacing a session. DB/network errors fail open:
  // availability wins over eviction, and only an error code is logged.
  if (
    user &&
    !shouldExemptFromSessionCheck(request.nextUrl.pathname) &&
    // Account context is not available in middleware without an extra
    // profile lookup; user-targeted rules still apply by userId.
    (await isFeatureEnabled('single_session_enforced', {
      userId: user.id,
    }))
  ) {
    const sessionId = await readSessionIdFromClient(supabase)
    if (sessionId) {
      const { data, error } = await supabase.rpc('ensure_active_session')
      if (error) {
        console.warn('[middleware] session check failed; allowing request', {
          code: error.code ?? null,
        })
      } else if (typeof data === 'string' && data.toLowerCase() !== sessionId) {
        if (request.nextUrl.pathname.startsWith('/api/')) {
          const response = NextResponse.json(
            { error: t('common.sessionReplaced'), code: SESSION_REPLACED_REASON },
            { status: 401 }
          )
          // Never carry rotated cookies for an evicted session; clear
          // all Supabase auth cookies from the incoming request instead.
          clearSupabaseAuthCookies(request, response)
          return response
        }
        const url = request.nextUrl.clone()
        url.pathname = LOGIN_PATH
        url.search = ''
        url.searchParams.set('reason', SESSION_REPLACED_REASON)
        const response = NextResponse.redirect(url)
        clearSupabaseAuthCookies(request, response)
        return response
      }
    }
  }

  // Auth pages - redirect to dashboard if already logged in.
  // Exception: when an invite token is in the query string we
  // send the already-signed-in user to /join/<token> instead so
  // they can accept the invitation in one click. Without this,
  // a forwarded invite link to someone who's already signed in
  // would silently drop them on /dashboard.
  if (user && (
    request.nextUrl.pathname === '/login' ||
    request.nextUrl.pathname === '/signup' ||
    request.nextUrl.pathname === '/forgot-password'
  )) {
    const url = request.nextUrl.clone()
    const inviteToken = request.nextUrl.searchParams.get('invite')
    if (
      inviteToken &&
      (request.nextUrl.pathname === '/login' ||
        request.nextUrl.pathname === '/signup')
    ) {
      url.pathname = `/join/${encodeURIComponent(inviteToken)}`
      url.search = ''
    } else {
      url.pathname = '/dashboard'
      url.search = ''
    }
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  // Protected pages - redirect to login if not authenticated
  // Every top-level route under src/app/(dashboard)/ belongs here —
  // middleware.test.ts reads that directory and fails on a missing one.
  const protectedPaths = ['/dashboard', '/inbox', '/agenda', '/documentos', '/facturacion', '/pagos', '/contacts', '/pipelines', '/broadcasts', '/automations', '/flows', '/agents', '/notifications', '/settings', '/onboarding']
  if (!user && protectedPaths.some(path => request.nextUrl.pathname.startsWith(path))) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  // API routes that need auth (not webhooks)
  if (!user && request.nextUrl.pathname.startsWith('/api/whatsapp/') &&
      !request.nextUrl.pathname.includes('/webhook')) {
    return withRefreshedCookies(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    )
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
