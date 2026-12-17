import { NextResponse } from 'next/server';

// Deliberate no-op.
//
// Why this file exists: Turbopack resolves the workspace root by walking
// up to pnpm-workspace.yaml, and from that root it compiled the APP's
// `src/middleware.ts` into this build. That middleware calls
// createServerClient() with Supabase env vars the landing does not have,
// so every request returned 500 — including static assets.
//
// Pinning `turbopack.root` to landing/ is not an option: pnpm hoists
// node_modules to the repo root, and Turbopack refuses to resolve files
// outside its root. A local proxy wins over the ancestor middleware at
// the same resolution step, so the landing gets its own passthrough and
// the app's auth middleware stays out of this bundle.
//
// If the app's middleware ever becomes a real `proxy.ts`, delete this
// file only after verifying the built manifest no longer points at it.
export function proxy() {
  return NextResponse.next();
}
