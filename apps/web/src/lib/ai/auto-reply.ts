import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildAgentContext } from './context'
import {
  AUDIO_STT_FAILURE_REPLY,
  formatImageTurn,
  formatVoiceTranscript,
} from './defaults'
import { updateConversationMemory } from './memory'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import {
  claimAiReplyQuota,
  isQuotaEnforcementEnabled,
  isQuotaExhaustedReason,
  notifyAiQuotaExhausted,
  releaseAiReplyQuota,
} from './quota'
import { incrementUsage } from '@/lib/billing/usage'
import { recentUserMessages } from './query'
import { runAgentTurn } from './pipeline'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import {
  downloadMedia,
  getMediaUrl,
  sendTypingIndicator,
} from '@/lib/whatsapp/meta-api'
import {
  STT_MAX_AUDIO_BYTES,
  TranscribeError,
  sttConfigured,
  sttTotalTimeoutMs,
  transcribeAudio,
} from './transcribe'
import {
  imageDataUrl,
  visionMaxImageBytes,
  visionTotalTimeoutMs,
} from './vision'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { hasModule } from '@/lib/billing/subscription'
import { qualifyLead } from './qualification'
import { AiError, type AiConfig, type ChatMessage } from './types'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Timestamp (ms) en que arrancó el trabajo del `after()` del webhook.
   *  Se propaga a `qualifyLead` para que la calificación (que corre al
   *  final, tras el reply) mida el remanente del presupuesto de 60 s y se
   *  saltee si no alcanza (FIX 1c). Opcional: si no viene, el dispatch usa
   *  su propia hora de entrada. */
  startedAt?: number
  /** Whether the conversation's monthly conversation quota allows AI
   *  (migration 093). The webhook always passes it; `false` (including
   *  RPC failure/fail-closed) skips the auto-reply for this inbound.
   *  Stored messages, inbox, flows and automations are unaffected. */
  conversationQuotaAllowed: boolean
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /** Set when the inbound is a WhatsApp voice note. The audio is
   *  downloaded from Meta, transcribed via STT (`./transcribe`), and the
   *  transcript is appended to the conversation context as the
   *  customer's turn (marked as a transcription) and persisted on the
   *  message row for the inbox. ANY STT failure — timeout, provider
   *  error, oversized audio, STT not configured — degrades to a Spanish
   *  "didn't understand the audio" apology plus a handoff to a human.
   *  Never throws; the webhook's 200 to Meta is untouchable. */
  inboundAudio?: { mediaId: string; mimeType?: string | null }
  /** Set when the inbound is a WhatsApp IMAGE. Happy path (FIX 4b): the
   *  webhook already mirrored the photo to the durable public `chat-media`
   *  bucket during persistence, so `mediaUrl` (when it's an absolute
   *  http(s) URL) is handed straight to the provider — no second Meta
   *  download, no base64 inflation. Otherwise the photo is downloaded
   *  from Meta and inlined as a data URL (capped by
   *  VISION_MAX_IMAGE_BYTES); `generateReply` routes the call to a
   *  vision-capable model when the account's one can't see images. ANY
   *  failure — oversize, download, credentials, non-image MIME —
   *  degrades to a "[Imagen adjunta] (el modelo no pudo ver la imagen)"
   *  text turn so the reply still goes out. Never throws. */
  inboundImage?: {
    mediaId: string
    mimeType?: string | null
    caption?: string | null
    /** Persisted `messages.media_url`: the public chat-media mirror URL,
     *  the expiring relative proxy path, or null. Only absolute http(s)
     *  URLs are provider-fetchable and skip the download leg. */
    mediaUrl?: string | null
  }
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - the conversation is over the plan's monthly conversation quota
 *     (`conversationQuotaAllowed: false`, migration 093)
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff/manual,
 *     or a quota pause from the current period; previous-period quota
 *     pauses flow through the claim so they auto-clear)
 *   - the per-conversation reply cap is reached (monthly under
 *     `ai_quota_enforcement`, legacy lifetime cap when off)
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  // Gate temprano de cuota de conversaciones: conversaciones nuevas por
  // encima del límite del plan no reciben auto-respuesta IA. Se evalúa
  // antes de cargar config o reclamar cupo IA, sin afectar mensajes,
  // bandeja humana, flows ni automatizaciones.
  if (!args.conversationQuotaAllowed) {
    console.info('[ai auto-reply] conversation quota blocks new conversations')
    return
  }

  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    inboundAudio,
    inboundImage,
  } = args

  // Punto de partida del presupuesto del `after()` (FIX 1c): lo que el
  // caller nos pase (idealmente el inicio del bloque after) o, si no, la
  // entrada al dispatch. Se le pasa a qualifyLead para que mida el
  // remanente antes de arrancar una 2da llamada de LLM.
  const dispatchStartedAt = args.startedAt ?? Date.now()
  const quotaEnforced = await isQuotaEnforcementEnabled({
    accountId,
    userId: configOwnerUserId,
  })

  // Reservation state for the atomic quota path. `quotaHeld` turns false
  // ONLY after the outbound bot reply is sent successfully; every other
  // exit (handoff, failure, newer inbound, send error) releases it.
  let quotaHeld = false
  let quotaConversationCounted = false
  let quotaDb: ReturnType<typeof supabaseAdmin> | null = null
  const releaseQuota = async () => {
    if (!quotaHeld || !quotaDb) return
    quotaHeld = false
    await releaseAiReplyQuota(
      quotaDb,
      accountId,
      conversationId,
      quotaConversationCounted,
    )
  }

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select(
        'assigned_agent_id, ai_autoreply_disabled, ai_disable_reason, ai_quota_paused_period, ai_reply_count',
      )
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    // Manual/handoff pauses are sticky. ANY quota pause (current or
    // previous period) flows through the atomic claim: migration 094
    // lets the RPC re-evaluate it, so a newly purchased pack can
    // unlock the thread; if the quota is still exhausted the RPC
    // re-marks the pause for the current period.
    if (conv.ai_autoreply_disabled) {
      const quotaPaused = quotaEnforced && conv.ai_disable_reason === 'quota'
      if (!quotaPaused) return
    }
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound). With enforcement
    // on, the plan's per-conversation limit is checked inside
    // claim_ai_reply_quota instead.
    if (
      !quotaEnforced &&
      conv.ai_reply_count >= config.autoReplyMaxPerConversation
    ) {
      return
    }

    // For image inbounds the webhook already persisted the message row
    // (caption included) — exclude it here because the image leg below
    // re-attaches the same inbound as a fresh turn WITH the bytes, and a
    // stale duplicate would both echo the caption twice and falsely tell
    // the model it can't see the photo.
    const {
      messages,
      summary: conversationSummary,
      contactFacts,
    } = await buildAgentContext(
      db,
      accountId,
      conversationId,
      contactId,
      inboundImage && inboundMessageId
        ? { excludeMessageId: inboundMessageId }
        : {},
    )
    // A voice note lands with content_text NULL (its transcript doesn't
    // exist yet) and a caption-less image is excluded/empty too, so an
    // otherwise-empty context is NOT an early-out when media is inbound
    // — the turn pushed below becomes the message to reply to.
    if (messages.length === 0 && !inboundAudio && !inboundImage) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Quota enforcement (S5): reserve the reply slot atomically BEFORE
    // typing / STT / LLM. Fail-closed on RPC errors. Denied due to quota
    // → disable the thread with reason 'quota' and alert admins (deduped
    // per billing period); never generate or send.
    if (quotaEnforced) {
      const claim = await claimAiReplyQuota(db, accountId, conversationId)
      if (!claim.allowed) {
        if (isQuotaExhaustedReason(claim.reason)) {
          await db
            .from('conversations')
            .update({
              ai_autoreply_disabled: true,
              ai_disable_reason: 'quota',
              ai_quota_paused_period: claim.period,
            })
            .eq('id', conversationId)
            .eq('account_id', accountId)
          await notifyAiQuotaExhausted(db, accountId, claim.period)
          console.warn(
            `[ai auto-reply] quota exhausted for account ${accountId} conversation ${conversationId} reason=${claim.reason}`,
          )
        } else if (claim.reason === 'error') {
          console.error(
            `[ai auto-reply] quota claim failed closed for account ${accountId} conversation ${conversationId}`,
          )
        } else {
          console.info(
            `[ai auto-reply] quota claim denied for account ${accountId} conversation ${conversationId} reason=${claim.reason}`,
          )
        }
        return
      }
      quotaHeld = true
      quotaConversationCounted = claim.conversation_counted
      quotaDb = db
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    // Voice-note inbound: download + transcribe BEFORE retrieval so the
    // transcript is the "latest user message" the knowledge base keys
    // off, and append it as the customer's turn. Failure handling splits
    // by class: per-message failures (timeout, provider error, oversized
    // audio, download) degrade to the Spanish apology + handoff, while
    // DEPLOYMENT failures (STT not configured, invalid STT key) skip
    // silently with a loud operator log — spamming every customer with
    // "I didn't understand" and pausing every thread because the
    // operator lost a key is worse than saying nothing. Nothing here
    // ever throws; the webhook's 200 to Meta is untouchable.
    if (inboundAudio) {
      const outcome = await transcribeVoiceNote(
        db,
        accountId,
        conversationId,
        inboundAudio,
        inboundMessageId,
      )
      if (outcome.status === 'deployment_failure') {
        console.error(
          `[ai auto-reply] voice transcription is broken for account ${accountId} ` +
            `(wamid ${inboundMessageId ?? 'n/a'}): ${outcome.reason}. ` +
            `Deployment issue — check STT_API_KEY / the STT provider key. ` +
            `Skipping silently: no customer message, no handoff, no slot consumed.`,
        )
        await releaseQuota()
        return
      }
      if (outcome.status === 'message_failure') {
        await releaseQuota()
        await degradeVoiceNoteFailure({
          db,
          config,
          accountId,
          conversationId,
          contactId,
          configOwnerUserId,
          inboundMessageId,
          messages,
          replyCount: conv.ai_reply_count ?? 0,
          enforceQuota: quotaEnforced,
        })
        return
      }
      messages.push({
        role: 'user',
        content: formatVoiceTranscript(outcome.transcript),
      })
    }

    // Image inbound: download from Meta and inline as a data-URL part on
    // the customer's turn BEFORE retrieval, mirroring the voice-note leg
    // (the turn must be the "latest user message" the KB keys off). The
    // provider can't be handed Meta's signed CDN URL — fetching it needs
    // the account's Bearer token, which no LLM provider will send — so
    // the bytes ride inline, capped by VISION_MAX_IMAGE_BYTES. Every
    // failure degrades to the unseen-note text turn; dispatch never
    // throws and the reply still goes out.
    if (inboundImage) {
      messages.push(await buildImageTurn(db, accountId, inboundImage))
    }

    // Shared agent turn pipeline (S6): context+memory+KB retrieval,
    // system prompt (~6k budget), auto_reply prompt, collections tool
    // gating, generation (platform fallback included) and the price
    // guardrail live in `runAgentTurn`. The caller keeps everything
    // side-effectful: quota, typing/STT/vision, newer-inbound guard,
    // send, memory update, qualification and usage logging.
    const hasNewerInboundGuard = inboundMessageId
      ? () => hasNewerInbound(db, conversationId, inboundMessageId)
      : undefined
    let turn: Awaited<ReturnType<typeof runAgentTurn>>
    try {
      turn = await runAgentTurn({
        db,
        accountId,
        conversationId,
        contactId,
        mode: 'auto_reply',
        config,
        contextOverride: {
          messages,
          summary: conversationSummary,
          contactFacts,
        },
        configOwnerUserId,
        inboundMessageId: inboundMessageId ?? null,
        ...(hasNewerInboundGuard
          ? { hasNewerInbound: hasNewerInboundGuard }
          : {}),
      })
    } catch (err) {
      // Controlled total failure (primary + fallback/breaker exhausted, or
      // guardrail retry failure): release the claimed quota, log only ids
      // and the error code/status (never message/content/PII/key), and
      // hand the conversation to a human WITHOUT sending anything to the
      // customer. The thread stays paused so the next inbound does not
      // retry silently.
      await releaseQuota()
      const code = err instanceof AiError ? err.code : 'generation_error'
      const status = err instanceof AiError ? ` status=${err.status}` : ''
      console.error(
        `[ai auto-reply] generation failed for account ${accountId} conversation ${conversationId} code=${code}${status} — handing off without outbound message.`,
      )
      await handoffConversation({
        db,
        config,
        conversationId,
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      return
    }
    const { text, handoff, usage } = turn

    // Record token spend with the ACTUAL attribution of the turn
    // (provider/model served, fallback aware; guardrail retries are
    // summed by the pipeline). Fire-and-forget so it never adds latency
    // to the customer-facing send: `logAiUsage` swallows its own
    // errors, so the floating promise can't reject. Logged regardless
    // of handoff — the provider call happened either way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: turn.provider,
      model: turn.model,
      usage,
      source: turn.source,
      providerUsed: turn.providerName,
      fallbackUsed: turn.fallbackUsed,
    })

    // Metering legacy (flag off): la respuesta generada cuenta contra la
    // cuota mensual `ai_messages` del plan. Mismo contrato que logAiUsage:
    // fire-and-forget, la RPC es un upsert atómico y `incrementUsage`
    // jamás lanza. Con `ai_quota_enforcement` on el claim atómico ya
    // reservó/contó el mensaje y solo se libera si no hay respuesta
    // saliente exitosa; no se llama a `incrementUsage` para no duplicar.
    if (!quotaEnforced) {
      void incrementUsage(db, accountId, 'ai_messages')
    }

    if (handoff || !text) {
      // No outbound bot reply → release the reservation (handoff does not
      // count as a message nor start a conversation-with-AI).
      await releaseQuota()
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      await handoffConversation({
        db,
        config,
        conversationId,
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      return
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      await releaseQuota()
      return
    }

    // Legacy slot claim (flag off). With enforcement on the atomic quota
    // claim already checked the per-conversation cap and reserved the
    // slot, so `claim_ai_reply_slot` stays unused.
    if (!quotaEnforced) {
      const { data: claimed, error: claimErr } = await db.rpc(
        'claim_ai_reply_slot',
        {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        },
      )
      if (claimErr) {
        // A real error here (vs. losing the cap race) is almost always a
        // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
        // service role, or the migration not applied. Log it loudly: a
        // silent return makes "auto-reply never fires" undiagnosable.
        console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
        return
      }
      if (claimed !== true) return
    }

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })

    // Outbound bot reply sent successfully: the quota reservation is now
    // committed (counted as 1 agent message / conversation with AI).
    quotaHeld = false

    // Memoria del agente (S3): rolling summary + extracción de hechos de
    // contacto, SIEMPRE después de enviar la respuesta y best-effort.
    // `updateConversationMemory` ya mide el presupuesto del after() y
    // nunca lanza; el try/catch es belt-and-braces para que un fallo de
    // memoria jamás afecte la respuesta ya enviada ni la calificación.
    try {
      await updateConversationMemory({
        db,
        accountId,
        conversationId,
        contactId,
        startedAt: dispatchStartedAt,
      })
    } catch (err) {
      console.warn(
        '[ai auto-reply] memory update failed (best-effort):',
        err instanceof Error ? err.message : err,
      )
    }

    // Calificación de leads (T4.5): TRAS responder y solo con el módulo
    // crm_ai contratado. Doble red best-effort: `hasModule` ya falla
    // cerrado (false ante cualquier error de billing) con un `.catch`
    // por si rechazara, y `qualifyLead` nunca lanza — el try/catch es
    // la garantía final de que un fallo de calificación no puede
    // manchar el dispatch (la respuesta al cliente ya salió).
    //
    // FIX 6: la calificación mira una VENTANA de los últimos turnos del
    // cliente (recentUserMessages), no solo el último mensaje. Un lead
    // que preguntó precio/cupo y cierra con un "gracias" mantendría así
    // su temperatura en vez de caer a frío por el cierre de cortesía.
    try {
      if (await hasModule(accountId, 'crm_ai').catch(() => false)) {
        await qualifyLead({
          db,
          accountId,
          conversationId,
          contactId,
          text: recentUserMessages(messages),
          config,
          startedAt: dispatchStartedAt,
          // Con enforcement on la unidad de cobro es 1 respuesta saliente
          // del bot (ya contada por el claim); la calificación no suma otro
          // ai_messages. Legacy mantiene su conteo histórico.
          countAiMessages: !quotaEnforced,
        })
      }
    } catch (err) {
      console.warn(
        '[ai auto-reply] lead qualification failed (best-effort):',
        err instanceof Error ? err.message : err,
      )
    }
  } catch (err) {
    await releaseQuota()
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

async function handoffConversation(args: {
  db: ReturnType<typeof supabaseAdmin>
  config: AiConfig
  conversationId: string
  messages: ChatMessage[]
  replyCount: number
}): Promise<void> {
  const { db, config, conversationId, messages, replyCount } = args
  const summary = buildHandoffSummary({ messages, replyCount })
  await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
      ai_handoff_summary: summary,
    })
    .eq('id', conversationId)
  // Only set the assignee when a target is configured AND the thread
  // isn't already owned — never stomp an existing human assignment.
  if (config.handoffAgentId) {
    await db
      .from('conversations')
      .update({ assigned_agent_id: config.handoffAgentId })
      .eq('id', conversationId)
      .is('assigned_agent_id', null)
  }
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}

