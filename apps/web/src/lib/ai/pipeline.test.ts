import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { runAgentTurn, type AgentPipelineDeps } from './pipeline'
import type { AgentContext } from './context'
import {
  AGENT_CONTEXT_TOKEN_BUDGET,
  HANDOFF_SENTINEL,
  PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION,
  estimateMessagesTokens,
  estimateTokens,
} from './defaults'
import { PAYMENT_LINK_TOOL } from './tools/payment-link'
import { BANK_TRANSFER_REQUEST_TOOL } from './tools/bank-transfer-request'
import {
  SCHEDULING_TOOLS,
  SCHEDULING_TOOL_NAMES,
  type SchedulingPromptContext,
} from './tools/scheduling'
import {
  SCHEDULING_AVAILABLE_INSTRUCTIONS,
  SCHEDULING_UNAVAILABLE_INSTRUCTION,
} from './defaults'
import { PRICE_GUARDRAIL_RETRY_PROMPT } from './guardrails'
import {
  AiError,
  type AiConfig,
  type AiUsage,
  type GenerateResult,
} from './types'

const DB = {} as SupabaseClient

function makeConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-x',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: 'Somos Tienda X.',
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    source: 'byok',
    embeddings: null,
    ...overrides,
  }
}

const BASE_CONTEXT: AgentContext = {
  messages: [{ role: 'user', content: '¿Cuánto cuesta el plan?' }],
  summary: 'El cliente preguntó antes por el envío.',
  contactFacts: ['Cliente frecuente', 'Vive en Medellín'],
}

const USAGE_1: AiUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
const USAGE_2: AiUsage = { promptTokens: 20, completionTokens: 8, totalTokens: 28 }

function makeDeps(overrides: Partial<AgentPipelineDeps> = {}) {
  const deps: AgentPipelineDeps = {
    loadConfig: vi.fn<AgentPipelineDeps['loadConfig']>(async () => makeConfig()),
    buildAgentContext: vi.fn<AgentPipelineDeps['buildAgentContext']>(
      async () => BASE_CONTEXT,
    ),
    retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
      async () => [],
    ),
    generateReply: vi.fn<AgentPipelineDeps['generateReply']>(
      async () => ({
        text: 'Hola, ¿en qué puedo ayudarte?',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      }),
    ),
    hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => false),
    getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(async () => ({
      status: 'disconnected',
      publicKeyMasked: '',
      hasPrivateKey: false,
      hasWebhookSecret: false,
    })),
    executeCreatePaymentLink: vi.fn<
      AgentPipelineDeps['executeCreatePaymentLink']
    >(async () => ({
      ok: true,
      url: 'https://pay.example/abc',
      monto: '$ 50.000',
      enviado_al_chat: true,
    })),
    bankTransferEnabled: vi.fn<AgentPipelineDeps['bankTransferEnabled']>(
      async () => false,
    ),
    executeCreateBankTransferRequest: vi.fn<
      AgentPipelineDeps['executeCreateBankTransferRequest']
    >(async () => ({
      ok: true,
      request_id: 'req-1',
      monto: '$ 50.000',
      enviado_al_chat: true,
    })),
    schedulingGloballyEnabled: vi.fn(async () => true),
    loadSchedulingContext: vi.fn<
      AgentPipelineDeps['loadSchedulingContext']
    >(async () => null),
    executeSchedulingTool: vi.fn<
      AgentPipelineDeps['executeSchedulingTool']
    >(async () => ({
      ok: true,
      slots: [],
      timezone: 'America/Bogota',
    })),
    ...overrides,
  }
  return deps
}

const SCHEDULING_CONTEXT: SchedulingPromptContext = {
  timezone: 'America/Bogota',
  nowContext:
    'Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)',
  configured: true,
}

let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
})

