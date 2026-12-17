// Server-side platform admin guard.
//
// Authorization is DB-backed: validate the Supabase Auth session with
// `getUser()` (never trust getSession in server code), then look up the
// user in `platform_admins` through the service-role client. Tenant roles
// from profiles/accounts are intentionally ignored.

import { redirect } from 'next/navigation';
import {
  parsePlatformAdminRole,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import { getPlatformAdminRow } from '@/lib/admin/db';
import { createClient } from '@/lib/supabase/server';

export interface AdminIdentity {
  userId: string;
  email: string | null;
  role: PlatformAdminRole;
}

export type AdminAuthResult =
  | { status: 'ok'; admin: AdminIdentity }
  | { status: 'unauthenticated' }
  | { status: 'not_admin' }
  | { status: 'error' };

function logAuthFailure(scope: string, code: string): void {
  console.error(`[admin-auth] ${scope} failed`, JSON.stringify({ code }));
}

export async function getAdminAuth(): Promise<AdminAuthResult> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();
    if (error || !user) return { status: 'unauthenticated' };

    const lookup = await getPlatformAdminRow(user.id);
    if (!lookup.ok) {
      logAuthFailure('role lookup', lookup.code);
      return { status: 'error' };
    }
    if (!lookup.data) return { status: 'not_admin' };

    const role = parsePlatformAdminRole(lookup.data.role);
    if (!role) return { status: 'not_admin' };

    return {
      status: 'ok',
      admin: {
        userId: user.id,
        email: typeof user.email === 'string' ? user.email : null,
        role,
      },
    };
  } catch (err) {
    logAuthFailure('session', err instanceof Error ? err.name : 'exception');
    return { status: 'error' };
  }
}

/** For protected server components/pages: redirects on missing/denied access. */
export async function requireAdminPage(): Promise<AdminIdentity> {
  const result = await getAdminAuth();
  if (result.status === 'ok') return result.admin;
  if (result.status === 'not_admin') redirect('/login?reason=not_admin');
  if (result.status === 'error') redirect('/login?reason=unavailable');
  redirect('/login');
}
