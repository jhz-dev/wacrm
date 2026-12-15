import {
  AiError,
  hasImageParts,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type ExecuteToolFn,
  type GenerateResult,
  type ProviderResult,
  type ToolCallRecord,
  type ToolDefinition,
} from './types'
import {
  HANDOFF_SENTINEL,
  TOOL_EXECUTION_FAILED_ES,
  TOOL_EXECUTION_FAILED_FINAL_ES,
  TOOL_EXECUTION_LIMIT_ES,
  TOOL_UNKNOWN_ES,
  TOOLS_MAX_EXECUTIONS,
  TOOLS_MAX_ITERATIONS,
  aiRequestTimeoutMs,
  toolsTurnBudgetMs,
} from './defaults'
import {
  modelSupportsVision,
  resolveVisionModel,
  stripImageParts,
} from './vision'
import { generateOpenAi } from './providers/openai'
import { generateOpenAiCompatible } from './providers/openai-compatible'
import { generateAnthropic } from './providers/anthropic'
import type { ProviderArgs } from './providers/shared'
import { loadPlatformFallbackConfig } from './platform'

/**
 * Platform-provider failures that justify ONE fallback attempt:
 * auth (401), payment/quota (402), rate limit (429), any 5xx, and
 * transport/timeout errors. Client/config errors (400 bad URL, etc.)
 * are not retried against a different provider.
 */
function isRetryablePlatformError(err: unknown): boolean {
  if (!(err instanceof AiError)) return false
  if (err.status === 401 || err.status === 402 || err.status === 429) return true
  if (err.status >= 500) return true
  return err.code === 'network_error' || err.code === 'timeout'
}

function invokeProvider(
  config: AiConfig,
  providerArgs: ProviderArgs,
): Promise<ProviderResult> {
  switch (config.provider) {
    case 'openai':
      return generateOpenAi(providerArgs)
    case 'openai_compatible':
      return generateOpenAiCompatible(providerArgs)
    case 'anthropic':
      return generateAnthropic(providerArgs)
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }
}

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
  /**
   * Tools to offer the model (T4.4). The loop only activates when BOTH
   * `tools` and `executeTool` are present — a definition list with no
   * executor is dead weight on the wire, so it's ignored (payload
   * identical to the no-tools call).
   */
  tools?: ToolDefinition[]
  /**
   * Executes a tool call requested by the model. INJECTED by the
   * caller (auto-reply wires the collections executor): `generateReply`
   * stays implementation-free — no collections, billing or DB imports —
   * which keeps the AI layer unit-testable and the domain gating
   * (module checks, tenancy) server-side where corresponde. May throw:
   * the loop converts the failure into a Spanish error result for the
   * model (bounded retry), never into a crashed generation.
   */
  executeTool?: ExecuteToolFn
  /**
   * Output-token cap for this call. Optional — defaults to
   * `MAX_OUTPUT_TOKENS` (1024) for customer replies; background jobs
   * like the rolling summary pass a smaller cap (300).
   */
  maxOutputTokens?: number
  /**
   * Per-call timeout override in ms (still capped by
   * `aiRequestTimeoutMs()`). Background memory jobs use it to stay
   * inside the webhook after() budget.
   */
  timeoutMs?: number
}

/** Sum two usage reports; null only when both are null (the tool loop
 *  burns tokens on every round and the log must record the truth). */
