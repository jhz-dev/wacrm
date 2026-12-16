# AI subprocessors — inventory (verified 2026-12-15)

Internal inventory for the platform AI features (credentials in Render
env, never in the repo). This is operational documentation, not a legal
contract; confirm DPA terms with each provider before making customer
commitments.

| Provider | Purpose | Region / routing | DPA / ZDR / retention notes (status) | Official references |
| --- | --- | --- | --- | --- |
| OpenRouter | Primary inference aggregator (chat, vision, STT, optional embeddings) | US-based aggregator; requests routed to sub-providers chosen by OpenRouter. ZDR endpoints available; no EU in-region for `deepseek/deepseek-v4-flash` on Standard (EU in-region requires Business/Enterprise). | Existing ToS/privacy describe ZDR controls; **DPA signed / Business plan: NOT verified**. Request sends `zdr: true` + `data_collection: deny`; strict ZDR requires account privacy setting "ZDR only" (request params are OR'd with account/guardrail). CSAM screening is a verified legal exception even on ZDR. Training disabled via privacy settings — owner must confirm in account. | <https://openrouter.ai/privacy>, <https://openrouter.ai/pricing>, <https://openrouter.ai/docs/features/provider-routing> |
| Mistral AI | Fallback chat inference; optional STT fallback (`voxtral-mini-transcribe-3`) | France/UE; global `api.mistral.ai` or EU endpoint `api.eu.mistral.ai` (+10%). Control plane may leave region per docs. | Public DPA published at `legal.mistral.ai`; **Colombia→UE transfer coverage: NOT verified**. Inference regional EU/US; ZDR options per plan/endpoint — confirm chosen endpoint/model. | <https://mistral.ai/pricing>, <https://docs.mistral.ai/inference/regional-inference>, <https://legal.mistral.ai> |
| OpenAI | Embeddings for knowledge base (`text-embedding-3-small`, 1536 dims) | Global API (`api.openai.com`); regional/residency options require enterprise terms. | Enterprise DPA available; **signed DPA / data residency for our deployment: NOT verified**. Inputs are KB content chunks; keep keys separate (`AI_EMBEDDINGS_API_KEY`). | <https://platform.openai.com/docs/models/text-embedding-3-small> |
| NAN (legacy/dev only) | Legacy zero-downtime compat/dev (chat `deepseek-v4-flash`, embeddings `qwen3-embedding` 4096) | EU cluster (Spain) per provider claims | ToS describe personal, non-transferable keys; no public DPA/subprocessor list. **Not approved for commercial multi-tenant production**; keep local/dev only. | <https://nan.builders> |
| BYOK (account's own key) | Optional per-account provider (OpenAI/Anthropic/OpenAI-compatible) | Chosen by the account owner; data goes directly from Chatteo to that provider using the account's credentials. | Account owner is responsible for their provider agreement/DPA. Chatteo does not use platform keys as fallback. | — |

## Unverified / pending before legal sign-off

- OpenRouter Business vs Standard (signed DPA, EU in-region fee 8% vs
  5.5%) and provider allowlist (`AI_PLATFORM_PROVIDER_ONLY`) excluding
  routes the owner does not approve.
- Exact ZDR endpoint(s) and provider countries for
  `deepseek/deepseek-v4-flash`; account "ZDR only" setting must be
  confirmed manually in OpenRouter.
- Mistral DPA coverage for Colombia→EU transfer and whether the chosen
  model is available on `api.eu.mistral.ai`.
- OpenAI direct vs OpenRouter embeddings (one key + ZDR routing) — the
  default code path uses OpenAI direct with a separate key.
- Signed DPAs and subprocessor notification obligations toward Chatteo
  end customers.
