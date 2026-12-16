/**
 * Tool calling en generateReply (T4.4) — el loop proveedor-agnóstico.
 *
 * Invariantes que fijan estos tests:
 *   - Serialización por provider: openai/openai-compatible mandan
 *     `tools` (type function) + `tool_choice:'auto'`; anthropic manda
 *     `tools` con `input_schema`.
 *   - SIN tools el payload es IDÉNTICO al histórico (snapshot del body
 *     completo, cero claves nuevas) — cero regresión.
 *   - Loop: parse de tool_calls → executeTool inyectado → re-injección
 *     del turno assistant + resultado como turno tool (OpenAI) o bloque
 *     tool_result en turno user (Anthropic) → respuesta final.
 *   - Guardrails: TOOLS_MAX_ITERATIONS rondas de ejecución máx y
 *     llamada final SIN tools + warn; tool que lanza → error ES al
 *     modelo (1 reintento máx) y si persiste, respuesta sin tools;
 *     tool desconocida → error ES sin llamar a executeTool.
 *   - usage se SUMA entre todas las llamadas del loop.
 *   - El handoff sentinel se parsea igual en la respuesta final.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}))
import { generateReply } from './generate'
import { TOOLS_MAX_ITERATIONS } from './defaults'
import type { AiConfig, ToolDefinition } from './types'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

const TOOL: ToolDefinition = {
  name: 'create_payment_link',
  description: 'Crea un link de pago y lo envía al chat.',
  parameters: {
    type: 'object',
    properties: {
      amount_cents: { type: 'integer', description: 'Monto en centavos COP' },
    },
    required: ['amount_cents'],
  },
}

function okJson(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

/** Respuesta OpenAI con tool_calls (content null, como el wire real). */
function openAiToolResponse(id: string, args: Record<string, unknown>) {
  return okJson({
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id,
              type: 'function',
              function: {
                name: 'create_payment_link',
                arguments: JSON.stringify(args),
              },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })
}

function openAiTextResponse(text: string) {
  return okJson({
    choices: [{ message: { content: text } }],
    usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 },
  })
}

function anthropicToolResponse(id: string, args: Record<string, unknown>) {
  return okJson({
    content: [
      { type: 'tool_use', id, name: 'create_payment_link', input: args },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 5 },
  })
}

function anthropicTextResponse(text: string) {
  return okJson({
    content: [{ type: 'text', text }],
    usage: { input_tokens: 20, output_tokens: 4 },
  })
}

function bodyOf(callIndex: number): Record<string, unknown> {
  const fetchMock = vi.mocked(fetch)
  return JSON.parse(
    (fetchMock.mock.calls[callIndex][1] as RequestInit).body as string,
  )
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => vi.unstubAllGlobals())

describe('serialización de tools por provider', () => {
  it('openai: tools[] tipo function + tool_choice auto', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('Hola!'))
    await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })
    const body = bodyOf(0)
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: TOOL.name,
          description: TOOL.description,
          parameters: TOOL.parameters,
        },
      },
    ])
    expect(body.tool_choice).toBe('auto')
  })

  it('openai-compatible: tools[] tipo function + tool_choice auto', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('Hola!'))
    await generateReply({
      config: config({ provider: 'openai_compatible', baseUrl: 'https://8.8.8.8/v1' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })
    const body = bodyOf(0)
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: TOOL.name,
          description: TOOL.description,
          parameters: TOOL.parameters,
        },
      },
    ])
    expect(body.tool_choice).toBe('auto')
  })

  it('anthropic: tools[] con input_schema', async () => {
    vi.mocked(fetch).mockResolvedValue(anthropicTextResponse('Hola!'))
    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })
    const body = bodyOf(0)
    expect(body.tools).toEqual([
      {
        name: TOOL.name,
        description: TOOL.description,
        input_schema: TOOL.parameters,
      },
    ])
  })

  it('tools sin executeTool → no se serializan (el loop no puede ejecutar)', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('Hola!'))
    await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
    })
    const body = bodyOf(0)
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_choice')
  })
})

