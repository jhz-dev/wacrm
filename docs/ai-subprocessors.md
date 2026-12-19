# AI subprocessors — inventory (verified 2026-12-15)

Internal inventory for the platform AI features (credentials in Render
env, never in the repo). This is operational documentation, not a legal
contract; confirm DPA terms with each provider before making customer
commitments. **No DPA is claimed as signed/executed unless the owner or
legal confirms it in writing** — see `docs/dpa-checklist.md`.

## AI inference / model providers

| Provider | Purpose | Region / routing | DPA / ZDR / retention notes (status) | Official references |
| --- | --- | --- | --- | --- |
| OpenRouter | Primary inference aggregator (chat, vision, STT, optional embeddings) | US-based aggregator; requests routed to sub-providers chosen by OpenRouter. ZDR endpoints available. **EU in-region routing is only on Business/Enterprise** (Standard has no EU routing; requests go to `eu.openrouter.ai/api/v1` on Business). | DPA applies through ToS (Standard: via ToS; Business: via ToS + signed copy on request; Enterprise custom). DPA incorporates EU SCCs and has an EU API addendum for API payloads. **Signed DPA / account tier: NOT verified**. Request sends `zdr: true` + `data_collection: deny`; strict ZDR requires account privacy setting "ZDR only". CSAM screening is a legal exception even on ZDR. Training disabled via privacy settings — owner must confirm in account. Platform fee: Standard 5.5%, Business 8% on credit purchases. | <https://openrouter.ai/privacy>, <https://openrouter.ai/business>, <https://openrouter.ai/business/eu>, <https://openrouter.ai/assets/data-processing-agreement.pdf>, <https://openrouter.ai/docs/guides/features/in-region-routing> |
| Mistral AI | Fallback chat inference (`mistral-small-latest`); optional STT fallback (`voxtral-mini-transcribe-3`) | Global `api.mistral.ai` (no committed inference location) or regional **EU `api.eu.mistral.ai`** (multiple data centers in EU/EFTA countries; +10% on input/output/cached token pricing). Control-plane data (account config, API keys, billing, access management, usage analytics, operational metadata) may still be processed outside the inference geography. | Public DPA at `legal.mistral.ai` (effective 2026-07-27) with SCCs; subprocessor list at `trust.mistral.ai/subprocessors`; privacy contact `privacy@mistral.ai`. **Whether Chatteo's account has accepted the DPA, ZDR is enabled, and Colombia→EU/France transfer coverage for our specific use is legally sufficient: NOT verified — legal review pending.** ZDR is a separate control from regional inference: available on pay-as-you-go for supported stateless endpoints (`/v1/chat/completions`, `/v1/audio/transcriptions`, etc.), **must be requested via support and approved**, then appears in Admin privacy settings; excludes Labs/Public Preview models and stateful APIs. | <https://legal.mistral.ai/terms/data-processing-addendum/>, <https://trust.mistral.ai/subprocessors>, <https://docs.mistral.ai/inference/regional-inference>, <https://docs.mistral.ai/admin/monitor-comply/zero-data-retention>, <https://docs.mistral.ai/inference/pricing?region=eu>, <https://help.mistral.ai/en/articles/347612-can-i-activate-zero-data-retention-zdr> |
| OpenAI | Embeddings for knowledge base (`text-embedding-3-small`, 1536 dims) | Global API (`api.openai.com`); regional/residency options require enterprise/contract terms (confirm separately). | Public DPA effective 2026-01-01 (contracting party OpenAI OpCo, LLC or OpenAI Ireland Ltd. for EEA/CH); subprocessor list at `platform.openai.com/subprocessors`; DPA execution flow linked from the policy page. **Signed DPA / data residency for our deployment: NOT verified**. Inputs are KB content chunks; keep keys separate (`AI_EMBEDDINGS_API_KEY`). | <https://openai.com/policies/data-processing-addendum>, <https://platform.openai.com/subprocessors>, <https://developers.openai.com/api/docs/models/text-embedding-3-small> |
| NAN (legacy/dev only) | Legacy zero-downtime compat/dev (chat `deepseek-v4-flash`, embeddings `qwen3-embedding` 4096) | EU cluster (Spain) per provider claims | ToS describe personal, non-transferable keys; no public DPA/subprocessor list. **Not approved for commercial multi-tenant production**; keep local/dev only. | <https://nan.builders> |
| BYOK (account's own key) | Optional per-account provider (OpenAI/Anthropic/OpenAI-compatible) | Chosen by the account owner; data goes directly from Chatteo to that provider using the account's credentials. | Account owner is responsible for their provider agreement/DPA. Chatteo does not use platform keys as fallback. | — |

## Mistral EU regional endpoint — verified details (2026-12-15)

From Mistral's official docs (<https://docs.mistral.ai/inference/regional-inference>
and <https://docs.mistral.ai/inference/pricing?region=eu>):

- **Base URL:** `https://api.eu.mistral.ai/v1` (OpenAI-compatible Chat
  Completions: `https://api.eu.mistral.ai/v1/chat/completions`). EU endpoint
  serves only models hosted in the EU; model availability varies by region.
  **Do not assume `mistral-small-latest` is available on the EU endpoint
  until verifying with `GET https://api.eu.mistral.ai/v1/models` using the
  production key** (or Mistral console model list).
- **Surcharge:** regional inference is billed at **1.1× standard list
  pricing (+10%)** for input tokens, output tokens, cached reads, and cache
  writes. Standard `mistral-small-latest` list price is $0.15/M input,
  $0.60/M output (before the +10%); EU regional inference is therefore
  approximately $0.165/M input and $0.66/M output if that model is
  EU-available. Confirm actual invoice/pricing in the console.
- **Tool compatibility:** regional endpoints support **function calling
  only** as a tool; other tool calls are not supported. Stateful features
  (Agents, Batch, Files API) are not available on regional endpoints. This
  is compatible with Chatteo's chat completion usage (no server-side tools
  or stateful Mistral features), but must be re-checked if we add tools.
