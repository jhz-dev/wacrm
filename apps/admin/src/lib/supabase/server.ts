import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

function requireEnv(
  name: 'NEXT_PUBLIC_SUPABASE_URL' | 'NEXT_PUBLIC_SUPABASE_ANON_KEY'
): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing_${name}`);
  return value;
}

/**
 * Cookie-based Supabase client for Server Components, route handlers and
 * the proxy helper. Uses the anon key plus the admin host's own auth
 * cookies; authorization always comes from platform_admins via the
 * service-role lookup, never from tenant roles.
 */
export async function createClient() {
  const cookieStore = await cookies();
  return createServerClient(
    requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    {
      cookieOptions: { secure: process.env.NODE_ENV === 'production' },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Called from a Server Component: cookies are read-only there.
            // The proxy refreshes the session cookies on every request.
          }
        },
      },
    }
  );
}
