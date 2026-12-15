import { AiError, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  parseOpenAiToolCalls,
  providerHttpError,
  toNetworkError,
  toOpenAiTools,
  toOpenAiWireMessages,
  type ProviderArgs,
} from './shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions'

interface OpenAiResponse {
  choices?: {
    message?: {
      content?: string | null
      tool_calls?: unknown[]
    }
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

/**
 * Call OpenAI's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`). With `tools` in args the request also carries
 * `tools` + `tool_choice:'auto'` and the response may come back with
 * `tool_calls` instead of text (parsed into the provider-neutral
 * `ToolCallRequest` shape for the generate loop).
 */
export async function generateOpenAi(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs, tools } = args
  const hasTools = Boolean(tools && tools.length > 0)

  let res: Response
  try {
    res = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...toOpenAiWireMessages(mergeConsecutive(messages)),
        ],
        max_completion_tokens: args.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        // Sin tools el payload NO lleva estas claves — idéntico byte a
        // byte al formato histórico (cero regresión).
        // parallel_tool_calls:false — un tool_call por respuesta: acota
        // el daño de un modelo que quiera crear N links en una ronda
        // (J2 FIX 1; el tope duro igual vive en TOOLS_MAX_EXECUTIONS).
        ...(hasTools
          ? {
              tools: toOpenAiTools(tools!),
              tool_choice: 'auto',
              parallel_tool_calls: false,
            }
          : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError('OpenAI', res)
  }

  const data = (await res.json().catch(() => null)) as OpenAiResponse | null
  const message = data?.choices?.[0]?.message
  const text = message?.content
  const toolCalls = hasTools ? parseOpenAiToolCalls(message?.tool_calls) : undefined
  if ((!text || typeof text !== 'string' || !text.trim()) && !toolCalls) {
    throw new AiError(t('ai.emptyResponse', { provider: 'OpenAI' }), {
      code: 'empty_response',
    })
  }
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  })
  return { text: text ?? '', usage, ...(toolCalls ? { toolCalls } : {}) }
}