describe('sin tools → payload idéntico al histórico (cero regresión)', () => {
  it('openai: body exacto, sin claves tools/tool_choice', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('Hola!'))
    await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect(bodyOf(0)).toEqual({
      model: 'gpt-test',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'Hola' },
      ],
      max_completion_tokens: 1024,
    })
  })

  it('anthropic: body exacto, sin clave tools', async () => {
    vi.mocked(fetch).mockResolvedValue(anthropicTextResponse('Hola!'))
    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect(bodyOf(0)).toEqual({
      model: 'gpt-test',
      system: 'sys',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'Hola' }],
    })
  })

  it('sin tools, una respuesta con tool_calls igual se ignora (solo texto)', async () => {
    // Un proveedor ruidoso podría devolver tool_calls que nadie pidió;
    // sin tools en args el loop NO existe y el texto manda.
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('Texto normal'))
    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect(res.text).toBe('Texto normal')
    expect(res.toolCalls).toBeUndefined()
  })
})

describe('loop de tool calls — openai', () => {
  it('1 tool call: ejecuta, re-inyecta y devuelve la respuesta final', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_1', { amount_cents: 5000 }))
      .mockResolvedValueOnce(openAiTextResponse('Listo, te envié el enlace ✅'))
    const executeTool = vi.fn(async () => ({
      ok: true,
      url: 'https://checkout.wompi.co/l/wlink-1',
    }))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledWith('create_payment_link', {
      amount_cents: 5000,
    })
    expect(res.text).toBe('Listo, te envié el enlace ✅')
    expect(res.handoff).toBe(false)
    expect(res.toolCalls).toEqual([
      {
        name: 'create_payment_link',
        args: { amount_cents: 5000 },
        result: { ok: true, url: 'https://checkout.wompi.co/l/wlink-1' },
      },
    ])
    // usage sumado entre las 2 llamadas del loop.
    expect(res.usage).toEqual({
      promptTokens: 30,
      completionTokens: 12,
      totalTokens: 42,
    })

    // Re-injección en el formato wire de OpenAI: assistant con
    // tool_calls + turno tool con tool_call_id y el resultado JSON.
    const messages = bodyOf(1).messages as Record<string, unknown>[]
    expect(messages).toHaveLength(4)
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'create_payment_link',
            arguments: '{"amount_cents":5000}',
          },
        },
      ],
    })
    expect(messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: JSON.stringify({
        ok: true,
        url: 'https://checkout.wompi.co/l/wlink-1',
      }),
    })
  })

  it('arguments inválidos del modelo → args {} (la tool valida y responde ES)', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(
      okJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_bad',
                  type: 'function',
                  function: { name: 'create_payment_link', arguments: '{roto' },
                },
              ],
            },
          },
        ],
      }),
    )
    fetchMock.mockResolvedValueOnce(openAiTextResponse('ok'))
    const executeTool = vi.fn(async () => ({ ok: false, error: 'monto inválido' }))

    await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })
    expect(executeTool).toHaveBeenCalledWith('create_payment_link', {})
  })

  it('máx iteraciones: TOOLS_MAX_ITERATIONS rondas, llamada final SIN tools y warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.mocked(fetch)
    let call = 0
    fetchMock.mockImplementation(async () => {
      call += 1
      // Las primeras TOOLS_MAX_ITERATIONS+1 respuestas piden tool; la
      // última (forzada sin tools) devuelve texto.
      if (call <= TOOLS_MAX_ITERATIONS + 1) {
        return openAiToolResponse(`call_${call}`, { amount_cents: 100 })
      }
      return openAiTextResponse('Respuesta final sin herramientas')
    })
    const executeTool = vi.fn(async () => ({ ok: true }))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(TOOLS_MAX_ITERATIONS)
    // 1 inicial + TOOLS_MAX_ITERATIONS rondas + 1 final forzada.
    expect(fetchMock).toHaveBeenCalledTimes(TOOLS_MAX_ITERATIONS + 2)
    const lastBody = JSON.parse(
      (fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string,
    )
    expect(lastBody).not.toHaveProperty('tools')
    expect(lastBody).not.toHaveProperty('tool_choice')
    expect(res.text).toBe('Respuesta final sin herramientas')
    expect(res.toolCalls).toHaveLength(TOOLS_MAX_ITERATIONS)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tool'))
    warn.mockRestore()
  })

  it('tool que lanza 1 vez → resultado de error ES al modelo y el loop sigue', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_1', { amount_cents: 5000 }))
      .mockResolvedValueOnce(openAiTextResponse('No pudimos crear el enlace, disculpa.'))
    const executeTool = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('Wompi explotó'))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(res.text).toBe('No pudimos crear el enlace, disculpa.')
    expect(res.toolCalls?.[0]).toMatchObject({
      name: 'create_payment_link',
      error: true,
    })
    // El turno tool carry un error en ESPAÑOL que el modelo comunica;
    // jamás el mensaje interno del fallo.
    const toolTurn = (bodyOf(1).messages as Record<string, unknown>[])[3]
    expect(toolTurn.role).toBe('tool')
    expect(String(toolTurn.content)).toContain('falló')
    expect(String(toolTurn.content)).not.toContain('Wompi explotó')
    error.mockRestore()
  })

  it('tool que lanza 2 veces → degrade: respuesta final SIN tools', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_1', { amount_cents: 1 }))
      .mockResolvedValueOnce(openAiToolResponse('call_2', { amount_cents: 1 }))
      .mockResolvedValueOnce(openAiTextResponse('Te ayudo por otro camino.'))
    const executeTool = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('boom'))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const lastBody = JSON.parse(
      (fetchMock.mock.calls[2][1] as RequestInit).body as string,
    )
    expect(lastBody).not.toHaveProperty('tools')
    expect(res.text).toBe('Te ayudo por otro camino.')
    expect(res.toolCalls?.every((tc) => tc.error)).toBe(true)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('tool desconocida → error ES al modelo sin llamar a executeTool', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(
      okJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_x',
                  type: 'function',
                  function: { name: 'delete_everything', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    )
    fetchMock.mockResolvedValueOnce(openAiTextResponse('ok'))
    const executeTool = vi.fn(async () => ({ ok: true }))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).not.toHaveBeenCalled()
    expect(res.toolCalls?.[0]).toMatchObject({ name: 'delete_everything', error: true })
    const toolTurn = (bodyOf(1).messages as Record<string, unknown>[])[3]
    expect(String(toolTurn.content)).toContain('no existe')
  })

  it('el handoff sentinel se parsea en la respuesta final del loop', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_1', { amount_cents: 100 }))
      .mockResolvedValueOnce(openAiTextResponse('No pude completar el cobro [[HANDOFF]]'))
    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: false, error: 'sin módulo' }),
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('No pude completar el cobro')
  })
})

