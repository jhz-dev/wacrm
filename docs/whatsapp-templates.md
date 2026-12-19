# WhatsApp template catalog and onboarding submission

Chatteo ships a platform-curated catalog of starter WhatsApp templates
(`115_template_catalog.sql`), AI-personalized onboarding suggestions
grounded in the business information captured in onboarding, and a
**Suggested templates** section in Settings → Templates that lets an
account admin submit selected starter or personalized templates to Meta
through the existing template pipeline. This document covers the
catalog, the AI suggestion guardrails, the Meta limits, the API
contract, the shared submit engine and the v1 multi-WABA caveat.

## Catalog (`public.template_catalog`)

Migration `115_template_catalog.sql` creates a global, server-only table:

- Global platform config (no `account_id`), similar to the feature-flag
  tables in migration 112.
- **RLS enabled with zero policies.** `PUBLIC`, `anon` and
  `authenticated` have no table privileges; only `service_role` has
  `SELECT/INSERT/UPDATE/DELETE`. Server routes read the catalog with
  `supabaseAdmin()`.
- Constraints: unique `(slug, language)`, `category` in
  `('Marketing', 'Utility')`, `header_type` either `NULL` or `'text'`
  (v1 has no media headers), lowercase `slug`/`name` matching
  `^[a-z0-9_]+$`, non-empty `language`, `updated_at` trigger.
- Account statuses are **not** stored on the catalog. The catalog is
  matched against `message_templates` on
  `(account_id, name, language)`; the catalog row's `name` equals its
  `slug`.

### Seeded starter templates

The idempotent seed creates 16 active rows: 4 slugs x 4 languages
(`es_CO`, `en_US`, `pt_BR`, `ko`). All are `Utility`, text-only (no
header, footer or buttons), contiguous `{{1}}`/`{{2}}`/`{{3}}`
variables, and `sample_values.body` matches the variable count so
`validateTemplatePayload` passes:

| slug | variables | purpose |
| --- | --- | --- |
| `appointment_reminder` | 3 | appointment reminder / reschedule |
| `payment_reminder` | 2 | pending payment reminder |
| `quote_followup` | 2 | quote follow-up / scheduling |
| `order_ready` | 2 | order ready / delivery coordination |

The migration uses `ON CONFLICT (slug, language) DO UPDATE ... WHERE ...
IS DISTINCT FROM` so re-applying it is idempotent and does not rewrite
rows when the seed is already current. There is no admin UI for catalog
editing in v1; changes go through SQL / `service_role` and must update
`supabase/ci/template-catalog-checks.sql` when slug expectations change.

## AI-personalized suggestions (onboarding)

Because the personalized templates use the business description and
guided Q&A captured in the **Tu negocio** step, the new-account
onboarding order is now:

```
whatsapp -> payments -> vertical -> business -> templates
```

- New-flow accounts: `withBusinessCaptured` sets `templatesPending: true`
  (unless templates were already completed). `withTemplatesCompleted`
  sets `templatesCompletedAt` and clears `templatesPending`; `withSkipped`
  also clears it. Legacy accounts with `kbCapturedAt` but no
  `templatesPending` marker keep closing on the finished screen.
- `POST /api/onboarding/templates/suggest` (agent+, rate-limited like
  the other onboarding actions) reads `accounts.name` and
  `onboarding_state` (`businessName`, `vertical`,
  `businessDescription`, `businessProfile`), builds a bounded context
  (no customer PII, no uploaded file contents) and calls the deployment's
  platform AI provider (`loadPlatformAiConfig` / `generateReply`, with
  its existing provider fallback and circuit breaker). It asks for 3–4
  JSON suggestions in the UI language (`es_CO`, `en_US`, `pt_BR`, `ko`)
  with `name`, `title`, `description`, `category`, `body_text` and
  `sample_values`.