/**
 * Outcome of the voice-note leg, split by failure CLASS:
 *  - `ok`                  → transcript ready to feed the model
 *  - `message_failure`     → this note couldn't be transcribed (timeout,
 *                            provider error, download, MIME, size). The
 *                            customer deserves the apology + handoff.
 *  - `deployment_failure`  → STT itself is broken/unconfigured (no key,
 *                            invalid key). Every voice note would fail
 *                            identically, so: silent skip + loud
 *                            operator log, no customer message, no
 *                            handoff, no slot consumed.
 */
type VoiceNoteOutcome =
  | { status: 'ok'; transcript: string }
  | { status: 'message_failure' }
  | { status: 'deployment_failure'; reason: string }

/** STT error codes that mean "the deployment is broken", not "this
 *  audio was hard". Keep in sync with FIX-review classification. */
const DEPLOYMENT_STT_CODES: ReadonlySet<string> = new Set([
  'stt_not_configured',
  'stt_invalid_key',
])

/**
 * Download a voice note from Meta (the same getMediaUrl → downloadMedia
 * pair the inbound media mirror uses) and run it through STT, all under
 * one total-operation deadline. Never throws — every failure is
 * classified into the `VoiceNoteOutcome` union so the dispatch can pick
 * the apology (per-message) or the operator log (deployment).
 *
 * On success the transcript is also persisted to the inbound message's
 * `content_text` (best-effort) so the inbox shows what the customer said
 * and later `buildConversationContext` calls include the turn.
 */