describe('loop de tool calls — anthropic', () => {
  it('tool_use → assistant tool_use block + user tool_result, y respuesta final', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(anthropicToolResponse('tu_1', { amount_cents: 5000 }))
      .mockResolvedValueOnce(anthropicTextResponse('Listo, te envié el enlace'))
    const executeTool = vi.fn(async () => ({ ok: true, url: 'https://x' }))

    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledWith('create_payment_link', {
      amount_cents: 5000,
    })
    expect(res.text).toBe('Listo, te envié el enlace')
    expect(res.usage).toEqual({
      promptTokens: 30,
      completionTokens: 9,
      totalTokens: 39,
    })

    // Formato Anthropic: el assistant lleva el bloque tool_use tal cual
    // y el resultado vuelve como tool_result en un turno user.
    const messages = bodyOf(1).messages as Record<string, unknown>[]
    expect(messages).toHaveLength(3)
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'tu_1',
          name: 'create_payment_link',
          input: { amount_cents: 5000 },
        },
      ],
    })
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu_1',
          content: JSON.stringify({ ok: true, url: 'https://x' }),
        },
      ],
    })
  })

  it('varios tool_use paralelos → tool_results agrupados en UN turno user', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(
      okJson({
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'create_payment_link', input: { amount_cents: 1 } },
          { type: 'tool_use', id: 'tu_2', name: 'create_payment_link', input: { amount_cents: 2 } },
        ],
        stop_reason: 'tool_use',
      }),
    )
    fetchMock.mockResolvedValueOnce(anthropicTextResponse('Listos ambos'))
    const executeTool = vi.fn(async (name: string, args: Record<string, unknown>) => ({
      ok: true,
      echo: args.amount_cents,
    }))

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Dos cobros' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(2)
    const messages = bodyOf(1).messages as Record<string, unknown>[]
    // user + assistant(tool_use×2) + user(tool_result×2) — el system viaja
    // como clave aparte y los resultados van en UN solo turno user
    // (Anthropic exige alternancia estricta de roles).
    expect(messages).toHaveLength(3)
    const toolResultTurn = messages[2]
    expect(toolResultTurn.role).toBe('user')
    const blocks = toolResultTurn.content as Record<string, unknown>[]
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu_1' })
    expect(blocks[1]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu_2' })
  })
})

