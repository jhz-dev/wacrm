// ============================================================
// Shared agent turn pipeline (S6a).
//
// One orchestration path for the three AI surfaces:
//   - draft   : agent's suggested reply (DB context + memory + KB, draft prompt)
//   - auto_reply: inbound bot turn (DB context + memory + KB, auto_reply
//                 prompt, collections tool gated, guardrail)
//   - playground: stateless test chat (transcript override, KB, no DB
//                 memory/facts, auto_reply prompt)
//
// The pipeline is deliberately side-effect free beyond the injected
// read/generation dependencies:
//   - it NEVER sends WhatsApp messages;
//   - it NEVER claims/releases quota;
//   - it NEVER logs usage or updates conversation memory
//     (`updateConversationMemory` runs in the caller after a successful send);
//   - it NEVER runs lead qualification.
// The S6b wiring owns those steps, using the provider/model/usage
// attribution returned here.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'
import { loadAiConfig } from './config'
import {
  buildAgentContext,
  type AgentContext,
} from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply, type GenerateArgs } from './generate'
import {
  buildSystemPrompt,
  estimateMessagesTokens,
} from './defaults'
import { latestUserMessage } from './query'
import {
  findUnsupportedPriceReply,
  priceGuardrailRetryPrompt,
} from './guardrails'
import { hasModule } from '@/lib/billing/subscription'
import type { ModuleId } from '@/lib/billing/types'
import { getWompiConfig } from '@/lib/wompi/byoa-config'
import {
  PAYMENT_LINK_TOOL,
  executeCreatePaymentLink,
  type PaymentLinkToolDeps,
} from './tools/payment-link'
import {
  BANK_TRANSFER_REQUEST_TOOL,
  executeCreateBankTransferRequest,
  type BankTransferRequestToolDeps,
} from './tools/bank-transfer-request'
import { bankTransferEnabledForAccount } from '@/lib/payments/gate'
import {
  SCHEDULING_TOOLS,
  SCHEDULING_TOOL_NAMES,
  executeSchedulingTool,
  loadSchedulingContext,
  type SchedulingToolDeps,
} from './tools/scheduling'
import { schedulingGloballyEnabled } from '@/lib/scheduling/gate'
import {
  AiError,
  type AiConfig,
  type AiMode,
  type AiProvider,
  type AiUsage,
  type ChatMessage,
  type ExecuteToolFn,
  type GenerateResult,
  type ToolCallRecord,
  type ToolDefinition,
} from './types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

export type AgentTurnMode = 'draft' | 'auto_reply' | 'playground'

export type AgentTurnReason =
  | 'completed'
  | 'no_messages'
  | 'model_handoff'
  | 'empty_reply'
  | 'unsupported_price'

export interface AgentPipelineDeps {
  loadConfig: (
    db: SupabaseClient,
    accountId: string,
    opts?: { requireActive?: boolean },
  ) => Promise<AiConfig | null>
  buildAgentContext: typeof buildAgentContext
  retrieveKnowledge: typeof retrieveKnowledge
  generateReply: typeof generateReply
  hasModule: (accountId: string, module: ModuleId) => Promise<boolean>
  getWompiConfig: typeof getWompiConfig
  executeCreatePaymentLink: typeof executeCreatePaymentLink
  bankTransferEnabled: typeof bankTransferEnabledForAccount
  executeCreateBankTransferRequest: typeof executeCreateBankTransferRequest
  schedulingGloballyEnabled: typeof schedulingGloballyEnabled
  loadSchedulingContext: typeof loadSchedulingContext
  executeSchedulingTool: typeof executeSchedulingTool
}