async function transcribeVoiceNote(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  conversationId: string,
  audio: { mediaId: string; mimeType?: string | null },
  inboundMessageId?: string,
): Promise<VoiceNoteOutcome> {
  // Cheap pre-check: with no STT key the whole pipeline cannot succeed,
  // so don't even pay Meta's resolve + download for every voice note.
  if (!sttConfigured()) {
    return {
      status: 'deployment_failure',
      reason: 'stt_not_configured: STT_API_KEY is not set',
    }
  }

  try {
    const { accessToken } = await loadAccountMetaCredentials(db, accountId)
    // One deadline for the WHOLE voice operation — Meta resolve, CDN
    // download and STT call. The Meta legs have no timeout of their own
    // and everything here runs inside the webhook's after() block
    // (maxDuration 60 s), so a hung CDN must not eat the budget that
    // generateReply still needs. The signal rides on all three fetches;
    // an abort surfaces as a plain rejection and degrades like any
    // other message-level STT failure.
    const deadline = AbortSignal.timeout(sttTotalTimeoutMs())
    const { url, mimeType, fileSize } = await getMediaUrl({
      mediaId: audio.mediaId,
      accessToken,
      signal: deadline,
    })

    // Guardrail: skip the download when Meta already told us the file is
    // past the STT provider's 25 MB multipart cap — the transcribe call
    // would refuse it anyway (see STT_MAX_AUDIO_BYTES).
    if (fileSize !== null && fileSize > STT_MAX_AUDIO_BYTES) {
      console.warn(
        `[ai auto-reply] voice note ${audio.mediaId} is ${fileSize} bytes — over the ${STT_MAX_AUDIO_BYTES}-byte STT cap; degrading.`,
      )
      return { status: 'message_failure' }
    }

    const { buffer, contentType } = await downloadMedia({
      downloadUrl: url,
      accessToken,
      signal: deadline,
    })
    const { text } = await transcribeAudio({
      audioBuffer: buffer,
      // Meta's message-level MIME wins (it's what the message row
      // records); the CDN's content-type is the fallback.
      mimeType: audio.mimeType ?? mimeType ?? contentType,
      signal: deadline,
    })

    const transcript = text.trim()
    if (!transcript) return { status: 'message_failure' }

    if (inboundMessageId) {
      try {
        const { error } = await db
          .from('messages')
          .update({ content_text: transcript })
          .eq('conversation_id', conversationId)
          .eq('message_id', inboundMessageId)
          // Belt: the transcript belongs on the AUDIO row this dispatch
          // is handling. Scoping by content_type means even a colliding
          // wamid on some other row can never have its text rewritten.
          .eq('content_type', 'audio')
        if (error) {
          console.warn(
            '[ai auto-reply] could not persist the voice transcript:',
            error.message,
          )
        }
      } catch (err) {
        // Persistence is for the inbox/future context only — the reply
        // still goes out with the transcript we hold in memory.
        console.warn(
          '[ai auto-reply] could not persist the voice transcript:',
          err,
        )
      }
    }

    return { status: 'ok', transcript }
  } catch (err) {
    if (
      err instanceof TranscribeError &&
      DEPLOYMENT_STT_CODES.has(err.code)
    ) {
      return {
        status: 'deployment_failure',
        reason: `${err.code}: ${err.message}`,
      }
    }
    console.warn(
      '[ai auto-reply] voice note transcription failed (degrading):',
      err instanceof Error ? err.message : err,
    )
    return { status: 'message_failure' }
  }
}

