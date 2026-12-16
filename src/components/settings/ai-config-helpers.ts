import type { AiMode, AiProvider } from '@/lib/ai/types';

/** Decide the AI mode shown in Settings. Plans without BYOK (Free,
 *  Starter, Pro) are always forced to platform — never fall back to
 *  BYOK even if platform AI is unavailable. */
export function resolveAiUiMode(input: {
  allowByok: boolean;
  platformAvailable: boolean;
  storedMode: string | null | undefined;
}): AiMode {
  if (!input.allowByok) return 'platform';
  if (input.storedMode === 'byok') return 'byok';
  return input.platformAvailable ? 'platform' : 'byok';
}

export interface AiConfigPayloadInput {
  allowByok: boolean;
  aiMode: AiMode;
  embeddingsKeyEdited: boolean;
  embeddingsKey: string;
  systemPrompt: string;
  isActive: boolean;
  autoReplyEnabled: boolean;
  maxPerConversation: number;
  handoffAgentId: string;
  quota: {
    enforcement_enabled: boolean;
    can_override_max_per_conversation: boolean;
    plan_max_per_conversation: number | null;
  } | null;
  businessMaxPerConversation: number;
  provider: AiProvider;
  model: string;
  baseUrl: string;
  keyEdited: boolean;
  apiKey: string;
}

/** Build the POST /api/ai/config body. Plans without BYOK never send
 *  provider/model/base_url/keys/embeddings fields; platform mode only
 *  sends behaviour settings. */
export function buildAiConfigPayload(
  input: AiConfigPayloadInput,
): Record<string, unknown> {
  const effectiveMode: AiMode = input.allowByok ? input.aiMode : 'platform';
  const body: Record<string, unknown> = {
    ai_mode: effectiveMode,
    system_prompt: input.systemPrompt.trim() || null,
    is_active: input.isActive,
    auto_reply_enabled: input.autoReplyEnabled,
    auto_reply_max_per_conversation: input.maxPerConversation,
    handoff_agent_id: input.handoffAgentId || null,
  };

  if (
    input.quota?.enforcement_enabled &&
    input.quota.can_override_max_per_conversation
  ) {
    const planMax = input.quota.plan_max_per_conversation ?? 10;
    body.ai_max_per_conversation_override =
      input.businessMaxPerConversation === planMax
        ? null
        : input.businessMaxPerConversation;
  }

  if (effectiveMode === 'platform') return body;

  if (input.embeddingsKeyEdited) {
    body.embeddings_api_key = input.embeddingsKey.trim() || null;
  }
  body.provider = input.provider;
  body.model = input.model.trim();
  body.base_url =
    input.provider === 'openai_compatible' ? input.baseUrl.trim() : null;
  if (input.keyEdited) body.api_key = input.apiKey.trim();
  return body;
}
