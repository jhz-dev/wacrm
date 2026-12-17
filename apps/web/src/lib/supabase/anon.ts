// ============================================================
// Cliente Supabase anónimo (sin cookies) para superficies públicas.
//
// El cliente SSR (supabase/server.ts) lee y escribe cookies de
// sesión, lo que fuerza render dinámico por request. Las
// superficies que no necesitan identidad pueden usar este cliente:
// la RLS `plans_read_active` (061) no tiene cláusula TO — aplica a
// todos los roles, incluido anon — y no hay REVOKE de SELECT sobre
// `plans`, así que la anon key pública alcanza. (El consumidor que
// motivó este helper — /pricing — vive hoy en el workspace
// `landing/`, que tiene su propia copia mínima; el helper queda en
// el app para futuras lecturas públicas sin sesión.)
//
// Sin env devuelve null: el llamador debe degradar.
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