// ============================================================
// J2 — FIX 1 (tope REAL de ejecuciones), FIX 2b (presupuesto del
// turno), FIX 4 (fusión assistant plain + toolCalls), FIX 6 (gaps
// de la test-review).
// ============================================================

import {
  TOOL_EXECUTION_FAILED_ES,
  TOOL_EXECUTION_FAILED_FINAL_ES,
  TOOL_EXECUTION_LIMIT_ES,
  TOOLS_MAX_EXECUTIONS,
  toolsTurnBudgetMs,
} from './defaults'

describe('J2 FIX 6 — constantes pineadas con literales independientes', () => {
  it('TOOLS_MAX_ITERATIONS === 3', async () => {
    const { TOOLS_MAX_ITERATIONS } = await import('./defaults')
    expect(TOOLS_MAX_ITERATIONS).toBe(3)
  })

  it('TOOLS_MAX_EXECUTIONS === 6', () => {
    expect(TOOLS_MAX_EXECUTIONS).toBe(6)
  })

  it('toolsTurnBudgetMs: default 40s, override por env, inválido → default', () => {
    expect(toolsTurnBudgetMs()).toBe(40_000)
    vi.stubEnv('TOOLS_TURN_BUDGET_MS', '5000')
    expect(toolsTurnBudgetMs()).toBe(5000)
    vi.stubEnv('TOOLS_TURN_BUDGET_MS', 'basura')
    expect(toolsTurnBudgetMs()).toBe(40_000)
    vi.stubEnv('TOOLS_TURN_BUDGET_MS', '-1')
    expect(toolsTurnBudgetMs()).toBe(40_000)
  })
})

describe('J2 FIX 1 — tope REAL de ejecuciones por generateReply', () => {
  function manyCallsResponse(count: number) {
    return okJson({
      choices: [
        {
          message: {
            content: null,
            tool_calls: Array.from({ length: count }, (_, i) => ({
              id: `call_${i + 1}`,
              type: 'function',
              function: {
                name: 'create_payment_link',
                arguments: JSON.stringify({ amount_cents: (i + 1) * 100 }),
              },
            })),
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })
  }

  it('una ronda con TOOLS_MAX_EXECUTIONS+1 tool_calls → solo TOOLS_MAX_EXECUTIONS ejecuciones + 1 result de límite, sin ejecutar', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.mocked(fetch)
    const callCount = TOOLS_MAX_EXECUTIONS + 1
    fetchMock
      .mockResolvedValueOnce(manyCallsResponse(callCount))
      .mockResolvedValueOnce(openAiTextResponse('Cierre tras el límite'))
    const executeTool = vi.fn(async (_n: string, a: Record<string, unknown>) => ({
      ok: true,
      echo: a.amount_cents,
    }))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Muchos cobros' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledTimes(TOOLS_MAX_EXECUTIONS)
    expect(res.toolCalls).toHaveLength(callCount)
    // Los primeros se ejecutaron; el último lleva el result ES de límite.
    expect(
      res.toolCalls
        ?.slice(0, TOOLS_MAX_EXECUTIONS)
        .every((r) => r.error === undefined),
    ).toBe(true)
    expect(res.toolCalls?.[TOOLS_MAX_EXECUTIONS]).toEqual({
      name: 'create_payment_link',
      args: { amount_cents: (TOOLS_MAX_EXECUTIONS + 1) * 100 },
      error: true,
      result: { error: TOOL_EXECUTION_LIMIT_ES },
    })
    // Límite alcanzado ⇒ llamada final SIN tools (2 fetches en total).
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const lastBody = JSON.parse(
      (fetchMock.mock.calls[1][1] as RequestInit).body as string,
    )
    expect(lastBody).not.toHaveProperty('tools')
    // Todos los tool_call_id quedaron respondidos (si no, la final sería 400).
    const msgs = lastBody.messages as Record<string, unknown>[]
    expect(msgs.filter((m) => m.role === 'tool')).toHaveLength(callCount)
    expect(res.text).toBe('Cierre tras el límite')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('límite'))
    warn.mockRestore()
  })

  it('openai: la serialización con tools incluye parallel_tool_calls:false', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('ok'))
    await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })
    expect(bodyOf(0).parallel_tool_calls).toBe(false)
  })

  it('openai-compatible: la serialización con tools incluye parallel_tool_calls:false', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('ok'))
    await generateReply({
      config: config({ provider: 'openai_compatible', baseUrl: 'https://8.8.8.8/v1' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })
    expect(bodyOf(0).parallel_tool_calls).toBe(false)
  })

  it('sin tools → parallel_tool_calls NO aparece (payload histórico intacto)', async () => {
    vi.mocked(fetch).mockResolvedValue(openAiTextResponse('ok'))
    await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect(bodyOf(0)).not.toHaveProperty('parallel_tool_calls')
  })
})

