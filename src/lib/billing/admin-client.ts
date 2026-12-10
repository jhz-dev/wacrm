import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Lazy, shared service-role client for billing.
// Mirrors src/lib/ai/admin-client.ts and src/lib/flows/admin-client.ts
// — clients NEVER write the billing tables (RLS is SELECT-only per
// migration 061), so every billing read-for-write, RPC and metering
// bump goes through the service role.
let _adminClient: SupabaseClient | null = null

export function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}
