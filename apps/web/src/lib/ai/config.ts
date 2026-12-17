import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { allowsByok } from '@/lib/billing/subscription'
import type { AiConfig, AiMode, EmbeddingsConfig } from './types'
import {
  isPlatformAiEnabled,
  loadPlatformAiConfig,
  loadPlatformEmbeddingsConfig,
  providerNameForConfig,
} from './platform'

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
  embedding_model: string | null
  embedding_dims: number | null
}

type EmbeddingsRow = Pick<
  AiConfigRow,
  'embeddings_api_key' | 'embedding_model' | 'embedding_dims'
>

const CONFIG_COLUMNS =
  'ai_mode, provider, model, base_url, api_key, system_prompt, is_active, auto_reply_enabled, auto_reply_max_per_conversation, handoff_agent_id, embeddings_api_key, embedding_model, embedding_dims'

const DEFAULT_BYOK_EMBEDDINGS_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_BYOK_EMBEDDINGS_MODEL = 'text-embedding-3-small'
export const DEFAULT_BYOK_EMBEDDINGS_DIMS = 1536

export interface EmbeddingsResolution {
  config: EmbeddingsConfig | null
  /** True when a stored BYOK embeddings key exists but can't be decrypted. */
  corrupt: boolean
}

function validDims(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  if (value <= 0 || value > 16000) return null
  return value
}

/** Build an OpenAI-compatible BYOK embeddings config with safe defaults. */
export function buildByokEmbeddingsConfig(
  apiKey: string,
  opts: { model?: string | null; dimensions?: number | null } = {},
): EmbeddingsConfig {
  return {
    baseUrl: DEFAULT_BYOK_EMBEDDINGS_BASE_URL,
    apiKey,
    model: opts.model?.trim() || DEFAULT_BYOK_EMBEDDINGS_MODEL,
    dimensions: validDims(opts.dimensions) ?? DEFAULT_BYOK_EMBEDDINGS_DIMS,
  }
}

/**
 * Resolve embeddings from a config row: a stored per-account key wins
 * (BYOK, OpenAI-compatible defaults 1536 unless the per-account
 * embedding_model/embedding_dims columns override them); otherwise the
 * deployment's platform embeddings env (when AI_PLATFORM_ENABLED is on).
 * A corrupt stored key downgrades to lexical KB search with `corrupt:
 * true` rather than taking down draft/reply.
 */
function resolveEmbeddingsFromRow(
  row: EmbeddingsRow | null,
  accountId: string,
  allowByok: boolean,
): EmbeddingsResolution {
  if (allowByok && row?.embeddings_api_key) {
    try {
      const apiKey = decrypt(row.embeddings_api_key)
      return {
        config: buildByokEmbeddingsConfig(apiKey, {
          model: row.embedding_model,
          dimensions: row.embedding_dims,
        }),
        corrupt: false,
      }
    } catch {
      console.error(
        `[ai config] embeddings key for account ${accountId} could not be decrypted — check ENCRYPTION_KEY; semantic search is disabled until it is re-entered.`,
      )
      return { config: null, corrupt: true }
    }
  }
  return { config: loadPlatformEmbeddingsConfig(), corrupt: false }
}

/**
 * Load and decrypt the account's AI config for *use* (draft or
 * auto-reply). Returns `null` when AI is not available for the account.
 *
 * Routing (when `AI_PLATFORM_ENABLED` is on):
 *  - `ai_mode = 'byok'` with a stored API key AND a plan that allows
 *    BYOK (Business) → decrypt and use the account's own provider key.
 *  - otherwise (`ai_mode = 'platform'`, missing/empty key, no row, or
 *    plan without BYOK) → use the deployment's platform provider
 *    (`loadPlatformAiConfig`), overlaying per-account settings.
 *
 * BYOK gating (106): `account_allows_byok` is consulted fail-closed
 * (any RPC/DB error denies BYOK). Stored BYOK keys/embeddings for a
 * plan without BYOK are ignored and never decrypted.
 *
 * With `AI_PLATFORM_ENABLED` off/unset the legacy BYOK-only path runs
 * unchanged for BYOK-allowed plans: no row, inactive row, missing key,
 * or plan without BYOK → null.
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
  const allowByok = await allowsByok(accountId)

  const platformEnabled = isPlatformAiEnabled()
  if (!platformEnabled) {
    // Legacy BYOK-only path — gated fail-closed by plan policy.
    if (!allowByok) return null
    if (!row) return null
    if (requireActive && !row.is_active) return null
    if (!row.api_key) return null
    const embeddings = resolveEmbeddingsFromRow(row, accountId, allowByok)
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
      embeddingsApiKey: embeddings.config?.apiKey ?? null,
      source: 'byok',
      embeddings: embeddings.config,
      providerName: providerNameForConfig(row.provider, row.base_url),
    }
  }

  const useByok =
    allowByok && row?.ai_mode === 'byok' && Boolean(row.api_key)
  if (useByok && row) {
    if (requireActive && !row.is_active) return null
    const embeddings = resolveEmbeddingsFromRow(row, accountId, allowByok)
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
      embeddingsApiKey: embeddings.config?.apiKey ?? null,
      source: 'byok',
      embeddings: embeddings.config,
      providerName: providerNameForConfig(row.provider, row.base_url),
    }
  }

  const platform = loadPlatformAiConfig()
  if (!platform) return null

  const isActive = row?.is_active ?? false
  // Without a row (or with the master switch off) the agent stays off;
  // the Playground still works via requireActive:false.
  if (requireActive && !isActive) return null

  const embeddings = resolveEmbeddingsFromRow(row, accountId, allowByok)
  return {
    ...platform,
    // Per-account overlay: behaviour settings live in the row, while
    // provider/model/key remain the platform's server-only config.
    systemPrompt: row?.system_prompt ?? null,
    isActive,
    autoReplyEnabled: row?.auto_reply_enabled ?? false,
    autoReplyMaxPerConversation: row?.auto_reply_max_per_conversation ?? 3,
    handoffAgentId: row?.handoff_agent_id ?? null,
    embeddingsApiKey: embeddings.config?.apiKey ?? null,
    source: 'platform',
    embeddings: embeddings.config,
  }
}

/**
 * Resolve the embeddings provider for an account, independent of
 * `is_active`. Used by the knowledge-base ingest routes and reindex so
 * the KB gets embedded (and semantic search works) whenever embeddings
 * are configured, even if the assistant's master switch is off.
 *
 * Returns `{ config, corrupt }`: `config` is null when there is no
 * embeddings config OR a stored key can't be decrypted; `corrupt`
 * distinguishes those cases so callers can warn ("a key is set but
 * unusable") rather than silently indexing lexical-only and reporting
 * success.
 */
export async function resolveEmbeddingsConfig(
  db: SupabaseClient,
  accountId: string,
): Promise<EmbeddingsResolution> {
  const { data, error } = await db
    .from('ai_configs')
    .select('embeddings_api_key, embedding_model, embedding_dims')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) return { config: null, corrupt: false }
  const allowByok = await allowsByok(accountId)
  return resolveEmbeddingsFromRow(
    data as EmbeddingsRow | null,
    accountId,
    allowByok,
  )
}

/**
 * @deprecated Use `resolveEmbeddingsConfig`; kept as a thin wrapper for
 * older callers/tests that only need the key presence.
 */
export async function loadEmbeddingsKey(
  db: SupabaseClient,
  accountId: string,
): Promise<{ key: string | null; corrupt: boolean }> {
  const { config, corrupt } = await resolveEmbeddingsConfig(db, accountId)
  return { key: config?.apiKey ?? null, corrupt }
}