- **Control plane:** regional inference does **not** make Mistral's control
  plane regional; account config, API keys, billing, access management,
  usage analytics and operational metadata may still be handled outside the
  chosen inference geography.
- **ZDR:** separate control from regional inference. Available on
  pay-as-you-go for supported stateless endpoints including
  `/v1/chat/completions` and `/v1/audio/transcriptions`; requires a request
  to Mistral support (may be approved/denied) and appears in Admin privacy
  settings once approved. Training opt-out is a separate control.
- **Recommended env if EU residency of inference is required:**
  ```dotenv
  AI_PLATFORM_FALLBACK_PROVIDER=openai_compatible
  AI_PLATFORM_FALLBACK_BASE_URL=https://api.eu.mistral.ai/v1
  AI_PLATFORM_FALLBACK_MODEL=mistral-small-latest
  AI_PLATFORM_FALLBACK_API_KEY=
  # Optional STT fallback in EU: STT_FALLBACK_BASE_URL=https://api.eu.mistral.ai/v1
  ```
  Without an explicit regional endpoint, `api.mistral.ai` does not commit
  to an inference location. The app's host-aware key resolution already
  treats `api.eu.mistral.ai` as a Mistral host (`MISTRAL_API_KEY` /
  `AI_PLATFORM_FALLBACK_API_KEY`).

## Chat-derived AI inputs