describe('runAgentTurn — auto_reply mode', () => {
  it('assembles context+memory+KB, uses auto_reply prompt, returns attribution and no side effects', async () => {
    const config = makeConfig()
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico cuesta $50.000 COP.'],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'El plan básico cuesta $50.000 COP.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config,
      configOwnerUserId: 'user-1',
      inboundMessageId: 'wamid.1',
      deps,
    })

    expect(deps.buildAgentContext).toHaveBeenCalledWith(
      DB,
      'acct-1',
      'conv-1',
      'contact-1',
      {},
    )
    expect(deps.retrieveKnowledge).toHaveBeenCalledWith(
      DB,
      'acct-1',
      config,
      '¿Cuánto cuesta el plan?',
    )
    expect(deps.loadConfig).not.toHaveBeenCalled()

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.config).toBe(config)
    expect(genArgs.messages).toEqual(BASE_CONTEXT.messages)
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain('Somos Tienda X.')
    expect(genArgs.systemPrompt).toContain(HANDOFF_SENTINEL)
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(genArgs.systemPrompt).toContain('Cliente frecuente')
    expect(genArgs.systemPrompt).toContain('El cliente preguntó antes por el envío.')
    expect(genArgs.systemPrompt).toContain('Plan básico cuesta')

    expect(result).toMatchObject({
      mode: 'auto_reply',
      text: 'El plan básico cuesta $50.000 COP.',
      handoff: false,
      needsReview: false,
      reason: 'completed',
      usage: USAGE_1,
      provider: 'openai',
      source: 'byok',
      model: 'gpt-x',
      fallbackUsed: false,
      toolsEnabled: false,
      guardrail: { triggered: false, retried: false, offendingAmounts: [] },
    })
    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(1)
    expect(deps.hasModule).toHaveBeenCalledWith('acct-1', 'collections')
  })
})

describe('runAgentTurn — draft mode', () => {
  it('uses draft prompt + memory/facts, never offers tools, and does not count/send', async () => {
    const config = makeConfig()
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Horario: lunes a viernes 9 a 18.'],
      ),
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Atendemos de lunes a viernes.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'draft',
      config,
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.systemPrompt).not.toContain(HANDOFF_SENTINEL)
    expect(genArgs.systemPrompt).toContain("say you'll check and follow up")
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(genArgs.systemPrompt).toContain('Cliente frecuente')
    expect(genArgs.systemPrompt).toContain('El cliente preguntó antes por el envío.')
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(deps.hasModule).not.toHaveBeenCalled()
    expect(deps.loadConfig).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      mode: 'draft',
      text: 'Atendemos de lunes a viernes.',
      handoff: false,
      needsReview: false,
      reason: 'completed',
      provider: 'openai',
      source: 'byok',
      model: 'gpt-x',
      toolsEnabled: false,
    })
  })

  it('resolves provider config with requireActive true when config is omitted', async () => {
    const config = makeConfig()
    const deps = makeDeps({
      loadConfig: vi.fn<AgentPipelineDeps['loadConfig']>(async () => config),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Hola',
        handoff: false,
        usage: null,
        modelUsed: 'gpt-x',
      })),
    })

    await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'draft',
      deps,
    })

    expect(deps.loadConfig).toHaveBeenCalledWith(DB, 'acct-1', {
      requireActive: true,
    })
  })

  it('throws ai_not_configured when loadAiConfig returns null', async () => {
    const deps = makeDeps({
      loadConfig: vi.fn<AgentPipelineDeps['loadConfig']>(async () => null),
    })

    await expect(
      runAgentTurn({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        mode: 'draft',
        deps,
      }),
    ).rejects.toMatchObject({
      constructor: AiError,
      code: 'ai_not_configured',
      status: 400,
    })
    expect(deps.generateReply).not.toHaveBeenCalled()
  })

  it('requires conversationId outside playground mode', async () => {
    const deps = makeDeps()
    await expect(
      runAgentTurn({
        db: DB,
        accountId: 'acct-1',
        mode: 'draft',
        deps,
      }),
    ).rejects.toMatchObject({ code: 'conversation_id_required', status: 400 })
  })
})