- Every candidate is validated deterministically with
  `validateTemplatePayload` (lowercase name, contiguous positional
  `{{N}}` variables, length limits, one example per variable, no
  Authentication, no header/media/buttons in v1) and deduped; invalid
  candidates are dropped. Names colliding with an active catalog slug or
  an existing account template are filtered out.
- Suggestions are stored in `accounts.onboarding_state.templateSuggestions`
  (`{ generatedAt, language, sourceHash, items }`), cached by a SHA-256
  hash of language + business context. When all generated suggestions
  are already created/removed, the next submit cleanup removes them from
  the state.
- **Fail-open fallback:** if there is no business context, the platform
  AI config is unavailable (for example before commercial keys are
  loaded in Render), the request fails or the model returns invalid
  JSON, the route returns `200 { source: "fallback", suggestions: [] }`
  and the onboarding UI shows the static starter catalog without
  blocking the user.
- `GET /api/whatsapp/templates/catalog` also returns stored
  `suggestions` for the language (excluding names that already have an
  account template), so the Settings → Templates **Suggested** tab shows
  personalized suggestions above the general catalog.

## Inbox template variable prefill (migration 117)

When an agent picks an approved template in the inbox (`TemplatePicker`
inside `MessageThread`), the picker calls
`POST /api/whatsapp/templates/suggest-values` with
`{ conversation_id, template_id }` (agent+, same per-user/account rate
limits as AI drafts):

- Conversation and `APPROVED` template are looked up with the caller's
  RLS-scoped client (cross-tenant or missing rows → 404); the admin
  client is only used to write the conversation context cache.
- Mapping is deterministic, not free-form: for the `order_ready`
  template `{{1}}` is the contact name and `{{2}}` is the validated
  conversation order summary. Named `customer_name`/`order_summary`
  variables get the same values. Other templates/variables stay blank
  — the route never invents a value.
- The order summary comes from the shared watermarked cache
  (`conversations.ai_order_context*`). If the cache is stale or empty,
  the route runs the grounded extractor once via the configured AI
  provider and caches the result (including a negative result). Missing
  AI config or ungrounded output returns blank values with a `reason`
  (`ai_unavailable`, `no_order_context`) and never a 500.
- Extracted chat context is untrusted data: summary/amount/date must
  match exact quotes in raw messages (see `docs/ai-providers.md`).
- On-demand extraction logs `ai_usage_log.mode = 'template_prefill'`
  for cost visibility (migration 117) and does not consume AI
  conversation/message quota.
- UI: suggestions prefill only empty fields, are marked “Sugerido por
  IA”, remain fully editable, and sending still requires the agent to
  press the send button — templates are never auto-sent. If prefill
  fails, fields remain blank as before.

`NewConversationDialog` and contact-detail sends do not pass a
conversation id, so they keep the blank manual flow in v1.

## Meta API creation limits and review

These are Meta's documented Cloud API / Business Management API limits
(verify against current Meta documentation before depending on them):

- **100 template creations per hour per WABA.** Meta returns HTTP 429
  when exceeded. A single onboarding selection is capped at 10 templates;
  a 429 stops the batch and marks the remaining items as `skipped`.
- **Template count per business portfolio:** 250 templates for an
  unverified portfolio and 6,000 for a verified portfolio.
- **Review time:** up to 24 hours. A newly created template starts as
  `PENDING`; Meta later sends `message_template_status_update` webhooks
  (`APPROVED`, `REJECTED`, etc.). Chatteo's existing WhatsApp template
  webhook/sync flow persists those status changes, so the onboarding
  result shows the initial `PENDING` status and the Settings → Templates
  manager reflects later decisions.
- Template creation is not plan-gated today and there is no new feature
  flag or environment variable for the catalog. The only related env var
  is the existing `WHATSAPP_TEMPLATES_DRY_RUN`.

## Locale mapping

The UI locale maps to the Meta template language code through
`localeToTemplateLanguage` in
`apps/web/src/lib/whatsapp/template-catalog.ts`:

| UI locale | Meta language |
| --- | --- |
| `es` | `es_CO` |
| `en` | `en_US` |
| `pt` | `pt_BR` |
| `ko` | `ko` |
| unknown / missing | `es_CO` |

Region tags such as `es-CO` or `pt_BR` are normalized by their base
language. Unknown locales fall back to `es_CO` (the primary product
locale).

## Dry-run mode

The existing `WHATSAPP_TEMPLATES_DRY_RUN=true` (or `1`) flag skips every
Meta network call for both the single submit route and the onboarding
bulk route. Dry-run submissions:

- Do not require WABA credentials.
- Persist a local `message_templates` row with a synthetic
  `dry-run-<uuid>` `meta_template_id` and status `PENDING`.
- Return `dry_run: true` in responses and result objects with the
  synthetic id.

## Shared submit engine

`apps/web/src/lib/whatsapp/template-submit.ts` (server-only) owns the
submission flow extracted from `POST /api/whatsapp/templates/submit`:

1. Reject `Authentication` templates (not supported here) and validate
   the payload with `validateTemplatePayload`.
2. Look up an existing `message_templates` row for
   `(account_id, name, language)`.
   - Linked/non-`DRAFT` existing row → `already_exists`, **no Meta
     call**.
   - Unsubmitted `DRAFT` (`status = DRAFT`, `meta_template_id IS NULL`)
     → re-submitted in place without rewriting its author.
3. Dry-run short-circuit, otherwise load WABA credentials (or reuse
   preloaded creds in a bulk batch), run `ensureMediaHeaderHandle`
   (no-op for plain text), build the Meta components payload and call
   `submitMessageTemplate`.
4. Normalize the returned status and insert/update the local
   `message_templates` row. Meta failures persist `DRAFT` +
   `submission_error` so the admin can retry; a 429 is classified as a
   rate-limit error. Local save failures surface the Meta template id
   for recovery via "Sync from Meta".

`POST /api/whatsapp/templates/submit` delegates to this engine and keeps
its existing HTTP behavior: `200`, `400`, `409`, `429`, `502`, `500`.

## API contract

### `GET /api/whatsapp/templates/catalog?locale=<es|en|pt|ko>`

- Auth: `requireRole('agent')` (401 unauthenticated, 403 viewer).
- Maps `locale` to the Meta language above and returns only
  `is_active` catalog rows for that language, sorted by
  `sort_order, slug`.
- Reads the catalog with `supabaseAdmin()` (global, service-role-only)
  and reads the account's existing templates with the caller's
  RLS-scoped Supabase client filtered by `account_id` and language.
- Matches `account_template` by `(account_id, name, language)`.
- Response:

```json
{
  "locale": "es",
  "language": "es_CO",
  "can_submit": true,
  "templates": [
    {
      "slug": "appointment_reminder",
      "name": "appointment_reminder",
      "category": "Utility",
      "language": "es_CO",
      "header_type": null,
      "header_content": null,
      "body_text": "Hola {{1}}, ...",
      "footer_text": null,
      "buttons": null,
      "sample_values": { "body": ["Ana", "..."] },
      "account_template": {
        "id": "…",
        "status": "PENDING",
        "meta_template_id": "…",
        "rejection_reason": null,
        "submission_error": null
      }
    }
  ]
}
```

`can_submit` is `true` only for `admin`/`owner`. The response never
includes WABA credentials or tokens. `account_template` is `null` when
the account does not have a matching row. When the account has stored AI
suggestions for the language that are not already created, the response
also carries an optional `suggestions` array of
`{ slug, name, title, description, category, language, body_text, sample_values }`.

### `POST /api/onboarding/templates/suggest`

- Auth: `requireRole('agent')` + `onboarding-template-suggest:<userId>`
  rate limit. Body: `{ "locale"?: "es|en|pt|ko", "regenerate"?: boolean }`.
- Returns `200` with `{ source: 'ai' | 'cached' | 'fallback',
  suggestions: [...] }` (and an optional `reason` for fallback). Never
  returns provider keys or raw model errors.

