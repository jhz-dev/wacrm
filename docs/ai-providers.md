# AI providers: per-account setup and the chatteo preset

Every chatteo account brings its own AI key (BYO-key). The config lives in
one `ai_configs` row per account (key encrypted at rest) and is loaded by
`loadAiConfig` (`src/lib/ai/config.ts`) for both the inbox draft route
and the inbound auto-reply bot. There is no deployment-wide AI key:
`loadAiConfig` returns `null` when the row or the key is missing, and
callers treat that as "AI is not available".

## The chatteo preset (decision D7)

Production runs on **OpenRouter** through the `openai_compatible`
provider, starting on the cheapest tier (**DeepSeek V4 Flash**). The
canonical values live in `src/lib/ai/presets.ts`:

| Field | Value | Notes |
| --- | --- | --- |
| `provider` | `openai_compatible` | Generic OpenAI-compatible adapter |
| `baseUrl` | `https://openrouter.ai/api/v1` | The adapter appends `/chat/completions` itself — never store the full endpoint, and never double the `/v1` |
| `model` | `deepseek/deepseek-v4-flash` | Any OpenRouter model ID works; see "Changing the model" below |
| `systemPrompt` | Colombian-Spanish base prompt | Business identity is the `{{NOMBRE_NEGOCIO}}` placeholder |

The prompt ships with hard guardrails: never invent prices or promise
what the business doesn't offer, hand off to a human for legal/medical
topics or sensitive payments, warm and direct Colombian tone. It is
stored as the account's `system_prompt`, so the fixed scaffold in
`buildSystemPrompt` (injection guard, handoff sentinel protocol,
knowledge-base handling) still applies on top of it.

### Accounts without an `ai_configs` row

The preset is the **documented fallback for onboarding**, not a runtime
fallback inside `loadAiConfig` (that contract intentionally treats a
missing row/key as "not configured", and the preset ships no secret).
Onboarding — or an admin — materializes the row with:

```ts
import { buildPresetAiConfig, buildChatteoSystemPrompt } from '@/lib/ai/presets'

const config = buildPresetAiConfig(accountOpenRouterKey, {
  systemPrompt: buildChatteoSystemPrompt('Frigoriferia Doña Marta'),
})
// persist through Settings → AI / POST /api/ai/config (key gets encrypted)
```

`buildPresetAiConfig` defaults are conservative: `isActive` on (a key
was supplied on purpose), `autoReplyEnabled` off until the account
explicitly opts in, handoff to the shared queue.

## Per-account setup (Settings → AI)

1. **Get a key.** For the preset: create an OpenRouter key at
   <https://openrouter.ai/keys> (`sk-or-v1-…`) and add credit. Native
   providers also work: OpenAI (`sk-…`) or Anthropic (`sk-ant-…`).
2. **Pick the provider.**
   - `OpenAI` or `Anthropic` — leave Base URL empty; the default model
     is pre-filled and editable.
   - `OpenAI-compatible` — enter the Base URL. For OpenRouter:
     `https://openrouter.ai/api/v1`. (Ollama, Groq, OpenAI-compatible
     gateways, etc. work the same way with their own base URL; plain
     `http://` requires the host in `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS`.)
3. **Enter the key** and, optionally, the embeddings key (an
   OpenAI-compatible embeddings endpoint; without it the knowledge base
   falls back to lexical search).
4. **Write the business context** (system prompt), or start from
   `buildChatteoSystemPrompt(businessName)`.
5. **Test key** runs one tiny generation (`validateAiCredentials`)
   before saving — the same verify-before-save discipline as the
   WhatsApp/Meta config. Then flip the master switch (`is_active`) and,
   separately, auto-reply.

## Changing the model without touching code

The model ID is free text by design (`AI_PROVIDER_DEFAULT_MODEL` and
`PRESET_CHATTEO.model` are starting points, never allow-lists):

- **Per account:** Settings → AI → Model, or `POST /api/ai/config`.
  On OpenRouter, any `author/model` slug from
  <https://openrouter.ai/models> works — e.g. swap
  `deepseek/deepseek-v4-flash` for a pricier model during a promo, or
  back down when costs climb. No deploy needed.
- **Platform-wide default:** only if the D7 decision changes, update
  `PRESET_CHATTEO.model` in `src/lib/ai/presets.ts` (one line, covered
  by `presets.test.ts`).

## Where things live

| Concern | File |
| --- | --- |
| Generic tunables + prompt scaffold (upstream) | `src/lib/ai/defaults.ts` |
| chatteo preset, es-CO prompt, config builder | `src/lib/ai/presets.ts` |
| Load/decrypt the account config | `src/lib/ai/config.ts` |
| Provider adapters + base-URL normalization | `src/lib/ai/providers/` |
| Persist/read config | `src/app/api/ai/config/route.ts` |
