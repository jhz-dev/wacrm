import {
  AiError,
  hasImageParts,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types'
import { HANDOFF_SENTINEL, aiRequestTimeoutMs } from './defaults'
import {
  modelSupportsVision,
  resolveVisionModel,
  stripImageParts,
} from './vision'
import { generateOpenAi } from './providers/openai'
import { generateOpenAiCompatible } from './providers/openai-compatible'
import { generateAnthropic } from './providers/anthropic'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 *
 * Content-based vision routing (chain F2): when the turn set carries an
 * image and the configured model is text-only (e.g. the D7 preset's
 * deepseek chat model), the call swaps to a vision-capable fallback on
 * the SAME key/endpoint (`resolveVisionModel` — env `AI_VISION_MODEL`
 * or the OpenRouter multimodal default). Routing lives HERE, not in
 * auto-reply: this is the single choke point that knows provider +
 * model, so the draft route, the playground and the bot all benefit,
 * and callers can attach images without knowing model capabilities.
 * With no fallback available the images are stripped into an annotated
 * text turn (warn + "el modelo no pudo ver la imagen") — never a crash.
 *
 * Note: callers log usage against `config.model`; a routed call spends
 * on the fallback model instead (same account key). Accepted trade-off
 * — `ai_usage_log` has no per-call model column worth migrating here.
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
        `[ai generate] ${config.model} has no vision and no fallback model is configured ` +
          `(set AI_VISION_MODEL) — stripping image parts from this call.`,
      )
      messages = stripImageParts(messages)
    }
  }

  const timeoutMs = aiRequestTimeoutMs()
  const providerArgs = {
    apiKey: config.apiKey,
    model,
    systemPrompt,
    messages,
    timeoutMs,
    baseUrl: config.baseUrl,
  }

  let result: { text: string; usage: AiUsage | null }
  switch (config.provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs)
      break
    case 'openai_compatible':
      result = await generateOpenAiCompatible(providerArgs)
      break
    case 'anthropic':
      result = await generateAnthropic(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  return parseGeneration(result.text, result.usage)
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): GenerateResult {
  const handoff = raw.includes(HANDOFF_SENTINEL)
  const text = raw.split(HANDOFF_SENTINEL).join('').trim()
  return { text, handoff, usage }
}