/**
 * Turn an inbound WhatsApp image into the customer's context turn, with
 * the "[Imagen adjunta: …]" marker + caption as the accompanying text
 * part (same convention as voice transcripts).
 *
 * Source preference (FIX 4b):
 *  1. The durable PUBLIC mirror URL persisted by the webhook
 *     (`messages.media_url` → `chat-media` bucket) — handed straight to
 *     the provider as an http(s) `image_url`. Zero Meta calls, zero
 *     base64, zero heap spike: the photo was already downloaded once
 *     during persistence. OpenAI/OpenAI-compatible accept an http URL in
 *     `image_url.url`; the Anthropic adapter maps it to its `url` image
 *     source (both verified 2026-12-10). A RELATIVE proxy path
 *     (`/api/whatsapp/media/<id>`) is not provider-fetchable — it falls
 *     through to leg 2.
 *  2. Download from Meta (getMediaUrl → transfer cap → downloadMedia)
 *     and inline as a base64 data URL, capped by VISION_MAX_IMAGE_BYTES.
 *
 * NEVER throws — every failure class (oversize per Meta's file_size, per
 * Content-Length, or per downloaded byte count; download/credentials
 * error; non-image MIME) returns a degraded TEXT turn carrying
 * `IMAGE_UNSEEN_NOTE`, so the model at least knows a photo arrived and
 * the dispatch keeps its contract with the webhook. One deadline
 * (`visionTotalTimeoutMs`) covers both Meta legs; they have no timeout
 * of their own and this runs inside the after() block's 60 s budget.
 */
