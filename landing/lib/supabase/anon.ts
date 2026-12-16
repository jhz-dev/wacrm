// ============================================================
// Cliente Supabase anónimo (sin cookies) — copia mínima del
// src/lib/supabase/anon.ts del app para el landing.
//
// La home y /pricing son públicas y sin identidad: la RLS
// `plans_read_active` (061) no tiene cláusula TO — aplica a todos
// los roles, incluido anon — y no hay REVOKE de SELECT sobre
// `plans`, así que la anon key pública alcanza. Se usa en el
// render/ISR de cada revalidación (revalidate=300), nunca con
// cookies: así la ruta sigue siendo cacheable.
//
// Sin env devuelve null: el llamador degrada (el fallback es el
// catálogo espejo de lib/billing/plans).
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
    global: {
      // Bounded fetch: con ISR la consulta corre en la regeneración de
      // fondo. Un Supabase pausado (free tier) acepta la conexión y no
      // responde, así que sin timeout la regeneración se cuelga hasta
      // que el runtime la mata. 8s alcanza para una consulta a `plans`.
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(8_000) }),
    },
  });
}
