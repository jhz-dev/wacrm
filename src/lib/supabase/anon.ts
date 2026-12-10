// ============================================================
// Cliente Supabase anónimo (sin cookies) para superficies públicas.
//
// El cliente SSR (supabase/server.ts) lee y escribe cookies de
// sesión, lo que fuerza render dinámico por request. Las páginas
// públicas (p.ej. /pricing) no necesitan identidad: la RLS
// `plans_read_active` (061) no tiene cláusula TO — aplica a todos
// los roles, incluido anon — y no hay REVOKE de SELECT sobre
// `plans`, así que la anon key pública alcanza. Sin cookies la
// página vuelve a ser cacheable (ver `export const revalidate` en
// app/(marketing)/pricing/page.tsx).
//
// Sin env devuelve null: el llamador degrada (el fallback de
// /pricing es el catálogo espejo del seed 061).
// ============================================================

import {
  createClient as createSupabaseClient,
  type SupabaseClient,
} from '@supabase/supabase-js';

export function createAnonClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) return null;
  return createSupabaseClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