describe('runAgentTurn — playground mode', () => {
  it('is stateless: transcript override + KB only, no DB memory/facts/tools, requireActive false', async () => {
    const config = makeConfig()
    const deps = makeDeps({
      loadConfig: vi.fn<AgentPipelineDeps['loadConfig']>(async () => config),
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico: $20.000'],
      ),
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'El plan básico vale $20.000.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })
    const transcript = [
      { role: 'user' as const, content: 'Hola' },
      { role: 'assistant' as const, content: '¡Hola!' },
      { role: 'user' as const, content: '¿Cuánto cuesta?' },
    ]

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      mode: 'playground',
      messagesOverride: transcript,
      deps,
    })

    expect(deps.loadConfig).toHaveBeenCalledWith(DB, 'acct-1', {
      requireActive: false,
    })
    expect(deps.buildAgentContext).not.toHaveBeenCalled()
    expect(deps.hasModule).not.toHaveBeenCalled()
    expect(deps.retrieveKnowledge).toHaveBeenCalledWith(
      DB,
      'acct-1',
      config,
      '¿Cuánto cuesta?',
    )

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.messages).toEqual(transcript)
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    // Playground mirrors the auto_reply prompt (handoff sentinel) but
    // never injects persisted summary/contact facts.
    expect(genArgs.systemPrompt).toContain(HANDOFF_SENTINEL)
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(genArgs.systemPrompt).not.toContain('Cliente frecuente')
    expect(genArgs.systemPrompt).not.toContain('El cliente preguntó antes')
    expect(result).toMatchObject({
      mode: 'playground',
      text: 'El plan básico vale $20.000.',
      reason: 'completed',
      handoff: false,
      provider: 'openai',
      source: 'byok',
      model: 'gpt-x',
      toolsEnabled: false,
    })
  })

  it('returns no_messages without calling retrieval or generation', async () => {
    const config = makeConfig()
    const deps = makeDeps({
      loadConfig: vi.fn<AgentPipelineDeps['loadConfig']>(async () => config),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      mode: 'playground',
      messagesOverride: [],
      deps,
    })

    expect(deps.retrieveKnowledge).not.toHaveBeenCalled()
    expect(deps.generateReply).not.toHaveBeenCalled()
    expect(deps.buildAgentContext).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      mode: 'playground',
      text: '',
      handoff: false,
      reason: 'no_messages',
      provider: 'openai',
      source: 'byok',
      model: 'gpt-x',
    })
  })
})

describe('runAgentTurn — prompt order + ~6k token budget', () => {
  it('injects facts, then summary, then KB, trimming the KB first', async () => {
    const kbSmall = 'Plan básico cuesta $50.000.'
    const kbHuge = `CHUNK_ENORME ${'y'.repeat(30_000)}`
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => [kbSmall, kbHuge],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Respuesta general.',
        handoff: false,
        usage: null,
        modelUsed: 'gpt-x',
      })),
    })

    await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    const prompt = genArgs.systemPrompt
    const factsAt = prompt.indexOf('Known facts about this customer')
    const summaryAt = prompt.indexOf('Conversation summary')
    const kbAt = prompt.indexOf('Knowledge base')
    expect(factsAt).toBeGreaterThan(-1)
    expect(summaryAt).toBeGreaterThan(factsAt)
    expect(kbAt).toBeGreaterThan(summaryAt)
    expect(prompt).toContain('Cliente frecuente')
    expect(prompt).toContain('El cliente preguntó antes por el envío.')
    expect(prompt).toContain(kbSmall)
    expect(prompt).not.toContain('CHUNK_ENORME')
    expect(estimateTokens(prompt) + estimateMessagesTokens(genArgs.messages)).toBeLessThanOrEqual(
      AGENT_CONTEXT_TOKEN_BUDGET,
    )
  })

  it('accounts for message tokens when fitting KB excerpts', async () => {
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(async () => [
        'Plan básico cuesta $50.000.',
      ]),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Respuesta.',
        handoff: false,
        usage: null,
        modelUsed: 'gpt-x',
      })),
    })
    const hugeMessages = [
      { role: 'user' as const, content: 'x'.repeat(26_000) },
    ]

    await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      messagesOverride: hugeMessages,
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.messages).toEqual(hugeMessages)
    expect(genArgs.systemPrompt).not.toContain('Plan básico cuesta $50.000.')
  })
})

