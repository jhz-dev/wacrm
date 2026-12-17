import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import { validateAiCredentials } from '@/lib/ai/validate'
import { buildByokEmbeddingsConfig } from '@/lib/ai/config'
import { embedTexts } from '@/lib/ai/embeddings'
import { AiError, type AiMode, type AiProvider } from '@/lib/ai/types'
import { loadPlatformAiConfig, platformConfigured } from '@/lib/ai/platform'
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible'
import { canReuseStoredAiKey } from '@/lib/ai/stored-key'
import { getAiPlanQuota, isQuotaEnforcementEnabled } from '@/lib/ai/quota'
import { currentPeriodKey } from '@/lib/billing/usage'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 })
}

/**
 * GET /api/ai/config
 *
 * Any member may read the config so the inbox/settings can reflect
 * whether AI is set up. Key material is NEVER returned — only presence
 * flags (`has_key`, `has_embeddings_key`) and whether the platform
 * provider is available on this deployment (`platform_available`, a
 * boolean — no env values, base URLs or keys).
 */
export async function GET() {
  try {
    const { supabase, accountId, userId } = await getCurrentAccount()
    const platformAvailable = platformConfigured()

    const planQuota = await getAiPlanQuota(supabase, accountId)
    const quotaEnforcementEnabled = await isQuotaEnforcementEnabled({
      userId,
      accountId,
    })
    const quota = {
      enforcement_enabled: quotaEnforcementEnabled,
      plan_id: planQuota.plan_id,
      plan_name: planQuota.plan_name,
      ai_conversations_mo: planQuota.ai_conversations_mo,
      ai_messages_mo: planQuota.ai_messages_mo,
      ai_max_per_conversation: planQuota.effective_max,
      plan_max_per_conversation: planQuota.plan_max,
      max_per_conversation_override: planQuota.override,
      can_override_max_per_conversation: planQuota.can_override,
      allow_byok: planQuota.allow_byok === true,
      renewal_period: currentPeriodKey(),
    }

    const { data, error } = await supabase
      .from('ai_configs')
      // `api_key` / `embeddings_api_key` are selected only to derive the
      // has_* flags — they are stripped below and never returned.
      .select(
        'ai_mode, provider, model, base_url, system_prompt, is_active, auto_reply_enabled, auto_reply_max_per_conversation, handoff_agent_id, api_key, embeddings_api_key',
      )
      .eq('account_id', accountId)
      .maybeSingle()

    if (error) {
      console.error('[ai/config GET] fetch error:', error)
      return NextResponse.json(
        { error: t('ai.loadConfigFailed') },
        { status: 500 },
      )
    }

    const allowByok = planQuota.allow_byok === true

    if (!data) {
      return NextResponse.json({
        configured: false,
        ai_mode: 'platform',
        platform_available: platformAvailable,
        allow_byok: allowByok,
        has_key: false,
        has_embeddings_key: false,
        quota,
      })
    }

    const { api_key, embeddings_api_key, ...safe } = data
    const aiMode: AiMode =
      allowByok && safe.ai_mode === 'byok' ? 'byok' : 'platform'
    const shared = {
      configured: true,
      ai_mode: aiMode,
      platform_available: platformAvailable,
      allow_byok: allowByok,
      has_key: allowByok && !!api_key,
      has_embeddings_key: allowByok && !!embeddings_api_key,
      system_prompt: safe.system_prompt,
      is_active: safe.is_active,
      auto_reply_enabled: safe.auto_reply_enabled,
      auto_reply_max_per_conversation: safe.auto_reply_max_per_conversation,
      handoff_agent_id: safe.handoff_agent_id,
      quota,
    }

    // In platform mode the provider/model/base_url row columns mirror
    // env-derived values; omit them so the client never receives any
    // deployment config. BYOK keeps returning its own stored fields.
    if (aiMode === 'byok') {
      return NextResponse.json({
        ...shared,
        provider: safe.provider,
        model: safe.model,
        base_url: safe.base_url,
      })
    }
    return NextResponse.json(shared)
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/config  (admin+)
 *
 * Upsert the account's AI config. In `platform` mode no account key is
 * required (the provider config comes from server-only env); in `byok`
 * mode (also the default when `ai_mode` is omitted for old clients) the
 * key is validated with the provider before persisting and stored
 * AES-256-GCM-encrypted. When `api_key` is omitted the existing stored
 * key is reused (the form sends it only when the user re-enters it).
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`ai-config:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return bad(t('common.invalidRequestBody'))

    // Missing `ai_mode` defaults to BYOK for backward compatibility with
    // older clients; the current UI sends the selected mode explicitly.
    const rawMode = body.ai_mode
    if (
      rawMode !== undefined &&
      rawMode !== null &&
      rawMode !== 'platform' &&
      rawMode !== 'byok'
    ) {
      return bad(t('ai.aiModeInvalid'))
    }
    const aiMode: AiMode = rawMode === 'platform' ? 'platform' : 'byok'

    // Plan policy (106): BYOK is Business-only. Fetch the live plan quota
    // once; reuse it for the Business override check below.
    const planQuota = await getAiPlanQuota(supabase, accountId)
    const allowByok = planQuota.allow_byok === true
    if (!allowByok) {
      const byokFields = [
        'provider',
        'model',
        'base_url',
        'api_key',
        'embeddings_api_key',
        'embedding_model',
        'embedding_dims',
      ]
      const attemptsByok =
        aiMode !== 'platform' ||
        byokFields.some((field) =>
          Object.prototype.hasOwnProperty.call(body, field),
        )
      if (attemptsByok) {
        return NextResponse.json(
          { error: t('ai.byokNotAllowed'), code: 'byok_not_allowed' },
          { status: 403 },
        )
      }
    }

    // Per-account Business override of replies per conversation. Only
    // accepted while quota enforcement is on and the live plan is
    // Business (1..50 or null to clear). Validated before any provider
    // round-trip or write; persisted to `accounts` after the config
    // save succeeds (it belongs to the account, not to ai_configs).
    const overrideProvided = Object.prototype.hasOwnProperty.call(
      body,
      'ai_max_per_conversation_override',
    )
    let overrideNext: number | null | undefined
    let overrideCurrent: number | null = null
    if (overrideProvided) {
      if (
        !(await isQuotaEnforcementEnabled({
          userId,
          accountId,
        }))
      ) {
        return bad(t('ai.overrideUnavailable'))
      }
      const rawOverride = (body as Record<string, unknown>)
        .ai_max_per_conversation_override
      if (rawOverride === null) {
        overrideNext = null
      } else if (
        typeof rawOverride === 'number' &&
        Number.isInteger(rawOverride) &&
        rawOverride >= 1 &&
        rawOverride <= 50
      ) {
        overrideNext = rawOverride
      } else {
        return bad(t('ai.overrideInvalid'))
      }
      if (planQuota.plan_id !== 'business' || !planQuota.can_override) {
        return NextResponse.json(
          { error: t('ai.overrideNotAllowed') },
          { status: 403 },
        )
      }
      overrideCurrent = planQuota.override
    }

    const systemPrompt =
      typeof body.system_prompt === 'string' && body.system_prompt.trim()
        ? body.system_prompt.trim()
        : null
    const isActive = body.is_active === true
    const autoReplyEnabled = body.auto_reply_enabled === true

    let maxPer = Number(body.auto_reply_max_per_conversation)
    if (!Number.isFinite(maxPer)) maxPer = 3
    maxPer = Math.min(20, Math.max(1, Math.floor(maxPer)))

    // Handoff routing target for auto-reply. A non-empty string must be a
    // member of this account (else the conversation would be assigned to a
    // stranger); an empty string / null means "leave unassigned" (the
    // shared queue). Absent → left unchanged on update below.
    const rawHandoff =
      typeof body.handoff_agent_id === 'string' ? body.handoff_agent_id.trim() : ''
    const handoffProvided = 'handoff_agent_id' in body
    let handoffAgentId: string | null = null
    if (rawHandoff) {
      const { data: member } = await supabase
        .from('profiles')
        .select('user_id')
        .eq('account_id', accountId)
        .eq('user_id', rawHandoff)
        .maybeSingle()
      if (!member) return bad(t('ai.handoffNotMember'))
      handoffAgentId = rawHandoff
    }

    const rawKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''

    // Embeddings key (optional, for semantic KB search): a non-empty
    // string sets/replaces it; an explicit null clears it; absent leaves
    // it unchanged. The form only sends it when the admin edits it.
    const rawEmbeddingsKey =
      typeof body.embeddings_api_key === 'string'
        ? body.embeddings_api_key.trim()
        : ''
    const clearEmbeddingsKey = body.embeddings_api_key === null

    // Optional per-account embeddings model/dimensions (BYOK embeddings).
    // Absent → leave unchanged (or use defaults when validating a new key).
    const embeddingModelProvided = 'embedding_model' in body
    const rawEmbeddingModel =
      typeof body.embedding_model === 'string'
        ? body.embedding_model.trim()
        : ''
    if (
      embeddingModelProvided &&
      body.embedding_model !== null &&
      !rawEmbeddingModel
    ) {
      return bad(t('ai.embeddingModelInvalid'))
    }
    const embeddingDimsProvided = 'embedding_dims' in body
    const parsedEmbeddingDims =
      body.embedding_dims === null || body.embedding_dims === undefined
        ? null
        : Number(body.embedding_dims)
    if (
      embeddingDimsProvided &&
      body.embedding_dims !== null &&
      (!Number.isInteger(parsedEmbeddingDims) ||
        (parsedEmbeddingDims as number) <= 0 ||
        (parsedEmbeddingDims as number) > 16000)
    ) {
      return bad(t('ai.embeddingDimsInvalid'))
    }

    // Reuse the stored key when the form didn't send a fresh one.
    const { data: existing } = await supabase
      .from('ai_configs')
      .select(
        'id, provider, model, base_url, api_key, embedding_model, embedding_dims',
      )
      .eq('account_id', accountId)
      .maybeSingle()

    let provider: AiProvider
    let model: string
    let baseUrl: string | null = null
    let encryptedKey: string | null = null

    if (aiMode === 'platform') {
      // Platform mode needs no account key: the provider config comes
      // from server-only env. Verify platform availability, never expose
      // or validate the platform key against the client's input.
      const platform = loadPlatformAiConfig()
      if (!platform) return bad(t('ai.platformNotConfigured'))
      provider = platform.provider
      model = platform.model
      baseUrl = platform.baseUrl
    } else {
      const requestedProvider = body.provider as AiProvider
      if (
        requestedProvider !== 'openai' &&
        requestedProvider !== 'anthropic' &&
        requestedProvider !== 'openai_compatible'
      ) {
        return bad(t('ai.providerInvalid'))
      }
      provider = requestedProvider
      model = typeof body.model === 'string' ? body.model.trim() : ''
      if (!model) return bad(t('ai.modelRequired'))

      const baseUrlProvided = 'base_url' in body
      const requestedBaseUrl =
        typeof body.base_url === 'string' ? body.base_url.trim() : ''

      let apiKeyPlain: string
      if (provider === 'openai_compatible') {
        const candidate = baseUrlProvided
          ? requestedBaseUrl
          : existing?.provider === 'openai_compatible'
            ? (existing.base_url ?? '').trim()
            : ''
        if (!candidate) return bad(t('ai.baseUrlRequired'))
        try {
          normalizeOpenAiCompatibleBaseUrl(candidate)
        } catch (err) {
          return bad(
            err instanceof AiError ? err.message : t('ai.baseUrlInvalid'),
          )
        }
        baseUrl = candidate
      }
      if (rawKey) {
        apiKeyPlain = rawKey
      } else if (
        existing?.api_key &&
        canReuseStoredAiKey(existing, provider, baseUrl)
      ) {
        try {
          apiKeyPlain = decrypt(existing.api_key)
        } catch {
          return bad(t('ai.storedKeyReenter'))
        }
      } else {
        return bad(t('ai.apiKeyRequired'))
      }

      // Only spend a provider round-trip when the credentials that affect
      // reachability actually changed. A save that just flips a toggle or
      // edits the system prompt on an existing, already-validated config
      // skips the call — no wasted token/latency on the account's key.
      const credentialsChanged =
        !existing ||
        rawKey !== '' ||
        provider !== existing.provider ||
        model !== existing.model ||
        baseUrl !== (existing.base_url ?? null)

      if (credentialsChanged) {
        try {
          await validateAiCredentials({
            provider,
            model,
            apiKey: apiKeyPlain,
            baseUrl,
            systemPrompt,
            isActive,
            autoReplyEnabled,
            autoReplyMaxPerConversation: maxPer,
            handoffAgentId: null,
            embeddingsApiKey: null,
          })
        } catch (err) {
          if (err instanceof AiError) {
            return NextResponse.json(
              { error: err.message, code: err.code },
              { status: 400 },
            )
          }
          console.error('[ai/config POST] validation error:', err)
          return bad(t('ai.validateWithProviderFailed'))
        }
      }
      if (rawKey) encryptedKey = encrypt(rawKey)
    }

    // Validate a new embeddings key before storing (a cheap 1-input
    // embed), same "verify before save" discipline as the chat key.
    if (rawEmbeddingsKey) {
      const embeddingsConfig = buildByokEmbeddingsConfig(rawEmbeddingsKey, {
        model:
          rawEmbeddingModel ||
          (existing as { embedding_model?: string | null } | null)
            ?.embedding_model,
        dimensions:
          embeddingDimsProvided && body.embedding_dims === null
            ? undefined
            : (parsedEmbeddingDims ??
              (existing as { embedding_dims?: number | null } | null)
                ?.embedding_dims),
      })
      try {
        await embedTexts(embeddingsConfig, ['ping'])
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: t('ai.embeddingsKeyError', { message: err.message }), code: err.code },
            { status: 400 },
          )
        }
        console.error('[ai/config POST] embeddings validation error:', err)
        return bad(t('ai.validateEmbeddingsFailed'))
      }
    }

    const shared: Record<string, unknown> = {
      ai_mode: aiMode,
      provider,
      model,
      base_url: baseUrl,
      system_prompt: systemPrompt,
      is_active: isActive,
      auto_reply_enabled: autoReplyEnabled,
      auto_reply_max_per_conversation: maxPer,
    }
    // Only touch the handoff target when the form actually sent the field,
    // so a partial save (e.g. flipping a toggle) doesn't wipe it.
    if (handoffProvided) shared.handoff_agent_id = handoffAgentId
    if (embeddingModelProvided) {
      shared.embedding_model = body.embedding_model === null ? null : rawEmbeddingModel
    }
    if (embeddingDimsProvided) {
      shared.embedding_dims = parsedEmbeddingDims
    }
    if (rawEmbeddingsKey) {
      shared.embeddings_api_key = encrypt(rawEmbeddingsKey)
    } else if (clearEmbeddingsKey) {
      shared.embeddings_api_key = null
    }

    if (existing) {
      // Platform mode clears the stored BYOK chat key. Plans without
      // BYOK also purge any legacy embeddings key/model/dims (Business
      // preserves its current behavior for embeddings).
      const patch =
        aiMode === 'platform'
          ? {
              ...shared,
              api_key: null,
              ...(allowByok
                ? {}
                : {
                    embeddings_api_key: null,
                    embedding_model: null,
                    embedding_dims: null,
                  }),
            }
          : encryptedKey
            ? { ...shared, api_key: encryptedKey }
            : shared
      const { error: upErr } = await supabase
        .from('ai_configs')
        .update(patch)
        .eq('account_id', accountId)
      if (upErr) {
        console.error('[ai/config POST] update error:', upErr)
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 },
        )
      }
    } else {
      const { error: insErr } = await supabase.from('ai_configs').insert({
        account_id: accountId,
        created_by: userId,
        ...shared,
        // BYOK guarantees a key here; platform mode stores NULL. Plans
        // without BYOK also clear any stray embeddings material.
        ...(aiMode === 'platform'
          ? { api_key: null }
          : { api_key: encryptedKey }),
        ...(aiMode === 'platform' && !allowByok
          ? {
              embeddings_api_key: null,
              embedding_model: null,
              embedding_dims: null,
            }
          : {}),
      })
      if (insErr) {
        console.error('[ai/config POST] insert error:', insErr)
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 },
        )
      }
    }

    if (
      overrideProvided &&
      overrideNext !== undefined &&
      overrideNext !== overrideCurrent
    ) {
      const { error: overrideErr } = await supabase
        .from('accounts')
        .update({ ai_max_per_conversation_override: overrideNext })
        .eq('id', accountId)
      if (overrideErr) {
        console.error('[ai/config POST] override update error:', overrideErr)
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 },
        )
      }
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * DELETE /api/ai/config  (admin+)
 *
 * Removes the account's AI config (turns everything off and forgets the
 * key). Also used to recover from a corrupted encrypted key.
 */
export async function DELETE() {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { error } = await supabase
      .from('ai_configs')
      .delete()
      .eq('account_id', accountId)
    if (error) {
      console.error('[ai/config DELETE] error:', error)
      return NextResponse.json(
        { error: t('ai.deleteConfigFailed') },
        { status: 500 },
      )
    }
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