async function buildImageTurn(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  image: {
    mediaId: string
    mimeType?: string | null
    caption?: string | null
    mediaUrl?: string | null
  },
): Promise<ChatMessage> {
  const caption = image.caption?.trim() || null
  const degrade = (mimeType?: string | null): ChatMessage => ({
    role: 'user',
    content: formatImageTurn({ mimeType, caption, imageAttached: false }),
  })

  // Leg 1 — the mirrored public URL (happy path; see the doc above).
  const mirrorUrl = image.mediaUrl?.trim() ?? ''
  if (/^https?:\/\//i.test(mirrorUrl)) {
    const mirrorMime = (image.mimeType ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    if (mirrorMime && !mirrorMime.startsWith('image/')) {
      console.warn(
        `[ai auto-reply] media ${image.mediaId} is ${mirrorMime}, not an image — degrading to text.`,
      )
      return degrade(mirrorMime)
    }
    return {
      role: 'user',
      content: [
        {
          type: 'text',
          text: formatImageTurn({
            mimeType: mirrorMime || null,
            caption,
            imageAttached: true,
          }),
        },
        { type: 'image_url', image_url: { url: mirrorUrl } },
      ],
    }
  }

  // Leg 2 — download from Meta and inline as a data URL.
  try {
    const { accessToken } = await loadAccountMetaCredentials(db, accountId)
    const deadline = AbortSignal.timeout(visionTotalTimeoutMs())
    const { url, mimeType, fileSize } = await getMediaUrl({
      mediaId: image.mediaId,
      accessToken,
      signal: deadline,
    })

    // Message-level MIME wins (it's what the message row records); the
    // CDN's content-type is the fallback. Parameters stripped.
    const mime = (image.mimeType ?? mimeType ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase()

    const cap = visionMaxImageBytes()
    // Guardrail: skip the download when Meta already reports the file
    // past the inline cap (same pattern as the STT 25 MB pre-check).
    if (fileSize !== null && fileSize > cap) {
      console.warn(
        `[ai auto-reply] image ${image.mediaId} is ${fileSize} bytes — over the ${cap}-byte vision cap; degrading to text.`,
      )
      return degrade(mime || null)
    }

    const { buffer, contentType } = await downloadMedia({
      downloadUrl: url,
      accessToken,
      signal: deadline,
      // Transfer cap: when the CDN DECLARES an oversized body the
      // download is refused pre-materialization (no heap spike). The
      // byteLength check below stays as the last line of defense for
      // chunked responses without a Content-Length header.
      maxBytes: cap,
    })
    if (buffer.byteLength > cap) {
      console.warn(
        `[ai auto-reply] image ${image.mediaId} downloaded at ${buffer.byteLength} bytes — over the ${cap}-byte vision cap; degrading to text.`,
      )
      return degrade(mime || null)
    }

    const finalMime = (mime || contentType.split(';')[0].trim().toLowerCase())
    if (!finalMime.startsWith('image/')) {
      console.warn(
        `[ai auto-reply] media ${image.mediaId} is ${finalMime}, not an image — degrading to text.`,
      )
      return degrade(finalMime || null)
    }

    return {
      role: 'user',
      content: [
        {
          type: 'text',
          text: formatImageTurn({
            mimeType: finalMime,
            caption,
            imageAttached: true,
          }),
        },
        {
          type: 'image_url',
          image_url: { url: imageDataUrl(buffer, finalMime) },
        },
      ],
    }
  } catch (err) {
    console.warn(
      '[ai auto-reply] image processing failed (degrading to text):',
      err instanceof Error ? err.message : err,
    )
    return degrade(image.mimeType ?? null)
  }
}

/**
 * The per-message STT-failure degradation path: tell the customer (in
 * Spanish — see AUDIO_STT_FAILURE_REPLY) that the voice note wasn't
 * understood, and hand the thread to a human with the same contract as
 * the model-initiated handoff below: pause the bot (sticky), leave an
 * internal summary, route to the configured handoff agent when there is
 * one.
 *
 * Ordering is deliberate:
 *  1. The `hasNewerInbound` guard (same one the normal send path uses):
 *     if the customer already followed up — typically typing the note
 *     out after getting no answer — that message's own dispatch owns
 *     the reply. An out-of-order apology would be noise, and pausing
 *     the bot here would rob the newer thread of its answer.
 *  2. The atomic slot claim FIRST: losing the cap race means the bot
 *     never speaks on this thread, so it must not be paused either —
 *     disabling before claiming left threads bot-less AND apology-less.
 *  3. Only with a claimed slot: pause + summary + assignment + send.
 */
async function degradeVoiceNoteFailure(args: {
  db: ReturnType<typeof supabaseAdmin>
  config: AiConfig
  accountId: string
  conversationId: string
  contactId: string
  configOwnerUserId: string
  inboundMessageId?: string
  messages: ChatMessage[]
  replyCount: number
  enforceQuota: boolean
}): Promise<void> {
  const {
    db,
    config,
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    messages,
    replyCount,
    enforceQuota,
  } = args

  if (
    inboundMessageId &&
    (await hasNewerInbound(db, conversationId, inboundMessageId))
  ) {
    console.info(
      `[ai auto-reply] skipping the STT-failure apology for ${inboundMessageId}: ` +
        `a newer inbound arrived on conversation ${conversationId} and its own dispatch owns the reply.`,
    )
    return
  }

  if (!enforceQuota) {
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return
  }

  const summary = buildHandoffSummary({ messages, replyCount })
  await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_disable_reason: 'handoff',
      ai_quota_paused_period: null,
      ai_handoff_summary: summary,
    })
    .eq('id', conversationId)
  if (config.handoffAgentId) {
    await db
      .from('conversations')
      .update({ assigned_agent_id: config.handoffAgentId })
      .eq('id', conversationId)
      .is('assigned_agent_id', null)
  }

  await engineSendText({
    accountId,
    userId: configOwnerUserId,
    conversationId,
    contactId,
    text: AUDIO_STT_FAILURE_REPLY,
    aiGenerated: true,
  })
}