describe('runAgentTurn — provider attribution', () => {
  it('reports the configured provider/source and actual modelUsed (vision routing)', async () => {
    const config = makeConfig({
      provider: 'openai_compatible',
      source: 'platform',
      model: 'primary-model',
    })
    const deps = makeDeps({
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Respuesta',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'vision-model',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config,
      deps,
    })

    expect(result).toMatchObject({
      provider: 'openai_compatible',
      providerName: 'openai_compatible',
      source: 'platform',
      model: 'vision-model',
      fallbackUsed: false,
    })
  })

  it('uses config.providerName on the normal path (platform vendor truth)', async () => {
    const config = makeConfig({
      provider: 'openai_compatible',
      providerName: 'openrouter',
      source: 'platform',
      model: 'deepseek/deepseek-v4-flash',
    })
    const deps = makeDeps({
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Respuesta',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'deepseek/deepseek-v4-flash',
      })),
    })
    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config,
      deps,
    })
    expect(result.providerName).toBe('openrouter')
  })

  it('reports actual provider/source/model when the platform fallback served the call', async () => {
    const config = makeConfig({
      provider: 'openai_compatible',
      source: 'platform',
      model: 'primary-model',
    })
    const deps = makeDeps({
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Respuesta del fallback',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'fb-model',
        providerUsed: 'anthropic',
        providerNameUsed: 'mistral',
        sourceUsed: 'platform',
        fallbackUsed: true,
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config,
      deps,
    })

    expect(result).toMatchObject({
      text: 'Respuesta del fallback',
      provider: 'anthropic',
      providerName: 'mistral',
      source: 'platform',
      model: 'fb-model',
      fallbackUsed: true,
    })
  })

  it('defaults an in-memory config without source to byok', async () => {
    const config = makeConfig({ source: undefined })
    const deps = makeDeps({
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Hola',
        handoff: false,
        usage: null,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'draft',
      config,
      deps,
    })
    expect(result.source).toBe('byok')
    expect(result.provider).toBe('openai')
    expect(result.model).toBe('gpt-x')
  })
})

describe('runAgentTurn — collections tool gating', () => {
  const WOMPI_CONNECTED: Awaited<ReturnType<AgentPipelineDeps['getWompiConfig']>> = {
    status: 'connected',
    publicKeyMasked: 'pub_test_••••••••1234',
    hasPrivateKey: true,
    hasWebhookSecret: false,
  }
  const WOMPI_DISCONNECTED: Awaited<ReturnType<AgentPipelineDeps['getWompiConfig']>> = {
    status: 'disconnected',
    publicKeyMasked: '',
    hasPrivateKey: false,
    hasWebhookSecret: false,
  }

  it('auto_reply with collections module + Wompi connected offers create_payment_link and wires the executor deps', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(
        async () => WOMPI_CONNECTED,
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Listo',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })
    const hasNewerInbound = vi.fn(async () => false)

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      inboundMessageId: 'wamid.1',
      hasNewerInbound,
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.getWompiConfig).toHaveBeenCalledWith('acct-1')
    expect(genArgs.tools).toEqual([PAYMENT_LINK_TOOL])
    expect(typeof genArgs.executeTool).toBe('function')
    expect(genArgs.systemPrompt).not.toContain(
      PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION,
    )
    expect(result.toolsEnabled).toBe(true)

    const toolResult = await genArgs.executeTool!('create_payment_link', {
      amount_cents: 5000,
    })
    expect(deps.executeCreatePaymentLink).toHaveBeenCalledWith(
      expect.objectContaining({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        senderUserId: 'user-1',
        inboundMessageId: 'wamid.1',
        hasNewerInbound,
      }),
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(toolResult).toEqual({
      ok: true,
      url: 'https://pay.example/abc',
      monto: '$ 50.000',
      enviado_al_chat: true,
    })
  })

  it('auto_reply with collections ON but Wompi NOT configured generates with no tools + unavailable prompt', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(
        async () => WOMPI_DISCONNECTED,
      ),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.getWompiConfig).toHaveBeenCalledWith('acct-1')
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(result.toolsEnabled).toBe(false)
    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(1)
  })

  it('auto_reply with collections OFF + Wompi connected generates with no tools (module fail-closed)', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => false),
      getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(
        async () => WOMPI_CONNECTED,
      ),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.getWompiConfig).not.toHaveBeenCalled()
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(result.toolsEnabled).toBe(false)
  })

  it('auto_reply with Wompi config helper failure generates with no tools (fail-closed)', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(async () => {
        throw new Error('wompi config db down')
      }),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(result.toolsEnabled).toBe(false)
  })

  it('auto_reply with Wompi status connected but no private key generates with no tools', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(async () => ({
        ...WOMPI_CONNECTED,
        hasPrivateKey: false,
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(result.toolsEnabled).toBe(false)
  })

  it('auto_reply without collections module (or module check error) generates with no tools', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => {
        throw new Error('billing down')
      }),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION)
    expect(result.toolsEnabled).toBe(false)
    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(1)
  })

  it.each(['draft', 'playground'] as const)(
    '%s never offers tools even if collections is enabled',
    async (mode) => {
      const deps = makeDeps({
        hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      })

      const result = await runAgentTurn({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        mode,
        config: makeConfig(),
        configOwnerUserId: 'user-1',
        messagesOverride: [
          { role: 'user', content: '¿Cuánto cuesta?' },
        ],
        deps,
      })

      const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
      expect(genArgs.tools).toBeUndefined()
      expect(genArgs.executeTool).toBeUndefined()
      expect(result.toolsEnabled).toBe(false)
      if (mode === 'draft') {
        // draft loads context from DB but never tools
        expect(deps.hasModule).not.toHaveBeenCalled()
      } else {
        expect(deps.hasModule).not.toHaveBeenCalled()
        expect(deps.buildAgentContext).not.toHaveBeenCalled()
      }
    },
  )
})