### `POST /api/whatsapp/templates/catalog/submit`

This is the canonical submit endpoint used by **Settings → Templates →
Suggested templates**. `POST /api/onboarding/templates` is kept as an
alias for the onboarding step; both call the same shared handler
(`lib/whatsapp/template-catalog-submit.ts`).

- Auth: `requireRole('admin')` plus the `whatsapp-admin:<userId>` rate
  limit (`RATE_LIMITS.whatsappAdmin`); `accountId` always comes from the
  session.
- Body: `{ "locale"?: "es|en|pt|ko", "slugs"?: string[], "suggestions"?: string[] }`.
- Validation: `slugs` (catalog slugs) and `suggestions` (stored AI
  suggestion names) are each optional arrays of at most 10 strings
  matching the slug regex; duplicates are deduped preserving order;
  combined unique count must be 1–10. Every catalog slug must exist as an
  **active** row for the mapped language; every suggestion name must
  exist in `accounts.onboarding_state.templateSuggestions` for the mapped
  language. Bad JSON, empty/over-long/malformed selections or unknown,
  inactive, wrong-language or missing suggestions return `400`.
- Unless dry-run, WABA credentials are loaded once up front with the
  caller-scoped client; missing config/`waba_id` returns an actionable
  `400` before any item is processed.
- Items submit **sequentially** through the shared engine. Response
  `200` contains per-item results (partial failures are allowed):

```json
{
  "dry_run": false,
  "results": [
    {
      "slug": "appointment_reminder",
      "ok": true,
      "status": "submitted",
      "template": {
        "id": "local-uuid",
        "status": "PENDING",
        "meta_template_id": "meta-id"
      }
    },
    {
      "slug": "order_ready",
      "ok": true,
      "status": "already_exists",
      "template": {
        "id": "local-uuid",
        "status": "APPROVED",
        "meta_template_id": "meta-id"
      }
    },
    {
      "slug": "payment_reminder",
      "ok": false,
      "status": "failed",
      "error": "…"
    },
    {
      "slug": "quote_followup",
      "ok": false,
      "status": "skipped",
      "error": "…"
    }
  ]
}
```

- Existing linked/non-`DRAFT` rows return `already_exists` without a
  Meta call. Unsubmitted DRAFTs re-submit in place. A Meta failure is
  persisted as `DRAFT` + `submission_error` and processing continues. A
  Meta 429 stops the batch and marks every remaining item `skipped`.
  Responses never include tokens or decrypted credentials. Results for
  AI suggestions use the suggestion name as `slug`; suggestions that
  were submitted or already existed are removed from the stored
  `templateSuggestions` cache.
- Status codes: `200` (even with per-item failures), `400`, `401`,
  `403`, `429` (route rate limit), `500`.

### `POST /api/onboarding` extension

The onboarding state route accepts `{ "templatesCompleted": true }`
(agent+; same rate limit as the other onboarding bodies) and persists
`accounts.onboarding_state.templatesCompletedAt` through the pure
`withTemplatesCompleted` transition. Existing `vertical`/`skipped`
behavior is unchanged; vertical validation still takes precedence in the
body order. The marker is idempotent (a second call keeps the original
timestamp).

## Settings → Templates: Suggested templates

`apps/web/src/components/settings/suggested-templates.tsx` renders the
**Plantillas sugeridas / Suggested templates** panel inside
`TemplateManager` (`/settings?tab=templates`). The settings section is
split into two tabs: **Created / pending** (the account's existing
templates and their statuses) and **Suggested** (the catalog below; it is
mounted only when its tab is opened, so the catalog request is deferred).
The Suggested panel:

- Loads `GET /api/whatsapp/templates/catalog?locale=<current locale>`
  and lists, when present, account-specific AI suggestions first and the
  active starter catalog below, with previews, categories and, for
  templates already on the account, status badges and disabled
  checkboxes.
