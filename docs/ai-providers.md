# AI providers: platform, BYOK and operations

Chatteo supports two credential sources, resolved per account by
`loadAiConfig` (`apps/web/src/lib/ai/config.ts`):

- **Platform AI (`source: 'platform'`)**: enabled when
  `AI_PLATFORM_ENABLED=true`. Uses the deployment's server-only keys
  (never exposed to the client) and the commercial defaults below.
- **BYOK (`source: 'byok'`)**: the account's own encrypted key in
  `ai_configs` (Settings → AI Assistant). BYOK never falls back to a
  platform key and never shares the platform circuit breaker.

With `AI_PLATFORM_ENABLED` off/unset, the legacy BYOK-only behavior is
unchanged for BYOK-allowed plans.

### Plan policy: BYOK is Business-only (migration 106)

`plans.allow_byok` is true only for Business; Free, Starter and Pro are
platform-only.

- Runtime: `loadAiConfig` and `resolveEmbeddingsConfig` consult
  `account_allows_byok(account_id)` (SECURITY DEFINER, service_role-only,
  fail-closed) before using stored BYOK keys. When false, stored chat and
  embeddings keys are ignored and never decrypted; platform config is used, or
  `null` if platform AI is disabled. A Business account is the only way to get
  `source: 'byok'`, and BYOK still never falls back to a platform key.
- API: `GET /api/ai/config` returns `allow_byok` (top-level and in `quota`) and
  reports `ai_mode: 'platform'` (with no BYOK fields and `has_*_key: false`)
  when a stored row is BYOK but the plan disallows it. `POST /api/ai/config`
  returns 403 `byok_not_allowed` for BYOK mode or any BYOK field on plans
  without BYOK; platform saves clear stored BYOK columns. `POST /api/ai/test`
  returns 403 before validating/decrypting for plans without BYOK.
- UI: Settings → AI Assistant hides the BYOK mode/provider/model/base_url/key/
  embeddings/test controls and shows that Chatteo AI is included in the plan;
  Business keeps the advanced BYOK flow.

## Commercial architecture (defaults in code)

| Concern | Primary | Fallback |
| --- | --- | --- |
| Chat | OpenRouter `https://openrouter.ai/api/v1`, `deepseek/deepseek-v4-flash` | Mistral `https://api.mistral.ai/v1` (or `https://api.eu.mistral.ai/v1`), `mistral-small-latest` |
| Embeddings (KB) | OpenAI `https://api.openai.com/v1`, `text-embedding-3-small`, 1536 dims | Optional OpenAI-compatible endpoint (same model/dims), e.g. OpenRouter `openai/text-embedding-3-small` |
| Vision (image turns) | `google/gemini-3.8-flash` (cheaper alternative: `qwen/qwen3.8-flash`) | — |
| Speech-to-text (STT) | OpenRouter `openai/whisper-large-v3` | Optional Mistral `voxtral-mini-transcribe-3` |

The chat adapter is `openai_compatible`; BYOK accounts can still use
native `openai` / `anthropic`. All endpoints/models are env-driven and
overridable without code changes.

### Host-aware keys (never leak NAN key)

Keys are resolved by target host:

- Explicit env (`AI_PLATFORM_API_KEY`, `AI_EMBEDDINGS_API_KEY`,
  `STT_API_KEY`, `AI_PLATFORM_FALLBACK_API_KEY`, …) wins.
- Host-scoped aliases: `OPENROUTER_API_KEY` only for `openrouter.ai`;
  `MISTRAL_API_KEY` only for `*.mistral.ai`.
- `NAN_API_KEY` is **only** ever sent to `*.nan.builders`. It remains a
  dev/zero-downtime legacy compatibility mode: with `AI_PLATFORM_ENABLED=true`,
  `NAN_API_KEY` set, and no commercial `AI_PLATFORM_*` / `AI_EMBEDDINGS_*`
  envs, the platform uses NAN `deepseek-v4-flash` + `qwen3-embedding`
  (4096) and logs a one-time warning. If a non-NAN base URL is set and
  only `NAN_API_KEY` exists, config resolves to `null` (fail-closed)
  rather than sending the NAN key to another provider.
