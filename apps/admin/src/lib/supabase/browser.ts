import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';

// Singleton browser client for the login form. Host-only cookies on the
// admin host — the admin session is independent from app.chatteo.co.
let browserClient: SupabaseClient | undefined;

export function createClient(): SupabaseClient {
  if (browserClient) return browserClient;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) throw new Error('admin_supabase_not_configured');
  browserClient = createBrowserClient(url, anonKey, {
    cookieOptions: { secure: process.env.NODE_ENV === 'production' },
  });
  return browserClient;
}
