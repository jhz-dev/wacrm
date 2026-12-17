import { NextResponse } from 'next/server';
import { isSameOriginRequest, requestPublicOrigin } from '@/lib/http/same-origin';
import { createClient } from '@/lib/supabase/server';

export async function POST(request: Request): Promise<NextResponse> {
  if (
    !isSameOriginRequest(request, {
      allowedOrigins: [process.env.NEXT_PUBLIC_ADMIN_URL],
    })
  ) {
    return NextResponse.json({ error: 'forbidden_origin' }, { status: 403 });
  }

  try {
    const supabase = await createClient();
    const { error } = await supabase.auth.signOut();
    if (error) {
      console.error(
        '[admin-logout] sign out failed',
        JSON.stringify({ code: error.code ?? null })
      );
    }
  } catch (err) {
    console.error(
      '[admin-logout] sign out failed',
      JSON.stringify({ code: err instanceof Error ? err.name : 'exception' })
    );
  }

  const origin = requestPublicOrigin(request, {
    canonicalOrigin: process.env.NEXT_PUBLIC_ADMIN_URL,
  });
  return NextResponse.redirect(new URL('/login', origin), 303);
}