- Embeddings: `AI_PLATFORM_API_KEY`/OpenRouter key is reused only when
  the embeddings base URL itself is `openrouter.ai`; against
  `api.openai.com` a separate `AI_EMBEDDINGS_API_KEY` is required.
  Without embeddings config the KB falls back to lexical full-text
  search.

NAN is for local/dev only (or temporary zero-downtime compatibility)
until a written commercial agreement exists; remove `NAN_API_KEY` from
production after the cutover is verified.

### OpenRouter ZDR and attribution

For `openrouter.ai` hosts only, platform chat/embeddings/STT requests
send `provider: { zdr: true, data_collection: 'deny', ...(only if
AI_PLATFORM_PROVIDER_ONLY) }` by default (`AI_PLATFORM_ZDR=false` turns
it off), plus attribution headers `HTTP-Referer` and
`X-OpenRouter-Title`/`X-Title` (defaults `https://chatteo.co` /
`Chatteo`, overridable via `AI_PLATFORM_ATTRIBUTION_URL` /
`AI_PLATFORM_ATTRIBUTION_TITLE`). Requests to Mistral/BYOK/other hosts
never receive OpenRouter-only body/headers.

Strict ZDR also requires configuring **ZDR only** in the OpenRouter
account privacy settings (request params are OR'd with account/guardrail
settings) and accepting legal exceptions such as CSAM screening. See
`docs/ai-subprocessors.md`.

### Circuit breaker and failover

`apps/web/src/lib/ai/resilience.ts` keeps an in-memory breaker per process
(provider + host + model + primary/fallback):

- `AI_BREAKER_THRESHOLD` (3), `AI_BREAKER_COOLDOWN_MS` (300000),
  `AI_BREAKER_AUTH_COOLDOWN_MS` (900000 for 401/402). The breaker
  on/off switch is the DB flag `ai_breaker_enabled` (registry default
  true; resolved asynchronously once per generate/embeddings call chain;
  see [docs/feature-flags.md](./feature-flags.md)).
- Only platform calls use the breaker/fallback. BYOK never falls back
  to a platform key.
- After a retryable primary failure the fallback is tried once; while
  the primary circuit is open the next calls go directly to the healthy
  fallback. When both are unavailable generation fails with a
  controlled `providers_unavailable` (503) error.
- In auto-reply, a total generation failure releases claimed quota,
  pauses the conversation with a controlled handoff (no outbound
  message, sanitized log with ids + code only), so the next inbound
  does not retry silently.
- Breaker state is per instance (not shared across Render processes);
  a restart/redeploy resets it. Embeddings/STT have their own fallback
  path with the same breaker.

## Cost attribution and estimates (migration 095)

`ai_usage_log` stores one row per chat call (auto-reply, draft,
qualification) with:

- `source` (`platform` | `byok`, null on legacy rows)
- `provider_used` (real vendor: `openrouter`, `mistral`, `openai`, …)
- `fallback_used` (boolean, default false)
- `cost_usd`, `cost_cop`, `usd_cop_rate` (nullable estimates; null for
  unknown models and legacy rows)

Estimation lives in `apps/web/src/lib/ai/pricing.ts`:

- Default rates are USD per 1M tokens: `deepseek/deepseek-v4-flash`
  0.07/0.14, `mistral-small-latest` 0.15/0.60,
  `google/gemini-3.8-flash` 0.75/3.75 (promo), `qwen/qwen3.8-flash`
  0.15/0.47, embeddings `text-embedding-3-small` 0.02 input.
- `AI_PRICING_JSON` merges/overrides entries:
  `{"model-id":{"input":0.07,"output":0.14}}`.
- `AI_USD_COP_RATE` defaults to 3500 COP/USD.
- Unknown models store `NULL` cost (no invented precision). These are
  estimates based on configurable rates, not invoices — OpenRouter
  endpoint routing and FX vary.