export interface AgentTurnArgs {
  db: SupabaseClient
  accountId: string
  /** Required for draft/auto_reply; unused for playground. */
  conversationId?: string | null
  /** Required for contact facts + payment-link tooling (auto_reply). */
  contactId?: string | null
  mode: AgentTurnMode
  /**
   * Pre-resolved AI config. When omitted the pipeline resolves it via
   * `loadAiConfig` (requireActive false only for playground).
   */
  config?: AiConfig
  /** Override the turns sent to the model. For playground this IS the
   *  stateless transcript; for DB modes it replaces the persisted turns
   *  while keeping summary/contact facts from the context. */
  messagesOverride?: ChatMessage[]
  /** Pre-built context (avoids a duplicate context query after media
   *  preprocessing in the caller). Ignored in playground mode. */
  contextOverride?: AgentContext
  /** Passed to `buildAgentContext` (e.g. inbound image re-attached with bytes). */
  excludeMessageId?: string
  /** Auto-reply only: WhatsApp config owner / payment tool audit user. */
  configOwnerUserId?: string
  /** Auto-reply only: inbound wamid (payment tool idempotency). */
  inboundMessageId?: string | null
  /** Auto-reply only: stale-turn guard forwarded to the payment tool. */
  hasNewerInbound?: () => Promise<boolean>
  /** Injectable clock for scheduling tooling/prompt tests. */
  now?: Date
  /** Injectable dependencies for tests and alternate backends. */
  deps?: Partial<AgentPipelineDeps>
}

export interface AgentTurnGuardrailInfo {
  /** The guardrail flagged at least one unsupported amount. */
  triggered: boolean
  /** The strict single retry was attempted. */
  retried: boolean
  /** Offending amounts in the final rejected reply (empty when passed). */
  offendingAmounts: string[]
}

export interface AgentTurnResult {
  mode: AgentTurnMode
  text: string
  handoff: boolean
  /** Draft/review signal: true when the guardrail withheld a price reply. */
  needsReview: boolean
  reason: AgentTurnReason
  toolCalls?: ToolCallRecord[]
  usage: AiUsage | null
  /** Actual provider/model/source that served the final call (fallback aware). */
  provider: AiProvider
  providerName: string
  source: AiMode
  model: string
  fallbackUsed: boolean
  /** True when tools were offered to the model this turn. */
  toolsEnabled: boolean
  guardrail: AgentTurnGuardrailInfo
}

const DEFAULT_DEPS: AgentPipelineDeps = {
  loadConfig: loadAiConfig,
  buildAgentContext,
  retrieveKnowledge,
  generateReply,
  hasModule,
  getWompiConfig,
  executeCreatePaymentLink,
  bankTransferEnabled: bankTransferEnabledForAccount,
  executeCreateBankTransferRequest,
  schedulingGloballyEnabled,
  loadSchedulingContext,
  executeSchedulingTool,
}

const SCHEDULING_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  SCHEDULING_TOOL_NAMES,
)

