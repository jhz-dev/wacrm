import { describe, expect, it } from 'vitest';
import {
  buildAiConfigPayload,
  resolveAiUiMode,
} from './ai-config-helpers';

const BASE = {
  allowByok: false,
  aiMode: 'platform' as const,
  embeddingsKeyEdited: false,
  embeddingsKey: '',
  systemPrompt: ' Hola ',
  isActive: true,
  autoReplyEnabled: false,
  maxPerConversation: 10,
  handoffAgentId: '',
  quota: null,
  businessMaxPerConversation: 10,
  provider: 'openai' as const,
  model: 'gpt-x',
  baseUrl: 'https://api.openai.com/v1',
  keyEdited: false,
  apiKey: '',
};

describe('resolveAiUiMode', () => {
  it('forces platform for plans without BYOK even when platform is unavailable', () => {
    expect(
      resolveAiUiMode({
        allowByok: false,
        platformAvailable: false,
        storedMode: 'byok',
      }),
    ).toBe('platform');
  });

  it('keeps byok for Business when stored or platform unavailable', () => {
    expect(
      resolveAiUiMode({
        allowByok: true,
        platformAvailable: true,
        storedMode: 'byok',
      }),
    ).toBe('byok');
    expect(
      resolveAiUiMode({
        allowByok: true,
        platformAvailable: false,
        storedMode: null,
      }),
    ).toBe('byok');
    expect(
      resolveAiUiMode({
        allowByok: true,
        platformAvailable: true,
        storedMode: 'platform',
      }),
    ).toBe('platform');
  });
});

describe('buildAiConfigPayload', () => {
  it('plans without BYOK always send platform mode and never BYOK fields', () => {
    const body = buildAiConfigPayload({
      ...BASE,
      aiMode: 'byok',
      embeddingsKeyEdited: true,
      embeddingsKey: 'sk-emb',
      keyEdited: true,
      apiKey: 'sk-key',
      provider: 'openai_compatible',
      baseUrl: 'https://x.test/v1',
    });
    expect(body).toEqual({
      ai_mode: 'platform',
      system_prompt: 'Hola',
      is_active: true,
      auto_reply_enabled: false,
      auto_reply_max_per_conversation: 10,
      handoff_agent_id: null,
    });
    for (const field of [
      'provider',
      'model',
      'base_url',
      'api_key',
      'embeddings_api_key',
      'embedding_model',
      'embedding_dims',
    ]) {
      expect(body).not.toHaveProperty(field);
    }
  });

  it('Business BYOK sends provider/model/base_url/key/embeddings and override', () => {
    const body = buildAiConfigPayload({
      ...BASE,
      allowByok: true,
      aiMode: 'byok',
      embeddingsKeyEdited: true,
      embeddingsKey: 'sk-emb',
      keyEdited: true,
      apiKey: ' sk-key ',
      provider: 'openai_compatible',
      baseUrl: ' https://x.test/v1 ',
      quota: {
        enforcement_enabled: true,
        can_override_max_per_conversation: true,
        plan_max_per_conversation: 10,
      },
      businessMaxPerConversation: 25,
    });
    expect(body).toMatchObject({
      ai_mode: 'byok',
      provider: 'openai_compatible',
      model: 'gpt-x',
      base_url: 'https://x.test/v1',
      api_key: 'sk-key',
      embeddings_api_key: 'sk-emb',
      ai_max_per_conversation_override: 25,
    });
  });
});
