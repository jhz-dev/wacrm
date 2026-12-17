import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// Lazy, shared service-role client for the Wompi BYOA layer.
// Mirrors src/lib/billing/admin-client.ts (y los de ai/flows/
// automations): `wompi_configs` guarda secretos cifrados que NUNCA
// deben leerse con una conexión client-scoped — el service role
// centraliza el acceso a los *_enc en el servidor (byoa-config.ts)
// y las escrituras del motor (links, webhook) por encima de las
// políticas admin de RLS (065).
let _adminClient: SupabaseClient | null = null;

export function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
  }
  return _adminClient;
}
