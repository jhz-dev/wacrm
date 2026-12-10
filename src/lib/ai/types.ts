// ============================================================
// Shared types for the AI reply assistant (bring-your-own-key).
//
// One small provider-agnostic surface so the inbox draft route and the
// inbound auto-reply bot both talk to `generateReply` without caring
// whether the account is on OpenAI or Anthropic.
// ============================================================

export type AiProvider = 'openai' | 'anthropic' | 'openai_compatible'

/**
 * Account AI setup, decrypted and ready to use. Produced by
 * `loadAiConfig` — `apiKey` is the plaintext BYO provider key
 * (stored AES-256-GCM-encrypted at rest).
 */
export interface AiConfig {
  provider: AiProvider
  model: string
  /** Base URL for OpenAI-compatible providers; null for native providers. */
  baseUrl: string | null
  apiKey: string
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

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: MessageContent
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
}

/** Outcome of a generation call. */
export interface GenerateResult {
  /** The reply text, with any handoff sentinel stripped. */
  text: string
  /** True when the model asked to hand off to a human (auto-reply mode). */
  handoff: boolean
  /** Provider token usage for this call, or null when unavailable. */
  usage: AiUsage | null
  /** The model that ACTUALLY served this call (FIX 3). Equals
    *  `config.model` except when an image turn was routed to a
    *  vision-capable fallback. Usage logging must record THIS, or cost
    *  attribution lies about which model burned the tokens. */
  modelUsed: string
}

/**
 * Typed error for every AI failure mode. `status` maps cleanly to an
 * HTTP response in the draft route; `code` lets the UI/tests branch
 * (invalid_key vs rate_limited vs timeout, etc.).
 */
export class AiError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, opts: { code?: string; status?: number } = {}) {
    super(message)
    this.name = 'AiError'
    this.code = opts.code ?? 'ai_error'
    this.status = opts.status ?? 502
  }
}