describe('runAgentTurn — price guardrail integration', () => {
  it('retries once with the strict prompt and accepts a grounded second reply', async () => {
    const config = makeConfig()
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico: $50.000 COP'],
      ),
      generateReply: vi
        .fn<AgentPipelineDeps['generateReply']>()
        .mockResolvedValueOnce({
          text: 'El plan cuesta $150.000.',
          handoff: false,
          usage: USAGE_1,
          modelUsed: 'm1',
        })
        .mockResolvedValueOnce({
          text: 'El plan cuesta $50.000.',
          handoff: false,
          usage: USAGE_2,
          modelUsed: 'm2',
        }),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config,
      deps,
    })

    const calls = vi.mocked(deps.generateReply).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0][0].systemPrompt).not.toContain('PRICE GUARDRAIL')
    expect(calls[1][0].systemPrompt).toContain(PRICE_GUARDRAIL_RETRY_PROMPT)
    expect(calls[1][0].messages).toEqual(calls[0][0].messages)
    expect(result).toMatchObject({
      text: 'El plan cuesta $50.000.',
      handoff: false,
      needsReview: false,
      reason: 'completed',
      usage: {
        promptTokens: USAGE_1.promptTokens + USAGE_2.promptTokens,
        completionTokens: USAGE_1.completionTokens + USAGE_2.completionTokens,
        totalTokens: USAGE_1.totalTokens + USAGE_2.totalTokens,
      },
      model: 'm2',
      guardrail: { triggered: true, retried: true, offendingAmounts: [] },
    })
  })

  it('hands off with empty text when the unsupported price persists after retry', async () => {
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico: $50.000 COP'],
      ),
      generateReply: vi
        .fn<AgentPipelineDeps['generateReply']>()
        .mockResolvedValueOnce({
          text: 'El plan cuesta $150.000.',
          handoff: false,
          usage: USAGE_1,
          modelUsed: 'm1',
        })
        .mockResolvedValueOnce({
          text: 'El plan cuesta $180.000.',
          handoff: false,
          usage: USAGE_2,
          modelUsed: 'm2',
        }),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      deps,
    })

    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({
      text: '',
      handoff: true,
      needsReview: true,
      reason: 'unsupported_price',
      guardrail: { triggered: true, retried: true, offendingAmounts: ['180000'] },
    })
    // Logs contain account id + canonical amounts only — never reply text/PII.
    const logged = warnSpy.mock.calls
      .map((call: unknown[]) => call.join(' '))
      .join('\n')
    expect(logged).toContain('180000')
    expect(logged).not.toContain('El plan cuesta')
  })

  it('flags a draft reply as needsReview + handoff when still unsupported', async () => {
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico: $50.000 COP'],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Cuesta $99.000.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'draft',
      config: makeConfig(),
      deps,
    })

    expect(result).toMatchObject({
      text: '',
      handoff: true,
      needsReview: true,
      reason: 'unsupported_price',
      guardrail: { triggered: true, retried: true, offendingAmounts: ['99000'] },
    })
  })

  it('does not retry when tools already ran (avoids duplicate side effects)', async () => {
    const toolCalls = [
      {
        name: 'create_payment_link',
        args: { amount_cents: 5000000 },
        result: { ok: true, monto: '$ 50.000', url: 'https://pay.example/x' },
      },
    ]
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico: $50.000 COP'],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Listo, son $150.000.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
        toolCalls,
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      deps,
    })

    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      text: '',
      handoff: true,
      reason: 'unsupported_price',
      toolCalls,
      guardrail: { triggered: true, retried: false, offendingAmounts: ['150000'] },
    })
  })

  it('does not retry when the price is grounded in active KB', async () => {
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => ['Plan básico: $50.000 COP'],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'El plan básico cuesta $50.000 COP.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      deps,
    })

    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      text: 'El plan básico cuesta $50.000 COP.',
      handoff: false,
      reason: 'completed',
      guardrail: { triggered: false, retried: false, offendingAmounts: [] },
    })
  })

  it('does not retry when the reply states a total derived exactly from KB prices', async () => {
    const reply = 'Tres grandes y cuatro pequeños. Total: $412.000.'
    const deps = makeDeps({
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => [
          'Menú: pequeño $13.000, mediano $80.000, grande $120.000, torta $75.000, especial $90.000.',
        ],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: reply,
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      deps,
    })

    expect(vi.mocked(deps.generateReply)).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      text: reply,
      handoff: false,
      reason: 'completed',
      guardrail: { triggered: false, retried: false, offendingAmounts: [] },
    })
  })
})