- Lets an admin/owner select up to 10 missing templates/suggestions and
  submit them with `POST /api/whatsapp/templates/catalog/submit`
  (`slugs` + `suggestions`).
- Shows per-item results (`submitted`, `already_exists`, `failed`,
  `skipped`) and refreshes both the catalog and the existing templates
  list (silently, without unmounting the section).
- Shows an admin-only note for non-admin roles or a `403` from the
  catalog endpoint.

The legacy onboarding submit route remains available:

### `POST /api/onboarding/templates` (legacy alias)

Both this route and `POST /api/whatsapp/templates/catalog/submit` call
the same shared handler (`lib/whatsapp/template-catalog-submit.ts`).
Its request/response contract is the same as the canonical route above.

## Onboarding state and UI

`ONBOARDING_STEPS` is now:

```
whatsapp -> payments -> vertical -> business -> templates
```

`templates` is done when `state.templatesCompletedAt` is set. It comes
last so AI suggestions can use the business information captured in
`vertical` + `business`. After `business` is saved the new-flow state
carries `templatesPending: true`; existing accounts whose wizard is
already closed (skipped or legacy `kbCapturedAt` without that marker)
still render the finished screen. The templates step is optional and
skippable for new accounts.

`apps/web/src/components/onboarding/templates-step.tsx` contains:

- `TemplatesStep` (client container): fetches the catalog and requests
  AI suggestions for the current locale in parallel, handles 403
  gracefully (needs-admin note + Continue), shows AI suggestions above
  the general catalog (or a fallback note when there are none), allows
  selecting non-existing templates up to 10, submits the combined
  selection (`slugs` + `suggestions`) to
  `POST /api/whatsapp/templates/catalog/submit`, and calls
  `POST /api/onboarding { "templatesCompleted": true }` on explicit
  Continue/Skip.
- `TemplatesStepBody` (pure SSR-testable view): localized labels and
  descriptions for the 4 seeded slugs, previews with sample values
  substituted, category/status badges, disabled reasons (WhatsApp not
  connected → link to `/settings?tab=whatsapp`, needs-admin note,
  existing template disabled), submit/loading states, per-item result
  list and Continue/Skip actions.

Copy lives in `Onboarding.templates.*` and `Onboarding.steps.templates`
across `es/en/pt/ko`, with the template picker empty-state hint updated
to mention creating templates from Settings → Templates (and Meta
approval).

## Media-header multi-WABA caveat (v1 is text-only)

The catalog is text-only on purpose. Creating a template with an
image/video/document header requires Meta's Resumable Upload API, which
is authenticated with the deployment-wide `META_APP_ID` (see
[multi-waba.md](./multi-waba.md)). A deployment serving WABAs under
different Meta Apps can fail uploads for accounts whose tokens belong to
another app. Keeping catalog v1 text-only avoids that constraint; media
headers remain available through the Settings → Templates builder or
Meta WhatsApp Manager. Adding media-header starter templates later would
need a per-account app id or another upload strategy.

## Checks and tests

- `supabase/ci/template-catalog-checks.sql`: transactional checks (rolled
  back) for the 16-row seed, constraints, RLS zero policies, grants,
  unique/idempotent upsert and anon/authenticated denial.
- `supabase/ci/verify-schema.sql`: minimal existence/RLS/grant/seed
  assertions for migration 115.
- TS tests cover the pure catalog helpers, shared submit engine, single
  submit route, catalog GET route (including stored suggestions),
  canonical catalog submit route (plus legacy onboarding alias),
  AI template-suggestion prompt/parser/generator, the suggest route
  (fallback/cache/filter/persist), onboarding state/API extension,
  `WizardBody` integration, `TemplatesStep` SSR output and
  `SuggestedTemplatesBody` SSR output.
- Live Meta template creation is not exercised by unit tests; use
  `WHATSAPP_TEMPLATES_DRY_RUN=true` for local QA and a real Meta sandbox
  WABA for integration verification.