AI lead qualification and inbox template prefill send a bounded snippet
of the recent WhatsApp conversation (customer and business turns, with
message ids/timestamps) to the configured AI provider (platform
provider or the account's BYOK provider). The extracted order context
is validated server-side against exact message quotes, cached on the
conversation, and used only for internal deal enrichment and editable
template suggestions; it adds no new subprocessor. Operators deploying
with the legacy NAN provider should remember NAN is not approved for
commercial multi-tenant production (see the table above).

## Platform / operational subprocessors (non-AI)

| Provider | Purpose | Verified DPA / source location (2026-12-15) | Status |
| --- | --- | --- | --- |
| Supabase | Hosted Postgres, Auth, Storage, Edge Functions | DPA: <https://supabase.com/legal/customer-resources/data-processing-addendum>; subprocessor list: <https://supabase.com/legal/customer-resources/subprocessor-list>. DPA covers primary DB/backups stored in project region, while project metadata/logs/telemetry may be processed elsewhere per DPA §6.1. | Public DPA + SCCs published; **project region and signed/executed copy acceptance: verify** in Supabase dashboard/legal. |
| Render | App compute hosting (web/worker/cron) + env secrets | DPA: <https://render.com/dpa>; subprocessors/trust: <https://render.com/trust>; ToS incorporates DPA. Primary processing US; uses EU-US DPF and SCCs. GDPR DPA available in Render Dashboard Document Center / trust. | Public DPA; **account-specific acceptance/signed copy: verify**. |
| Cloudflare | DNS / proxy / CDN / WAF | DPA: <https://www.cloudflare.com/cloudflare-customer-dpa>; self-serve subscription agreement: <https://www.cloudflare.com/terms/> incorporates DPA; SCCs included. | Public DPA incorporated by self-serve ToS; **account/signed copy if needed: verify**. |
| Resend | Transactional email (auth emails, when `EMAIL_DELIVERY=resend`) | DPA: <https://resend.com/legal/dpa>; subprocessor list: <https://resend.com/legal/subprocessors>. Resend states an Article 28 DPA is pre-signed and fully executed once you sign up; signed copy downloadable from Settings → Documents (<https://resend.com/security/gdpr>). Data stored in US (SCCs + EU-US DPF); message/log retention 30 days on Free/Pro/Scale per Resend GDPR page. | **Executed automatically on signup per Resend; verify account exists and download copy**. No country-specific DPA. |
| Meta (WhatsApp Business Platform / Cloud API) | WhatsApp message transport | WhatsApp Business terms: <https://www.facebook.com/legal/Meta-Terms-for-WhatsApp-Business-Platform>; WhatsApp Business Data Processing Terms: <https://whatsapp.com/legal/business-data-processing-terms>; Meta Data Processing Terms: <https://www.facebook.com/legal/terms/dataprocessing>. | Public terms/DPT; **signed/executed status and data-processing roles for our Meta app/BSP setup: verify with legal**. |
| Wompi (Bancolombia) | Payment gateway (subscriptions/checkout, if enabled) | Privacy policy: <https://wompi.com/es/co/politica-de-privacidad>; personal-data authorization/regulation PDFs on wompi.com. No public DPA equivalent located in official sources during this check. | **Verify** commercial contract/DPA and data-processing roles with Wompi/Bancolombia; do not claim a signed DPA. |
| OpenAI / OpenRouter / Mistral | AI inference / embeddings (see table above) | Official links in AI table above. | **Pending legal confirmation/signature where required** — see `docs/dpa-checklist.md`. |

## Unverified / pending before legal sign-off

- OpenRouter Business vs Standard (account tier, signed DPA copy, EU
  in-region fee 8% vs 5.5%) and provider allowlist
  (`AI_PLATFORM_PROVIDER_ONLY`) excluding routes the owner does not approve.
- Exact ZDR endpoint(s) and provider countries for
  `deepseek/deepseek-v4-flash`; account "ZDR only" setting must be confirmed
  manually in OpenRouter.
- Mistral: whether our org has accepted the DPA, ZDR approval/activation,
  EU endpoint model availability (`mistral-small-latest`), Colombia→EU
  transfer analysis under Ley 1581/Decreto 1377 and Mistral's SCCs, and
  whether `api.eu.mistral.ai` is required by contract/customer commitments.
- OpenAI direct vs OpenRouter embeddings (one key + ZDR routing) — the
  default code path uses OpenAI direct with a separate key. Signed DPA and
  residency options for our deployment remain unverified.
- Signed DPAs / execution evidence for Supabase, Render, Cloudflare, Resend,
  Meta and Wompi, plus subprocessor notification obligations toward Chatteo
  end customers.