describe('runAgentTurn — handoff / empty reasons', () => {
  it('reports model_handoff when the model emitted the handoff sentinel', async () => {
    const deps = makeDeps({
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: '',
        handoff: true,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      deps,
    })
    expect(result).toMatchObject({
      text: '',
      handoff: true,
      needsReview: false,
      reason: 'model_handoff',
    })
  })

  it('reports empty_reply when generation returned no text and no handoff', async () => {
    const deps = makeDeps({
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: '   ',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'draft',
      config: makeConfig(),
      deps,
    })
    expect(result).toMatchObject({
      handoff: false,
      reason: 'empty_reply',
    })
  })

  it('supports contextOverride + messagesOverride without re-querying context', async () => {
    const context: AgentContext = {
      messages: [{ role: 'user', content: 'persisted' }],
      summary: 'Resumen inyectado',
      contactFacts: ['Hecho inyectado'],
    }
    const depGenerate = vi.fn<AgentPipelineDeps['generateReply']>(
      async (): Promise<GenerateResult> => ({
        text: 'Hola',
        handoff: false,
        usage: null,
        modelUsed: 'gpt-x',
      }),
    )
    const deps = makeDeps({ generateReply: depGenerate })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      contextOverride: context,
      messagesOverride: [
        { role: 'user', content: '[Voice note transcription] hola' },
      ],
      deps,
    })

    expect(deps.buildAgentContext).not.toHaveBeenCalled()
    const genArgs = depGenerate.mock.calls[0][0]
    expect(genArgs.messages).toEqual([
      { role: 'user', content: '[Voice note transcription] hola' },
    ])
    expect(genArgs.systemPrompt).toContain('Resumen inyectado')
    expect(genArgs.systemPrompt).toContain('Hecho inyectado')
    expect(result.reason).toBe('completed')
  })
})

