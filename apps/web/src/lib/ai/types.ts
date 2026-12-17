// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// whether the account is on OpenAI or Anthropic.
// ============================================================

export type AiProvider = 'openai' | 'anthropic' | 'openai_compatible'

/**
 * Where an account's chat calls get their provider credentials from:
 *  - `platform`: the deployment's platform key (`loadPlatformAiConfig`).
 *  - `byok`: the account's own encrypted key in `ai_configs`.
 */
export type AiMode = 'platform' | 'byok'

/** Parameterized embeddings provider endpoint config. */
export interface EmbeddingsEndpointConfig {
  baseUrl: string
  apiKey: string
  model: string
  dimensions: number
}

/** Parameterized embeddings provider config. The fields are stored on
 *  `ai_configs` (per-account BYOK) or derived from platform env. The
 *  optional `fallback` is a platform-only secondary endpoint with the
 *  same model/dimensions contract. */
export interface EmbeddingsConfig extends EmbeddingsEndpointConfig {
  fallback?: EmbeddingsEndpointConfig
}

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `loadAiConfig` — `apiKey` is the plaintext provider key (either the
 * account's BYO key, stored AES-256-GCM-encrypted at rest, or the
 * server-only platform key).
 */
export interface AiConfig {
  provider: AiProvider
  model: string
  /** Base URL for OpenAI-compatible providers; null for native providers. */
  baseUrl: string | null
  apiKey: string
  /** Credential source for this resolved config. Optional on literals
   *  built in-memory; `loadAiConfig` always sets it. */
  source?: AiMode
  /** Resolved embeddings provider (null until configured). Optional on
   *  in-memory literals; `loadAiConfig` always sets it. */
  embeddings?: EmbeddingsConfig | null
  systemPrompt: string | null
  isActive: boolean
  autoReplyEnabled: boolean
  autoReplyMaxPerConversation: number
  /** Where auto-reply hands a conversation off when the model bails: an
   *  agent's `auth.users.id`, or null to leave it unassigned (drop into
   *  the shared queue). */
  handoffAgentId: string | null
  /** Optional OpenAI-compatible key for embeddings. When set, the
   *  knowledge base is embedded and semantic retrieval turns on; when
   *  null, retrieval falls back to lexical full-text search. */
  embeddingsApiKey: string | null
  /** Optional vision-capable model for image-bearing turns (chain F2,
   *  FIX 2). NO DB column: it is set by the preset builder
   *  (`buildPresetAiConfig`) or in-memory overrides, never loaded from
   *  `ai_configs`. Takes precedence over `AI_VISION_MODEL` and the
   *  host-gated OpenRouter default — see `resolveVisionModel`. */
  visionModel?: string | null
  /** Real vendor name for attribution (openrouter, mistral, nan, openai,
   *  anthropic, or openai_compatible for unknown gateways). */
  providerName?: string
  /** Provider-specific routing options, only for OpenRouter platform
   *  configs (ZDR / data_collection / allowed providers). Never sent to
   *  other hosts or BYOK gateways. */
  providerRouting?: Record<string, unknown>
}

/**
 * A single conversation turn in the shape both providers accept.
 *
 * `content` is either a plain string (every existing caller) or an
 * array of typed parts when the turn carries media — today only text
 * and inline images (WhatsApp photo inbounds; see `vision.ts`). The
 * part shape mirrors OpenAI's Chat Completions wire format
 * (`{type:'text'}` / `{type:'image_url'}`, verified 2026-12-10 against
 * the OpenAI API reference); the Anthropic adapter re-serializes it to
 * its own image-block format. Strings stay valid everywhere, so all
 * pre-vision call sites are untouched.
 */
export interface TextContentPart {
  type: 'text'
  text: string
}

export interface ImageUrlContentPart {
  type: 'image_url'
  image_url: {
    /** https(s) URL or a `data:<mime>;base64,…` inline image. */
    url: string
    /** Optional OpenAI detail hint; omitted means provider default. */
    detail?: 'auto' | 'low' | 'high' | 'original'
  }
}

export type ContentPart = TextContentPart | ImageUrlContentPart

export type MessageContent = string | ContentPart[]

/**
 * Tool call the model asked for, normalized across providers (OpenAI
 * `tool_calls[].function` / Anthropic `tool_use` blocks). `id` is the
 * provider's call id, echoed back on the result turn so the provider
 * can pair request → response.
 */
export interface ToolCallRequest {
  id: string
  name: string
  args: Record<string, unknown>
}

/**
 * A conversation turn. Roles:
 *  - `user` / `assistant` — the historical shape (string or parts).
 *  - `assistant` + `toolCalls` — the model requested tool calls; the
 *    provider adapters re-serialize it (OpenAI `tool_calls`, Anthropic
 *    `tool_use` blocks).
 *  - `tool` + `toolCallId` — the execution result for one call, fed
 *    back to the model (OpenAI `role:'tool'`, Anthropic `tool_result`
 *    block inside a `user` turn). `content` is the JSON-stringified
 *    result.
 *
 * Tool turns only ever exist inside the `generateReply` tool loop —
 * persisted contexts never carry them, so every pre-tools call site
 * keeps working untouched.
 */