function addUsage(a: AiUsage | null, b: AiUsage | null): AiUsage | null {
  if (!a) return b
  if (!b) return a
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 *
 * Content-based vision routing (chain F2): when the turn set carries an
 * image and the configured model can't see it (`modelSupportsVision` —
 * unknown models count as vision-less), the call swaps to a
 * vision-capable fallback on the SAME key/endpoint. Fallback resolution
 * (`resolveVisionModel`): the account's `visionModel` → env
 * `AI_VISION_MODEL` → the OpenRouter multimodal default, gated to
 * openrouter.ai base URLs so a BYOK gateway never receives a model ID
 * that doesn't exist there. Routing lives HERE, not in auto-reply: this
 * is the single choke point that knows provider + model, so the draft
 * route, the playground and the bot all benefit, and callers can attach
 * images without knowing model capabilities. With no fallback available
 * the images are stripped into an annotated text turn (warn + "el modelo
 * no pudo ver la imagen") — never a crash.
 *
 * Tool-calling loop (T4.4): with `tools` + `executeTool`, a response
 * that requests tool calls is executed via the injected callback and
 * the results are re-fed to the model (provider-native turns) for up
 * to `TOOLS_MAX_ITERATIONS` rounds. Guardrails: a throwing tool gets a
 * Spanish error result with ONE retry, then the loop degrades to a
 * final tools-free call; exhausted rounds do the same (warn). Without
 * tools the behaviour is byte-identical to the historical single call.
 *
 * The result carries `modelUsed` — the model that actually served the
 * call — so usage logging records the truth when routing kicked in,
 * and `toolCalls` — the execution record of the loop (undefined when
 * no tool ran).
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt } = args
  let { messages } = args
  let model = config.model

  if (
    messages.some((m) => hasImageParts(m.content)) &&
    !modelSupportsVision(config.model)
  ) {
    const visionModel = resolveVisionModel(config)
    if (visionModel) {
      model = visionModel
      console.info(
        `[ai generate] ${config.model} has no vision — routing this image turn to ${visionModel}.`,
      )
    } else {
      console.warn(
        `[ai generate] ${config.model} has no vision and no fallback model applies ` +
          `(set visionModel / AI_VISION_MODEL) — stripping image parts from this call.`,
      )
      messages = stripImageParts(messages)
    }
  }

  const timeoutMs =
    args.timeoutMs !== undefined &&
    Number.isFinite(args.timeoutMs) &&
    args.timeoutMs > 0
      ? Math.min(args.timeoutMs, aiRequestTimeoutMs())
      : aiRequestTimeoutMs()
  const toolsActive =
    Boolean(args.tools && args.tools.length > 0) &&
    typeof args.executeTool === 'function'
  const knownTools = new Set((args.tools ?? []).map((t) => t.name))

  // Presupuesto global del turno CON tools (J2 FIX 2b): el timeout por
  // llamada no acota un loop de varias rondas. Efectivo =
  // min(timeout por llamada, TOOLS_TURN_BUDGET_MS); cada llamada del
  // loop recibe el remanente. Sin tools, timeout estándar intacto.
  const turnStart = Date.now()
  const turnBudgetMs = toolsActive
    ? Math.min(timeoutMs, toolsTurnBudgetMs())
    : null
  const budgetExhausted = (): boolean =>
    turnBudgetMs !== null && Date.now() - turnStart >= turnBudgetMs

  // Active provider config: starts as the resolved account config and,
  // for platform-sourced calls only, may switch ONCE to the optional
  // fallback provider (env-configured, e.g. OpenRouter) on retryable
  // failures. BYOK configs never fall back to a deployment key.
  let activeConfig = config
  let activeModel = model
  let fallbackAttempted = false
  let fallbackUsed = false

  const callProvider = async (
    msgs: ChatMessage[],
    withTools: boolean,
  ): Promise<ProviderResult> => {
    // Con tools el timeout es el remanente del presupuesto del turno
    // (piso de 1s para no abortar instantáneamente por relix); la
    // llamada final sin tools usa el timeout estándar — es la que
    // produce la respuesta que ve el cliente.
    const remainingBudget =
      withTools && turnBudgetMs !== null
        ? turnBudgetMs - (Date.now() - turnStart)
        : null
    const timeoutForCall =
      remainingBudget !== null
        ? Math.max(remainingBudget, 1_000)
        : timeoutMs
    const buildProviderArgs = (
      cfg: AiConfig,
      modelId: string,
    ): ProviderArgs => ({
      apiKey: cfg.apiKey,
      model: modelId,
      systemPrompt,
      baseUrl: cfg.baseUrl,
      messages: msgs,
      timeoutMs: timeoutForCall,
      ...(args.maxOutputTokens !== undefined
        ? { maxOutputTokens: args.maxOutputTokens }
        : {}),
      ...(withTools && toolsActive ? { tools: args.tools } : {}),
    })

    try {
      return await invokeProvider(
        activeConfig,
        buildProviderArgs(activeConfig, activeModel),
      )
    } catch (err) {
      if (
        activeConfig.source === 'platform' &&
        !fallbackAttempted &&
        isRetryablePlatformError(err)
      ) {
        fallbackAttempted = true
        const fallback = loadPlatformFallbackConfig()
        if (fallback) {
          console.warn(
            `[ai generate] platform provider failed (${err instanceof AiError ? `${err.code}/${err.status}` : 'error'}) — retrying once with the fallback provider.`,
          )
          activeConfig = fallback
          activeModel = fallback.model
          fallbackUsed = true
          return invokeProvider(
            fallback,
            buildProviderArgs(fallback, activeModel),
          )
        }
      }
      throw err
    }
  }

  let result = await callProvider(messages, true)
  let usage = result.usage
  const toolRecords: ToolCallRecord[] = []
  /** Fallos consecutivos por tool: 2 throws (original + 1 reintento)
    *  ⇒ degrade a respuesta final sin tools. Un éxito resetea. */
  const toolFailures = new Map<string, number>()
  let rounds = 0
  /** Ejecuciones REALES de executeTool en toda la generación (J2 FIX 1:
    *  tope duro TOOLS_MAX_EXECUTIONS, independiente de las rondas). */
  let executions = 0
  let degradeToTextOnly = false

  const pushToolTurn = (
    callId: string,
    record: ToolCallRecord,
  ): void => {
    toolRecords.push(record)
    messages = [
      ...messages,
      {
        role: 'tool',
        content: JSON.stringify(record.result),
        toolCallId: callId,
      },
    ]
  }

  while (toolsActive && result.toolCalls && result.toolCalls.length > 0) {
    if (rounds >= TOOLS_MAX_ITERATIONS) {
      console.warn(
        `[ai generate] tool loop agotó las ${TOOLS_MAX_ITERATIONS} iteraciones ` +
          `(modelo insiste en tools) — forzando una respuesta final sin tools.`,
      )
      degradeToTextOnly = true
      break
    }
    if (budgetExhausted()) {
      console.warn(
        `[ai generate] presupuesto del turno con tools agotado (${turnBudgetMs}ms) ` +
          `tras ${rounds} ronda(s) — forzando una respuesta final sin tools.`,
      )
      degradeToTextOnly = true
      break
    }
    rounds += 1

    // Turno assistant con los tool_calls tal cual los pidió el modelo —
    // cada adapter lo re-serializa a su wire format (tool_calls de
    // OpenAI / bloques tool_use de Anthropic).
    messages = [
      ...messages,
      {
        role: 'assistant',
        content: result.text || '',
        toolCalls: result.toolCalls,
      },
    ]

    let hardStop = false
    /** Mensaje ES para los calls que queden tras un hardStop: el de
      *  límite total cuando se agotaron las ejecuciones, el de fallo
      *  persistente cuando la tool reventó dos veces. */
    let stopMessage = TOOL_EXECUTION_FAILED_FINAL_ES
    for (const call of result.toolCalls) {
      const record: ToolCallRecord = { name: call.name, args: call.args }

      if (hardStop) {
        // Ya degradamos en esta ronda: igual hay que responder cada
        // tool_use pendiente — OpenAI exige un turno tool por call id y
        // Anthropic un tool_result por bloque, o la siguiente llamada
        // (la final) sería un 400 seguro.
        record.error = true
        record.result = {
          error: stopMessage.replace('{name}', call.name),
        }
        pushToolTurn(call.id, record)
        continue
      }

      if (!knownTools.has(call.name)) {
        // Alucinación: el modelo pidió una tool que no ofrecimos. Error
        // ES al modelo; executeTool NI se llama (defensa en profundidad:
        // el executor igual debería rechazar names desconocidos).
        console.warn(
          `[ai generate] el modelo pidió la tool inexistente "${call.name}" — se inyecta error ES.`,
        )
        record.error = true
        record.result = { error: TOOL_UNKNOWN_ES.replace('{name}', call.name) }
        pushToolTurn(call.id, record)
        continue
      }

      if (executions >= TOOLS_MAX_EXECUTIONS) {
        // J2 FIX 1: tope TOTAL alcanzado — este call (y los que sigan en
        // la ronda) NO se ejecuta; result ES de límite y degrade.
        console.warn(
          `[ai generate] límite total de ${TOOLS_MAX_EXECUTIONS} ejecuciones de tools ` +
            `alcanzado — los calls restantes no se ejecutan; respuesta final sin tools.`,
        )
        record.error = true
        record.result = { error: TOOL_EXECUTION_LIMIT_ES }
        pushToolTurn(call.id, record)
        stopMessage = TOOL_EXECUTION_LIMIT_ES
        hardStop = true
        continue
      }

      executions += 1
      try {
        record.result = await args.executeTool!(call.name, call.args)
        toolFailures.delete(call.name)
      } catch (err) {
        record.error = true
        console.error(
          `[ai generate] executeTool("${call.name}") lanzó:`,
          err instanceof Error ? err.message : err,
        )
        const failures = (toolFailures.get(call.name) ?? 0) + 1
        toolFailures.set(call.name, failures)
        if (failures >= 2) {
          // Segundo fallo (1 reintento máx): la tool no es confiable en
          // este turno — respuesta final sin tools tras contestar los
          // tool_use que queden pendientes en esta ronda.
          record.result = {
            error: TOOL_EXECUTION_FAILED_FINAL_ES.replace('{name}', call.name),
          }
          pushToolTurn(call.id, record)
          console.warn(
            `[ai generate] la tool "${call.name}" falló ${failures} veces — respuesta final sin tools.`,
          )
          hardStop = true
          continue
        }
        record.result = {
          error: TOOL_EXECUTION_FAILED_ES.replace('{name}', call.name),
        }
      }
      pushToolTurn(call.id, record)
    }

    if (hardStop) {
      degradeToTextOnly = true
      break
    }
    // Las ejecuciones de tools también consumen turno (Wompi, DB…):
    // re-chequeo el presupuesto antes de pagar otra llamada provider.
    if (budgetExhausted()) {
      console.warn(
        `[ai generate] presupuesto del turno con tools agotado (${turnBudgetMs}ms) ` +
          `tras ejecutar ${rounds} ronda(s) — forzando una respuesta final sin tools.`,
      )
      degradeToTextOnly = true
      break
    }
    result = await callProvider(messages, true)
    usage = addUsage(usage, result.usage)
  }

  if (degradeToTextOnly) {
    // Llamada final SIN tools: el proveedor ya no puede pedir más
    // ejecuciones y el modelo produce la respuesta de texto al cliente.
    result = await callProvider(messages, false)
    usage = addUsage(usage, result.usage)
  }

  return {
    ...parseGeneration(result.text, usage),
    modelUsed: activeModel,
    ...(toolRecords.length > 0 ? { toolCalls: toolRecords } : {}),
    // Only emitted when the one-shot platform fallback actually ran: the
    // normal path stays byte-compatible with callers/tests and the
    // pipeline derives attribution from the caller's config.
    ...(fallbackUsed
      ? {
          providerUsed: activeConfig.provider,
          sourceUsed: activeConfig.source,
          fallbackUsed: true,
        }
      : {}),
  }
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it). `modelUsed` is added by `generateReply`, the only
 * place that knows whether routing swapped the model.
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): Omit<GenerateResult, 'modelUsed'> {
  const handoff = raw.includes(HANDOFF_SENTINEL)
  const text = raw.split(HANDOFF_SENTINEL).join('').trim()
  return { text, handoff, usage }
}