describe('runAgentTurn — scheduling tool gating + prompt (S2)', () => {
  const WOMPI_CONNECTED: Awaited<ReturnType<AgentPipelineDeps['getWompiConfig']>> = {
    status: 'connected',
    publicKeyMasked: 'pub_test_••••••••1234',
    hasPrivateKey: true,
    hasWebhookSecret: false,
  }

  it('auto_reply with scheduling module + configured context offers all 7 tools, injects date/tz + instructions and wires deps', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(
        async (_acct, mod) => mod === 'scheduling',
      ),
      loadSchedulingContext: vi.fn<
        AgentPipelineDeps['loadSchedulingContext']
      >(async () => SCHEDULING_CONTEXT),
    })
    const hasNewerInbound = vi.fn(async () => false)
    const now = new Date('2026-12-18T19:30:00.000Z')

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      inboundMessageId: 'wamid.1',
      hasNewerInbound,
      now,
      deps,
    })

    expect(deps.loadSchedulingContext).toHaveBeenCalledWith(DB, 'acct-1', now)
    expect(deps.hasModule).toHaveBeenCalledWith('acct-1', 'scheduling')
    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.tools).toEqual(SCHEDULING_TOOLS)
    expect(genArgs.tools?.map((tool) => tool.name)).toEqual([
      ...SCHEDULING_TOOL_NAMES,
    ])
    expect(genArgs.tools).toHaveLength(7)
    expect(typeof genArgs.executeTool).toBe('function')
    expect(genArgs.systemPrompt).toContain(SCHEDULING_CONTEXT.nowContext)
    expect(genArgs.systemPrompt).toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS)
    expect(genArgs.systemPrompt).not.toContain(
      SCHEDULING_UNAVAILABLE_INSTRUCTION,
    )
    expect(result.toolsEnabled).toBe(true)

    const toolResult = await genArgs.executeTool!('get_availability', {
      service_id: '11111111-1111-4111-8111-111111111111',
      date: '2026-12-19',
    })
    expect(deps.executeSchedulingTool).toHaveBeenCalledWith(
      expect.objectContaining({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        senderUserId: 'user-1',
        inboundMessageId: 'wamid.1',
        hasNewerInbound,
        now,
      }),
      'get_availability',
      {
        service_id: '11111111-1111-4111-8111-111111111111',
        date: '2026-12-19',
      },
    )
    expect(toolResult).toEqual({
      ok: true,
      slots: [],
      timezone: 'America/Bogota',
    })
  })

  it('module off: never offers scheduling tools, skips context load, injects unavailable instruction', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => false),
    })
    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })
    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.hasModule).toHaveBeenCalledWith('acct-1', 'scheduling')
    expect(deps.loadSchedulingContext).not.toHaveBeenCalled()
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION)
    expect(genArgs.systemPrompt).not.toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS)
    expect(result.toolsEnabled).toBe(false)
  })

  it('global kill switch off: skips scheduling module check and tools, prompt warns unavailable', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      schedulingGloballyEnabled: vi.fn(async () => false),
    })
    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })
    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.hasModule).not.toHaveBeenCalledWith('acct-1', 'scheduling')
    expect(deps.loadSchedulingContext).not.toHaveBeenCalled()
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION)
    expect(result.toolsEnabled).toBe(false)
  })

  it('module on but scheduling unconfigured (no active service / context error) → no scheduling tools', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      loadSchedulingContext: vi.fn<
        AgentPipelineDeps['loadSchedulingContext']
      >(async () => null),
    })
    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })
    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.loadSchedulingContext).toHaveBeenCalledTimes(1)
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION)
    expect(result.toolsEnabled).toBe(false)

    const throwingDeps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      loadSchedulingContext: vi.fn<
        AgentPipelineDeps['loadSchedulingContext']
      >(async () => {
        throw new Error('db down')
      }),
    })
    const thrownResult = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps: throwingDeps,
    })
    const thrownArgs = vi.mocked(throwingDeps.generateReply).mock.calls[0][0]
    expect(thrownArgs.tools).toBeUndefined()
    expect(thrownArgs.systemPrompt).toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION)
    expect(thrownResult.toolsEnabled).toBe(false)
  })

  it('both payment + scheduling available → offers combined tools and dispatches by name', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      getWompiConfig: vi.fn<AgentPipelineDeps['getWompiConfig']>(
        async () => WOMPI_CONNECTED,
      ),
      loadSchedulingContext: vi.fn<
        AgentPipelineDeps['loadSchedulingContext']
      >(async () => SCHEDULING_CONTEXT),
    })

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      inboundMessageId: 'wamid.1',
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.tools).toEqual([PAYMENT_LINK_TOOL, ...SCHEDULING_TOOLS])
    expect(result.toolsEnabled).toBe(true)
    expect(genArgs.systemPrompt).not.toContain(
      PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION,
    )
    expect(genArgs.systemPrompt).toContain(SCHEDULING_CONTEXT.nowContext)
    expect(genArgs.systemPrompt).toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS)

    await genArgs.executeTool!('create_payment_link', { amount_cents: 5000 })
    expect(deps.executeCreatePaymentLink).toHaveBeenCalledTimes(1)
    expect(deps.executeSchedulingTool).not.toHaveBeenCalled()

    await genArgs.executeTool!('list_services', {})
    expect(deps.executeSchedulingTool).toHaveBeenCalledTimes(1)
    expect(deps.executeSchedulingTool).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acct-1', contactId: 'contact-1' }),
      'list_services',
      {},
    )

    const unknown = await genArgs.executeTool!('delete_everything', {})
    expect(unknown).toEqual({
      ok: false,
      error: expect.stringContaining('delete_everything'),
    })
  })

  it.each(['draft', 'playground'] as const)(
    '%s never loads/offers scheduling tools even if module+config would allow them',
    async (mode) => {
      const deps = makeDeps({
        hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
        loadSchedulingContext: vi.fn<
          AgentPipelineDeps['loadSchedulingContext']
        >(async () => SCHEDULING_CONTEXT),
      })
      const result = await runAgentTurn({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        mode,
        config: makeConfig(),
        configOwnerUserId: 'user-1',
        messagesOverride: [{ role: 'user', content: 'Quiero una cita' }],
        deps,
      })
      const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
      expect(deps.loadSchedulingContext).not.toHaveBeenCalled()
      expect(deps.executeSchedulingTool).not.toHaveBeenCalled()
      expect(genArgs.tools).toBeUndefined()
      expect(genArgs.executeTool).toBeUndefined()
      expect(genArgs.systemPrompt).toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION)
      expect(genArgs.systemPrompt).not.toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS)
      expect(genArgs.systemPrompt).not.toContain(SCHEDULING_CONTEXT.nowContext)
      expect(result.toolsEnabled).toBe(false)
    },
  )

  it('price guardrail trusts prices returned by scheduling tools (toolResultText)', async () => {
    const toolCalls = [
      {
        name: 'list_services',
        args: {},
        result: {
          ok: true,
          servicios: [{ id: 's1', nombre: 'Corte', precio_label: '$ 50.000' }],
        },
      },
    ]
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      loadSchedulingContext: vi.fn<
        AgentPipelineDeps['loadSchedulingContext']
      >(async () => SCHEDULING_CONTEXT),
      retrieveKnowledge: vi.fn<AgentPipelineDeps['retrieveKnowledge']>(
        async () => [],
      ),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'El corte cuesta $50.000 COP.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
        toolCalls,
      })),
    })
    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })
    expect(result.guardrail.triggered).toBe(false)
    expect(result.reason).toBe('completed')
  })
})