export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool'
  content: MessageContent
  /** Assistant turn only: the tool calls the model requested. */
  toolCalls?: ToolCallRequest[]
  /** `tool` turn only: the call id this result answers. */
  toolCallId?: string
}

/** True when the message carries tool-loop metadata (must never be
 *  merged with its neighbours — the ids pair 1:1 with provider turns). */
export function hasToolMeta(m: ChatMessage): boolean {
  return m.role === 'tool' || m.toolCalls !== undefined || m.toolCallId !== undefined
}

// ------------------------------------------------------------
// Tool calling (T4.4)
//
// Un subconjunto MÍNIMO y deliberado de JSON Schema: suficiente para
// los dos formatos wire (OpenAI `function.parameters` y Anthropic
// `input_schema` aceptan objetos JSON Schema planos), sin validador
// propio — la validación de verdad vive en cada executor (nunca
// confiamos en que el modelo respete el schema).
// ------------------------------------------------------------

/** Tipo escalar admitido en el schema de parámetros de una tool. */
export type ToolParamType = 'string' | 'integer' | 'number' | 'boolean'

export interface ToolPropertySchema {
  type: ToolParamType
  description?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  enum?: string[]
}

export interface ToolParametersSchema {
  type: 'object'
  properties: Record<string, ToolPropertySchema>
  required?: string[]
  additionalProperties?: boolean
}

/** Una tool que el modelo puede llamar, provider-agnostic. */
export interface ToolDefinition {
  name: string
  /** Qué hace y CUÁNDO usarla — es el prompt que guía al modelo. */
  description: string
  parameters: ToolParametersSchema
}

/**
 * Callback que ejecuta una tool. Inyectado por el caller en
 * `GenerateArgs.executeTool` — `generateReply` NO conoce
 * implementaciones (ni collections, ni billing, ni DB): el loop
 * serializa, ejecuta vía este callback y re-inyecta resultados.
 * Debe devolver un valor JSON-serializable (el resultado que ve el
 * modelo) y puede lanzar: el loop traduce el fallo a un resultado de
 * error en español con reintento acotado, nunca a una excepción.
 */
export type ExecuteToolFn = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown> | unknown

/** Registro de una ejecución, para `GenerateResult.toolCalls` (log /
 *  debugging / auditoría del turno). */
export interface ToolCallRecord {
  name: string
  args: Record<string, unknown>
  /** Resultado JSON-serializable inyectado al modelo (o el error ES). */
  result?: unknown
  /** True cuando la ejecución falló (throw) o la tool no existe. */
  error?: boolean
}

/**
 * Flatten a message's content to its text-only projection: strings pass
 * through, parts contribute their text (image parts are dropped). Used
 * wherever text is the only thing that makes sense — knowledge-base
 * retrieval queries, handoff summaries, logging.
 */
export function contentText(content: MessageContent): string {
  if (typeof content === 'string') return content
  return content
    .filter((p): p is TextContentPart => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
}

/** True when the content carries at least one image part. */
export function hasImageParts(content: MessageContent): boolean {
  return (
    Array.isArray(content) && content.some((p) => p.type === 'image_url')
  )
}

/**
 * Token counts for one provider call, normalized across OpenAI
 * (`prompt`/`completion`) and Anthropic (`input`/`output`). Null when
 * the provider didn't return usage. Logged to `ai_usage_log`.
 */
export interface AiUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** Raw text + usage a provider adapter returns before handoff parsing. */
export interface ProviderResult {
  text: string
  usage: AiUsage | null
  /** Tool calls the model requested THIS round (only parsed when the
    *  request carried `tools`; undefined otherwise). */
  toolCalls?: ToolCallRequest[]
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean
  /** Provider token usage for this call, or null when unavailable.
    *  With a tool loop, the SUM across every provider round. */
  usage: AiUsage | null
  /** The model that ACTUALLY served this call (FIX 3). Equals
    *  `config.model` except when an image turn was routed to a
    *  vision-capable fallback. Usage logging must record THIS, or cost
    *  attribution lies about which model burned the tokens. */
  modelUsed: string
  /** Every tool execution of this generation, in order (loop record
    *  for logging/audit). Undefined when no tool loop ran. */
  toolCalls?: ToolCallRecord[]
  /** Present when the call switched away from the caller's resolved
   *  platform config (one-shot fallback provider retry). Absent on the
   *  normal path, where the caller's config is still authoritative. */
  providerUsed?: AiProvider
  sourceUsed?: AiMode
  fallbackUsed?: boolean
  /** Real vendor name of the provider that served a fallback call. */
  providerNameUsed?: string
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string
  readonly status: number
  /** Raw upstream HTTP status when it differs from the mapped `status`
   *  (e.g. 402/429/5xx are surfaced as 502 for clients but need their
   *  original class for retry/failover/circuit-breaker decisions). */
  readonly upstreamStatus?: number
  constructor(
    message: string,
    opts: { code?: string; status?: number; upstreamStatus?: number } = {},
  ) {
    super(message)
    this.name = 'AiError'
    this.code = opts.code ?? 'ai_error'
    this.status = opts.status ?? 502
    this.upstreamStatus = opts.upstreamStatus
  }
}