function addUsage(a: AiUsage | null, b: AiUsage | null): AiUsage | null {
  if (!a) return b
  if (!b) return a
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

function attributionOf(
  config: AiConfig,
  result: GenerateResult,
): {
  provider: AiProvider
  providerName: string
  source: AiMode
  model: string
  fallbackUsed: boolean
} {
  return {
    provider: result.providerUsed ?? config.provider,
    providerName:
      result.providerNameUsed ?? config.providerName ?? config.provider,
    source: result.sourceUsed ?? config.source ?? 'byok',
    model: result.modelUsed,
    fallbackUsed: result.fallbackUsed === true,
  }
}

function toolResultText(result: GenerateResult): string {
  if (!result.toolCalls || result.toolCalls.length === 0) return ''
  return result.toolCalls.map((call) => JSON.stringify(call.result ?? '')).join('\n')
}

/**
 * Run one agent turn without sending messages, counting quota, logging
 * usage or touching conversation memory. Returns the final text plus
 * actual provider/model attribution, usage, tool records and handoff
 * reason for the caller (S6b) to act on.
 */
export async function runAgentTurn(args: AgentTurnArgs): Promise<AgentTurnResult> {
  const { db, accountId, mode } = args
  const deps: AgentPipelineDeps = { ...DEFAULT_DEPS, ...args.deps }
  const promptMode: 'draft' | 'auto_reply' =
    mode === 'draft' ? 'draft' : 'auto_reply'
  const conversationId = args.conversationId?.trim() || null

  if (mode !== 'playground' && !conversationId) {
    throw new AiError(t('ai.conversationIdRequired'), {
      code: 'conversation_id_required',
      status: 400,
    })
  }

  const config =
    args.config ??
    (await deps.loadConfig(db, accountId, {
      requireActive: mode !== 'playground',
    }))
  if (!config) {
    throw new AiError(t('ai.notConfigured'), {
      code: 'ai_not_configured',
      status: 400,
    })
  }

  let messages: ChatMessage[]
  let summary: string | null = null
  let contactFacts: string[] = []

  if (mode === 'playground') {
    // Stateless: never read DB memory/summary/contact facts.
    messages = args.messagesOverride ?? []
  } else {
    // Caller validated conversationId above.
    const convId = conversationId as string
    if (args.contextOverride) {
      summary = args.contextOverride.summary
      contactFacts = args.contextOverride.contactFacts
      messages = args.messagesOverride ?? args.contextOverride.messages
    } else {
      const context = await deps.buildAgentContext(
        db,
        accountId,
        convId,
        args.contactId ?? null,
        args.excludeMessageId
          ? { excludeMessageId: args.excludeMessageId }
          : {},
      )
      summary = context.summary
      contactFacts = context.contactFacts
      messages = args.messagesOverride ?? context.messages
    }
  }

  const baseAttribution = {
    provider: config.provider,
    providerName: config.providerName ?? config.provider,
    source: config.source ?? ('byok' as AiMode),
    model: config.model,
    fallbackUsed: false,
  }

  if (messages.length === 0) {
    return {
      mode,
      text: '',
      handoff: false,
      needsReview: false,
      reason: 'no_messages',
      usage: null,
      ...baseAttribution,
      toolsEnabled: false,
      guardrail: { triggered: false, retried: false, offendingAmounts: [] },
    }
  }

  // Ground the reply in active knowledge-base docs only; retrieval is
  // best-effort and degrades to lexical FTS / [] internally.
  const knowledge = await deps.retrieveKnowledge(
    db,
    accountId,
    config,
    latestUserMessage(messages),
  )

  // Tools: offered ONLY in auto_reply mode and only when their
  // server-side prerequisites pass (fail-closed). Draft and playground
  // never receive or execute side-effectful tools.
  //  - collections: module + Wompi BYOA connected.
  //  - scheduling: global flag + module + at least one active service
  //    (cheap configured check) + settings readable.
  const now = args.now ?? new Date()
  let tools: ToolDefinition[] | undefined
  let executeTool: ExecuteToolFn | undefined
  let toolsEnabled = false
  let paymentLinksAvailable = false
  let bankTransferAvailable = false
  let schedulingAvailable = false
  let schedulingNowContext: string | null = null
  if (
    mode === 'auto_reply' &&
    conversationId &&
    args.contactId &&
    args.configOwnerUserId
  ) {
    const toolList: ToolDefinition[] = []
    let paymentToolDeps: PaymentLinkToolDeps | null = null
    let bankTransferToolDeps: BankTransferRequestToolDeps | null = null
    let schedulingToolDeps: SchedulingToolDeps | null = null

    const collectionsOn = await deps
      .hasModule(accountId, 'collections')
      .catch(() => false)
    if (collectionsOn) {
      const wompiConnected = await deps
        .getWompiConfig(accountId)
        .then((view) => view.status === 'connected' && view.hasPrivateKey)
        .catch(() => false)
      if (wompiConnected) {
        paymentToolDeps = {
          db,
          accountId,
          conversationId,
          contactId: args.contactId,
          senderUserId: args.configOwnerUserId,
          inboundMessageId: args.inboundMessageId ?? null,
          ...(args.inboundMessageId && args.hasNewerInbound
            ? { hasNewerInbound: args.hasNewerInbound }
            : {}),
        }
        toolList.push(PAYMENT_LINK_TOOL)
        paymentLinksAvailable = true
      }

      const bankTransferOn = await deps
        .bankTransferEnabled(accountId, { userId: args.configOwnerUserId })
        .catch(() => false)
      if (bankTransferOn) {
        bankTransferToolDeps = {
          db,
          accountId,
          conversationId,
          contactId: args.contactId,
          senderUserId: args.configOwnerUserId,
          inboundMessageId: args.inboundMessageId ?? null,
          ...(args.inboundMessageId && args.hasNewerInbound
            ? { hasNewerInbound: args.hasNewerInbound }
            : {}),
        }
        toolList.push(BANK_TRANSFER_REQUEST_TOOL)
        bankTransferAvailable = true
      }
    }

    const schedulingOn = (await deps.schedulingGloballyEnabled({
      accountId,
      ...(args.configOwnerUserId
        ? { userId: args.configOwnerUserId }
        : {}),
    }))
      ? await deps.hasModule(accountId, 'scheduling').catch(() => false)
      : false
    if (schedulingOn) {
      const schedulingContext = await deps
        .loadSchedulingContext(db, accountId, now)
        .catch(() => null)
      if (schedulingContext && schedulingContext.configured) {
        schedulingAvailable = true
        schedulingNowContext = schedulingContext.nowContext
        schedulingToolDeps = {
          db,
          accountId,
          conversationId,
          contactId: args.contactId,
          senderUserId: args.configOwnerUserId,
          inboundMessageId: args.inboundMessageId ?? null,
          now,
          ...(args.inboundMessageId && args.hasNewerInbound
            ? { hasNewerInbound: args.hasNewerInbound }
            : {}),
        }
        toolList.push(...SCHEDULING_TOOLS)
      }
    }

    if (toolList.length > 0) {
      const paymentDeps = paymentToolDeps
      const bankTransferDeps = bankTransferToolDeps
      const schedDeps = schedulingToolDeps
      tools = toolList
      toolsEnabled = true
      executeTool = async (name, toolArgs) => {
        if (name === PAYMENT_LINK_TOOL.name && paymentDeps) {
          return deps.executeCreatePaymentLink(paymentDeps, name, toolArgs)
        }
        if (name === BANK_TRANSFER_REQUEST_TOOL.name && bankTransferDeps) {
          return deps.executeCreateBankTransferRequest(
            bankTransferDeps,
            name,
            toolArgs,
          )
        }
        if (SCHEDULING_TOOL_NAME_SET.has(name) && schedDeps) {
          return deps.executeSchedulingTool(schedDeps, name, toolArgs)
        }
        return {
          ok: false,
          error: `La herramienta "${name}" no existe en este negocio. Responde al cliente sin usar herramientas.`,
        }
      }
    }
  }

  // Rebuild the prompt (with the same ~6k input budget) so the strict
  // price-guardrail retry gets only the extra instruction appended.
  const buildPrompt = (extraInstruction?: string): string => {
    const prompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: promptMode,
      knowledge,
      summary: mode === 'playground' ? null : summary,
      contactFacts: mode === 'playground' ? [] : contactFacts,
      messageTokens: estimateMessagesTokens(messages),
      paymentLinksAvailable,
      bankTransferAvailable,
      schedulingAvailable,
      schedulingNowContext,
    })
    return extraInstruction ? `${prompt}\n\n${extraInstruction}` : prompt
  }

  const generateArgs: GenerateArgs = {
    config,
    systemPrompt: buildPrompt(),
    messages,
    featureFlagContext: {
      accountId,
      ...(args.configOwnerUserId
        ? { userId: args.configOwnerUserId }
        : {}),
    },
    ...(tools ? { tools } : {}),
    ...(executeTool ? { executeTool } : {}),
  }

  let current = await deps.generateReply(generateArgs)
  let usage = current.usage
  let fallbackUsed = current.fallbackUsed === true
  let attribution = attributionOf(config, current)

  let guardrailTriggered = false
  let guardrailRetried = false
  let offendingAmounts: string[] = []

  const initialCheck = findUnsupportedPriceReply(current.text, knowledge, {
    trustedContext: toolResultText(current) || null,
  })

  if (initialCheck.flagged) {
    guardrailTriggered = true
    offendingAmounts = initialCheck.offendingAmounts
    const hadToolCalls = Boolean(current.toolCalls && current.toolCalls.length > 0)

    if (!hadToolCalls) {
      // One strict retry; never retry when tools already ran (a second
      // provider call could duplicate side effects like payment links).
      guardrailRetried = true
      console.warn(
        `[ai pipeline] unsupported price in ${mode} reply for account ${accountId} ` +
          `(amounts: ${offendingAmounts.join(', ')}) — retrying once with strict prompt.`,
      )
      const retry = await deps.generateReply({
        ...generateArgs,
        systemPrompt: buildPrompt(priceGuardrailRetryPrompt(promptMode)),
      })
      usage = addUsage(usage, retry.usage)
      fallbackUsed = fallbackUsed || retry.fallbackUsed === true
      const retryAttribution = attributionOf(config, retry)
      attribution = {
        provider: retryAttribution.provider,
        providerName: retryAttribution.providerName,
        source: retryAttribution.source,
        model: retryAttribution.model,
        fallbackUsed,
      }
      current = retry

      const retryCheck = findUnsupportedPriceReply(current.text, knowledge, {
        trustedContext: toolResultText(current) || null,
      })
      if (retryCheck.flagged) {
        offendingAmounts = retryCheck.offendingAmounts
      } else {
        offendingAmounts = []
      }
      const finalStillUnsupported = retryCheck.flagged

      if (finalStillUnsupported) {
        console.warn(
          `[ai pipeline] unsupported price persisted after retry in ${mode} for account ${accountId} ` +
            `(amounts: ${offendingAmounts.join(', ')}) — handing off.`,
        )
      }

      return buildResult({
        mode,
        current,
        usage,
        attribution,
        fallbackUsed,
        toolsEnabled,
        guardrailTriggered,
        guardrailRetried,
        offendingAmounts,
        stillUnsupported: finalStillUnsupported,
      })
    }

    console.warn(
      `[ai pipeline] unsupported price after tool use in ${mode} reply for account ${accountId} ` +
        `(amounts: ${offendingAmounts.join(', ')}) — handing off.`,
    )
  }

  return buildResult({
    mode,
    current,
    usage,
    attribution,
    fallbackUsed,
    toolsEnabled,
    guardrailTriggered,
    guardrailRetried,
    offendingAmounts,
    stillUnsupported: initialCheck.flagged,
  })
}

