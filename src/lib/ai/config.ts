import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import type { AiConfig, AiMode } from './types'
import { isPlatformAiEnabled, loadPlatformAiConfig } from './platform'

interface AiConfigRow {
  ai_mode: AiMode | null
  provider: 'openai' | 'anthropic' | 'openai_compatible'
  model: string
  base_url: string | null
  api_key: string | null
  system_prompt: string | null
  is_active: boolean
  auto_reply_enabled: boolean
  auto_reply_max_per_conversation: number
  handoff_agent_id: string | null
  embeddings_api_key: string | null
}

const CONFIG_COLUMNS =
  'ai_mode, provider, model, base_url, api_key, system_prompt, is_active, auto_reply_enabled, auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key'

/**
 * Decrypt the optional per-account embeddings key. A corrupt one must
 * downgrade to lexical KB search rather than take down draft/reply, so
 * failures are swallowed with a breadcrumb (never the ciphertext).
 */
function decryptEmbeddingsKey(
  row: Pick<AiConfigRow, 'embeddings_api_key'> | null,
  accountId: string,
): string | null {
  if (!row?.embeddings_api_key) return null
  try {
    return decrypt(row.embeddings_api_key)
  } catch {
    console.error(
      `[ai config] embeddings key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY; semantic search is disabled until it is re-entered.`,
    )
    return null
  }
}

/**
 * Load and decrypt the account's AI config for *use* (draft or
 * auto-reply). Returns `null` when AI is not available for the account.
 *
 * Routing (when `AI_PLATFORM_ENABLED` is on):
 *  - `ai_mode = 'byok'` with a stored API key → decrypt and use the
 *    account's own provider key.
 *  - otherwise (`ai_mode = 'platform'`, missing/empty key, or no row) →
 *    use the deployment's platform provider (`loadPlatformAiConfig`),
 *    overlaying per-account settings from the row when it exists.
 *
 * With `AI_PLATFORM_ENABLED` off/unset the legacy BYOK-only path runs
 * unchanged: no row, inactive row, or missing key → null.
 *
 * Accounts with no row never get auto-reply enabled — `autoReplyEnabled`
 * defaults to false just like an unconfigured row today. `requireActive`
 * still gates on `is_active`, which is also false without a row.
 *
 * Throws only if the stored BYO key can't be decrypted (mismatched
 * `ENCRYPTION_KEY`), so that distinct failure surfaces rather than
 * looking like "not configured".
 *
 * Works with any client: pass the RLS-scoped SSR client from a
 * dashboard route, or the service-role admin client from the webhook.
 */
export async function loadAiConfig(
  db: SupabaseClient,
  accountId: string,
  opts: { requireActive?: boolean } = {},
): Promise<AiConfig | null> {
  const { requireActive = true } = opts
  const { data, error } = await db
    .from('ai_configs')
    .select(CONFIG_COLUMNS)
    .eq('account_id', accountId)
    .maybeSingle()

  if (error) throw error
  const row = (data ?? null) as AiConfigRow | null

  const platformEnabled = isPlatformAiEnabled()
  if (!platformEnabled) {
    // Exact legacy BYOK path.
    if (!row) return null
    if (requireActive && !row.is_active) return null
    if (!row.api_key) return null
    return {
      provider: row.provider,
      model: row.model,
      baseUrl: row.base_url,
      apiKey: decrypt(row.api_key),
      systemPrompt: row.system_prompt,
      isActive: row.is_active,
      autoReplyEnabled: row.auto_reply_enabled,
      autoReplyMaxPerConversation: row.auto_reply_max_per_conversation,
      handoffAgentId: row.handoff_agent_id,
      embeddingsApiKey: decryptEmbeddingsKey(row, accountId),
      source: 'byok',
      embeddings: null,
    }
  }

  const useByok = row?.ai_mode === 'byok' && Boolean(row.api_key)
  if (useByok && row) {
    if (requireActive && !row.is_active) return null
    return {
      provider: row.provider,
      model: row.model,
      baseUrl: row.base_url,
      apiKey: decrypt(row.api_key!),
      systemPrompt: row.system_prompt,
      isActive: row.is_active,
      autoReplyEnabled: row.auto_reply_enabled,
      autoReplyMaxPerConversation: row.auto_reply_max_per_conversation,
      handoffAgentId: row.handoff_agent_id,
      embeddingsApiKey: decryptEmbeddingsKey(row, accountId),
      source: 'byok',
      embeddings: null,
    }
  }

  const platform = loadPlatformAiConfig()
  if (!platform) return null

  const isActive = row?.is_active ?? false
  // Without a row (or with the master switch off) the agent stays off;
  // the Playground still works via requireActive:false.
  if (requireActive && !isActive) return null

  return {
    ...platform,
    // Per-account overlay: behaviour settings live in the row, while
    // provider/model/key remain the platform's server-only config.
    systemPrompt: row?.system_prompt ?? null,
    isActive,
    autoReplyEnabled: row?.auto_reply_enabled ?? false,
    autoReplyMaxPerConversation: row?.auto_reply_max_per_conversation ?? 3,
    handoffAgentId: row?.handoff_agent_id ?? null,
    embeddingsApiKey: decryptEmbeddingsKey(row, accountId),
    source: 'platform',
    embeddings: null,
  }
}

/**
 * Load + decrypt just the embeddings key, independent of `is_active`.
 * Used by the knowledge-base ingest routes so the KB gets embedded (and
 * semantic search works) whenever an embeddings key is present, even if
 * the assistant's master switch is currently off.
 *
 * Returns `{ key, corrupt }`: `key` is null when there's no key OR it
 * can't be decrypted; `corrupt` distinguishes those cases so callers can
 * warn ("a key is set but unusable") rather than silently indexing
 * lexical-only and reporting success.
 */
export async function loadEmbeddingsKey(
  db: SupabaseClient,
  accountId: string,
): Promise<{ key: string | null; corrupt: boolean }> {
  const { data, error } = await db
    .from('ai_configs')
    .select('embeddings_api_key')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error || !data?.embeddings_api_key) return { key: null, corrupt: false }
  try {
    return { key: decrypt(data.embeddings_api_key), corrupt: false }
  } catch {
    console.error(
      `[ai config] embeddings key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY.`,
    )
    return { key: null, corrupt: true }
  }
}