describe('runAgentTurn — bank transfer tool gating', () => {
  it('offers create_bank_transfer_request in auto_reply when collections + feature/flag are on', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      bankTransferEnabled: vi.fn<
        AgentPipelineDeps['bankTransferEnabled']
      >(async () => true),
      generateReply: vi.fn<AgentPipelineDeps['generateReply']>(async () => ({
        text: 'Listo',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'gpt-x',
      })),
    })
    const hasNewerInbound = vi.fn(async () => false)

    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      inboundMessageId: 'wamid.1',
      hasNewerInbound,
      deps,
    })

    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(deps.bankTransferEnabled).toHaveBeenCalledWith('acct-1', {
      userId: 'user-1',
    })
    expect(genArgs.tools).toEqual([BANK_TRANSFER_REQUEST_TOOL])
    expect(genArgs.systemPrompt).toContain(
      'create_bank_transfer_request',
    )
    expect(result.toolsEnabled).toBe(true)

    const toolResult = await genArgs.executeTool!(
      'create_bank_transfer_request',
      { amount_cents: 5000 },
    )
    expect(deps.executeCreateBankTransferRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        senderUserId: 'user-1',
        inboundMessageId: 'wamid.1',
        hasNewerInbound,
      }),
      'create_bank_transfer_request',
      { amount_cents: 5000 },
    )
    expect(toolResult).toEqual({
      ok: true,
      request_id: 'req-1',
      monto: '$ 50.000',
      enviado_al_chat: true,
    })
  })

  it('does not offer the tool when feature/flag gate is off', async () => {
    const deps = makeDeps({
      hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
      bankTransferEnabled: vi.fn<
        AgentPipelineDeps['bankTransferEnabled']
      >(async () => false),
    })
    const result = await runAgentTurn({
      db: DB,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      mode: 'auto_reply',
      config: makeConfig(),
      configOwnerUserId: 'user-1',
      deps,
    })
    const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(result.toolsEnabled).toBe(false)
  })

  it.each(['draft', 'playground'] as const)(
    '%s never offers create_bank_transfer_request',
    async (mode) => {
      const deps = makeDeps({
        hasModule: vi.fn<AgentPipelineDeps['hasModule']>(async () => true),
        bankTransferEnabled: vi.fn<
          AgentPipelineDeps['bankTransferEnabled']
        >(async () => true),
      })
      const result = await runAgentTurn({
        db: DB,
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        mode,
        config: makeConfig(),
        messagesOverride: [{ role: 'user', content: 'Hola' }],
        configOwnerUserId: 'user-1',
        deps,
      })
      const genArgs = vi.mocked(deps.generateReply).mock.calls[0][0]
      expect(genArgs.tools).toBeUndefined()
      expect(result.toolsEnabled).toBe(false)
    },
  )
})