function buildResult(input: {
  mode: AgentTurnMode
  current: GenerateResult
  usage: AiUsage | null
  attribution: {
    provider: AiProvider
    providerName: string
    source: AiMode
    model: string
    fallbackUsed: boolean
  }
  fallbackUsed: boolean
  toolsEnabled: boolean
  guardrailTriggered: boolean
  guardrailRetried: boolean
  offendingAmounts: string[]
  stillUnsupported: boolean
}): AgentTurnResult {
  const {
    mode,
    current,
    usage,
    attribution,
    fallbackUsed,
    toolsEnabled,
    guardrailTriggered,
    guardrailRetried,
    offendingAmounts,
    stillUnsupported,
  } = input

  let text = current.text
  let handoff = current.handoff
  let reason: AgentTurnReason = 'completed'
  let needsReview = false

  if (stillUnsupported) {
    // Never let an unsupported price reach the customer (or draft box).
    text = ''
    handoff = true
    reason = 'unsupported_price'
    needsReview = true
  } else if (handoff) {
    reason = 'model_handoff'
  } else if (!text.trim()) {
    reason = 'empty_reply'
  }

  return {
    mode,
    text,
    handoff,
    needsReview,
    reason,
    ...(current.toolCalls && current.toolCalls.length > 0
      ? { toolCalls: current.toolCalls }
      : {}),
    usage,
    provider: attribution.provider,
    providerName: attribution.providerName,
    source: attribution.source,
    model: attribution.model,
    fallbackUsed,
    toolsEnabled,
    guardrail: {
      triggered: guardrailTriggered,
      retried: guardrailRetried,
      offendingAmounts: stillUnsupported ? offendingAmounts : [],
    },
  }
}
