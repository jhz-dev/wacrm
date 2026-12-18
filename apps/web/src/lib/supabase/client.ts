import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined

export function createClient() {
  if (browserClient) return browserClient

  browserClient = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      // Supabase SSR cookies stay JS-readable (httpOnly: false) so the
      // browser can refresh the session, but they must never travel over
      // plain HTTP in production. Local dev runs on http://localhost.
      cookieOptions: { secure: process.env.NODE_ENV === 'production' },
    }
  )

  return browserClient
}