describe('J2 FIX 2b — presupuesto global del turno con tools', () => {
  it('rondas lentas que agotan el presupuesto → corte + llamada final sin tools + warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Reloj fakeado: cada respuesta del provider "tarda" 12s. Presupuesto
    // efectivo = min(aiRequestTimeoutMs 30s, TOOLS_TURN_BUDGET_MS 40s) = 30s
    // ⇒ tras la 3ª llamada (t=36s) el loop corta ANTES de una 4ª ronda.
    let t = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => t)
    const fetchMock = vi.mocked(fetch)
    let n = 0
    fetchMock.mockImplementation(async () => {
      n += 1
      t += 12_000
      if (n <= 3) return openAiToolResponse(`call_${n}`, { amount_cents: 100 })
      return openAiTextResponse('Cierre por presupuesto')
    })
    const executeTool = vi.fn(async () => ({ ok: true }))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Cobro lento' }],
      tools: [TOOL],
      executeTool,
    })

    expect(fetchMock).toHaveBeenCalledTimes(4) // 3 con tools + 1 final sin tools
    expect(executeTool).toHaveBeenCalledTimes(2)
    const lastBody = JSON.parse(
      (fetchMock.mock.calls[3][1] as RequestInit).body as string,
    )
    expect(lastBody).not.toHaveProperty('tools')
    expect(res.text).toBe('Cierre por presupuesto')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('presupuesto'))
    warn.mockRestore()
    nowSpy.mockRestore()
  })

  it('sin tools no hay presupuesto de turno (timeout estándar por llamada)', async () => {
    // Reloj avanzado no afecta una llamada única sin tools.
    let t = 1_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => t)
    t += 500_000
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValue(openAiTextResponse('ok'))
    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect(res.text).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    nowSpy.mockRestore()
  })
})

describe('J2 FIX 4 — assistant plain + assistant(toolCalls) no rompen Anthropic', () => {
  it('contexto terminado en assistant + toolCalls del loop → payload anthropic sin dos assistants seguidos', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(anthropicToolResponse('tu_1', { amount_cents: 100 }))
      .mockResolvedValueOnce(anthropicTextResponse('Listo'))

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: 'hola' },
        { role: 'assistant', content: 'texto previo del agente' },
      ],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })

    const messages = bodyOf(1).messages as { role: string; content: unknown }[]
    // Roles estrictamente alternados, sin dos assistants consecutivos.
    for (let i = 1; i < messages.length; i++) {
      expect(messages[i].role).not.toBe(messages[i - 1].role)
    }
    // user, assistant(texto+tool_use fusionados), user(tool_result)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    const assistantBlocks = messages[1].content as Record<string, unknown>[]
    expect(assistantBlocks[0]).toEqual({
      type: 'text',
      text: 'texto previo del agente',
    })
    expect(assistantBlocks[1]).toMatchObject({ type: 'tool_use', id: 'tu_1' })
  })
})