`GET /api/ai/usage` aggregates `cost_usd`, `cost_cop`,
`fallback_calls` in totals and per model together with `provider_used`.
The Agentes → Uso card renders estimated COP + USD cost, fallback calls
and per-model cost; legacy rows without cost columns contribute zero.

## Knowledge base, migration 095 and global reindex

Semantic vectors live in `ai_knowledge_chunks.embedding vector(4096)`
(migration 086). Providers with smaller native size (OpenAI 1536) are
zero-padded to 4096 (cosine unchanged).

Migration `095_ai_provider_commercial.sql` is expand-only/idempotent:

- Adds the attribution/cost columns + `source` CHECK to `ai_usage_log`.
- Invalidates legacy `qwen3-embedding` / 4096 docs: clears their chunk
  embeddings (`embedding = NULL`) and clears doc metadata
  (`embedding_model` / `embedding_dims`), so semantic RPCs never mix
  incompatible vectors and retrieval degrades to lexical FTS until
  reindex. Docs already embedded with `text-embedding-3-small` / 1536
  stay valid.

Per-account reindex (`POST /api/ai/knowledge/reindex`, admin+) re-chunks
and re-embeds the account using `resolveEmbeddingsConfig` (BYOK or
platform).

### Global reindex runbook

`POST /api/ai/knowledge/reindex-all` re-embeds stale documents across
all accounts. Auth is the cron pattern:
`x-cron-secret: <AI_REINDEX_CRON_SECRET>` (falls back to
`AUTOMATION_CRON_SECRET`; 503 if neither is set, 401 on mismatch,
timing-safe compare). It uses the service role, resolves
embeddings config per account (cached), skips accounts with corrupt or
missing config without failing the batch (reported in
`skipped_accounts`, never exposing keys), and is bounded/resumable:

```bash
# Preview the first batch (no writes)
curl -X POST https://app.chatteo.co/api/ai/knowledge/reindex-all \
  -H "x-cron-secret: $AUTOMATION_CRON_SECRET" \
  -H "content-type: application/json" \
  -d '{"limit":20,"dry_run":true}'

# Run batches until remaining = 0 (follow next_cursor)
curl -X POST https://app.chatteo.co/api/ai/knowledge/reindex-all \
  -H "x-cron-secret: $AUTOMATION_CRON_SECRET" \
  -H "content-type: application/json" \
  -d '{"limit":20}'

curl -X POST https://app.chatteo.co/api/ai/knowledge/reindex-all \
  -H "x-cron-secret: $AUTOMATION_CRON_SECRET" \
  -H "content-type: application/json" \
  -d '{"limit":20,"cursor":"<next_cursor>"}'
```

Optional params (query string or JSON body): `limit` default 20 max 50,
`cursor` (opaque keyset `account_id,id`), `dry_run`. Response includes
`accounts`, `documents`/`processed`, `reindexed`, `failed` (doc ids),
`keyword_only` (doc ids ingested without embeddings), `skipped_accounts`
(`{account_id, reason}`), `remaining` and `next_cursor`. Logs contain
only doc/account ids and error codes — never content or keys. No
permanent cron is required; repeat manually until `remaining` is 0.
Existing routes/lookup tests: `apps/web/src/app/api/ai/knowledge/reindex-all/route.test.ts`.

Rollback: columns are additive and old code ignores them. If rolling
back to NAN/qwen3-embedding 4096, reindex again with that config after
updating envs. Migration 095 does not drop tables/columns or change RLS.

## Environment reference

Required when platform AI is enabled:

- `AI_PLATFORM_ENABLED=true`
- `AI_PLATFORM_PROVIDER=openai_compatible`
- `AI_PLATFORM_BASE_URL=https://openrouter.ai/api/v1`
- `AI_PLATFORM_MODEL=deepseek/deepseek-v4-flash`
- `AI_PLATFORM_API_KEY=<OpenRouter key>`
- Optional fallback: `AI_PLATFORM_FALLBACK_PROVIDER=openai_compatible`,
  `AI_PLATFORM_FALLBACK_BASE_URL=https://api.mistral.ai/v1`,
  `AI_PLATFORM_FALLBACK_MODEL=mistral-small-latest`,
  `AI_PLATFORM_FALLBACK_API_KEY=<Mistral key>`
- `AI_EMBEDDINGS_BASE_URL=https://api.openai.com/v1`,
  `AI_EMBEDDINGS_MODEL=text-embedding-3-small`,
  `AI_EMBEDDINGS_DIMS=1536`,
  `AI_EMBEDDINGS_API_KEY=<OpenAI key>` (optional fallback
  `AI_EMBEDDINGS_FALLBACK_*`)
- Vision: `AI_VISION_MODEL=google/gemini-3.8-flash`
- STT: `STT_BASE_URL=https://openrouter.ai/api/v1`,
  `STT_MODEL=openai/whisper-large-v3`, `STT_API_KEY=<OpenRouter key>`
  (optional `STT_FALLBACK_*` Mistral)
- Optional: `AI_PLATFORM_ZDR=true`, `AI_PLATFORM_PROVIDER_ONLY=`,
  `AI_PLATFORM_ATTRIBUTION_URL`, `AI_PLATFORM_ATTRIBUTION_TITLE`,
  `AI_BREAKER_*`, `AI_USD_COP_RATE`, `AI_PRICING_JSON`, `STT_ZDR`
- Global reindex: `AI_REINDEX_CRON_SECRET` (fallback `AUTOMATION_CRON_SECRET`)
- `NAN_API_KEY` is legacy/dev only; never set it for production
  commercial use.

All secrets live only in `.env` / `.env.local` or Render env vars; see
`.env.example` for placeholders and comments.

## Per-account setup (Settings → AI / BYOK)

1. **Get a key.** For the preset: create an OpenRouter key at
   <https://openrouter.ai/keys> (`sk-or-v1-…`) and add credit. Native
   providers also work: OpenAI (`sk-…`) or Anthropic (`sk-ant-…`).
2. **Pick the provider.** `OpenAI` / `Anthropic` (no base URL) or
   `OpenAI-compatible` with a Base URL. Private `http://` hosts require
   `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS`.
3. **Enter the key** and optionally the embeddings key. Without it the
   KB falls back to lexical search.
4. **Write the business context** (system prompt) or use
   `buildChatteoSystemPrompt(businessName)`.
5. **Test key** runs a tiny generation (`validateAiCredentials`) before
   saving. Then enable the master switch and, separately, auto-reply.

Model IDs are free text (`PRESET_CHATTEO.model` is a starting point, not
an allow-list). On OpenRouter any `author/model` slug works.

## Where things live

| Concern | File |
| --- | --- |
| Platform config, host-aware keys, ZDR routing | `apps/web/src/lib/ai/platform.ts` |
| Provider adapters + base-URL normalization | `apps/web/src/lib/ai/providers/` |
| Circuit breaker | `apps/web/src/lib/ai/resilience.ts` |
| Pricing/cost estimation | `apps/web/src/lib/ai/pricing.ts` |
| Usage logging | `apps/web/src/lib/ai/usage.ts` |
| Load/decrypt account config + embeddings resolution | `apps/web/src/lib/ai/config.ts` |
| KB ingest/retrieval + stale detection | `apps/web/src/lib/ai/knowledge.ts` |
| Per-account/global reindex routes | `apps/web/src/app/api/ai/knowledge/{reindex,reindex-all}/route.ts` |
| Usage API/UI | `apps/web/src/app/api/ai/usage/route.ts`, `apps/web/src/components/agents/ai-usage.tsx` |
| Chatteo preset / defaults | `apps/web/src/lib/ai/presets.ts`, `apps/web/src/lib/ai/defaults.ts` |
| Subprocessor inventory | `docs/ai-subprocessors.md` |
