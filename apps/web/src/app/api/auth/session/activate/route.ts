// ============================================================
// POST /api/auth/session/activate — record the caller's current
// Supabase session as their one active session (migration 108).
//
// Identity and session_id are derived server-side from the user's
// JWT (auth.uid() / auth.jwt() inside activate_user_session()). The
// request body is ignored, so a caller can never target another user.
// Runs regardless of single_session_enforced (DB flag) so turning enforcement
// on later does not break already-logged-in sessions; only the
// middleware blocks older sessions.
// ============================================================

import { createClient } from '@/lib/supabase/server';
import { getT } from '@/lib/i18n/translate';
import {
  isSameOriginRequest,
  readSessionIdFromClient,
} from '@/lib/auth/single-session';

export const dynamic = 'force-dynamic';

const t = getT('Api');

function json(
  body: Record<string, unknown>,
  status: number,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return json({ error: 'forbidden_origin' }, 403);
  }

  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return json({ error: t('common.unauthorized') }, 401);
  }

  const sessionId = await readSessionIdFromClient(supabase);
  if (!sessionId) {
    return json({ error: 'no_session_id' }, 422);
  }

  const { error } = await supabase.rpc('activate_user_session');
  if (error) {
    console.warn('[POST /api/auth/session/activate] activate failed', {
      code: error.code ?? null,
    });
    return json({ error: 'activate_failed' }, 503);
  }

  return json({ ok: true }, 200);
}