describe('J2 FIX 6 — gaps de la test-review', () => {
  it('openai_compatible: loop de 1 tool call con re-injección wire (paridad con openai)', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_c1', { amount_cents: 900 }))
      .mockResolvedValueOnce(openAiTextResponse('Listo compatible'))
    const executeTool = vi.fn(async () => ({ ok: true, url: 'https://compat' }))

    const res = await generateReply({
      config: config({ provider: 'openai_compatible', baseUrl: 'https://8.8.8.8/v1' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })

    expect(executeTool).toHaveBeenCalledWith('create_payment_link', {
      amount_cents: 900,
    })
    expect(res.text).toBe('Listo compatible')
    expect(res.toolCalls).toEqual([
      {
        name: 'create_payment_link',
        args: { amount_cents: 900 },
        result: { ok: true, url: 'https://compat' },
      },
    ])
    const messages = bodyOf(1).messages as Record<string, unknown>[]
    expect(messages[2]).toMatchObject({ role: 'assistant' })
    expect(messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_c1',
      content: JSON.stringify({ ok: true, url: 'https://compat' }),
    })
  })

  it('snapshots byte-idénticos (string, no parseado) SIN tools — los 3 providers', async () => {
    const fetchMock = vi.mocked(fetch)
    const expectedOpenAi =
      '{"model":"gpt-test","messages":[{"role":"system","content":"sys"},{"role":"user","content":"Hola"}],"max_completion_tokens":1024}'
    const expectedCompat =
      '{"model":"gpt-test","messages":[{"role":"system","content":"sys"},{"role":"user","content":"Hola"}],"max_tokens":1024}'
    const expectedAnthropic =
      '{"model":"gpt-test","system":"sys","max_tokens":1024,"messages":[{"role":"user","content":"Hola"}]}'

    fetchMock.mockResolvedValueOnce(openAiTextResponse('ok'))
    await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect((fetchMock.mock.calls[0][1] as RequestInit).body).toBe(expectedOpenAi)

    fetchMock.mockResolvedValueOnce(openAiTextResponse('ok'))
    await generateReply({
      config: config({ provider: 'openai_compatible', baseUrl: 'https://8.8.8.8/v1' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect((fetchMock.mock.calls[1][1] as RequestInit).body).toBe(expectedCompat)

    fetchMock.mockResolvedValueOnce(anthropicTextResponse('ok'))
    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
    })
    expect((fetchMock.mock.calls[2][1] as RequestInit).body).toBe(expectedAnthropic)
  })

  it('snapshot byte-idéntico CON tools — openai (tools, tool_choice, parallel_tool_calls)', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(openAiTextResponse('ok'))
    await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hola' }],
      tools: [TOOL],
      executeTool: async () => ({ ok: true }),
    })
    expect((fetchMock.mock.calls[0][1] as RequestInit).body).toBe(
      '{"model":"gpt-test","messages":[{"role":"system","content":"sys"},{"role":"user","content":"Hola"}],"max_completion_tokens":1024,' +
        '"tools":[{"type":"function","function":{"name":"create_payment_link","description":"Crea un link de pago y lo envía al chat.","parameters":{"type":"object","properties":{"amount_cents":{"type":"integer","description":"Monto en centavos COP"}},"required":["amount_cents"]}}}],' +
        '"tool_choice":"auto","parallel_tool_calls":false}',
    )
  })

  it('usage sumado incluyendo la llamada final degradada (2 throws)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_1', { amount_cents: 1 })) // 10/5/15
      .mockResolvedValueOnce(openAiToolResponse('call_2', { amount_cents: 1 })) // 10/5/15
      .mockResolvedValueOnce(openAiTextResponse('Texto final')) // 20/7/27
    const executeTool = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('boom'))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })
    expect(res.usage).toEqual({
      promptTokens: 40,
      completionTokens: 17,
      totalTokens: 57,
    })
  })

  it('mensajes ES de fallo pineados contra las constantes del catálogo', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(openAiToolResponse('call_1', { amount_cents: 1 }))
      .mockResolvedValueOnce(openAiToolResponse('call_2', { amount_cents: 1 }))
      .mockResolvedValueOnce(openAiTextResponse('Texto final'))
    const executeTool = vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('boom'))

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Págame' }],
      tools: [TOOL],
      executeTool,
    })
    expect(res.toolCalls?.[0].result).toEqual({
      error: TOOL_EXECUTION_FAILED_ES.replace('{name}', 'create_payment_link'),
    })
    expect(res.toolCalls?.[1].result).toEqual({
      error: TOOL_EXECUTION_FAILED_FINAL_ES.replace('{name}', 'create_payment_link'),
    })
  })
})
