# Manual payments (bank transfer / Bre-B)

Status: **Slice 2 complete** (no new migration; builds on
`113_manual_payments.sql`). Slice 1 ships per-account bank accounts,
manual payment requests, the settings/inbox UI, and the AI tool
`create_bank_transfer_request`. Slice 2 ships WhatsApp receipt capture,
parser extraction/routing, human review APIs, post-payment confirmation
effects and the `/pagos` UI. Slice 3 (landing/billing copy) remains
optional follow-up.

Wompi BYOA payment links stay unchanged and continue to work alongside
manual transfers.

## Data model (migration 113)

- `account_bank_accounts` — account-scoped bank accounts for transfer
  instructions: `label`, `bank_name`, `account_type` (`savings` |
  `checking`), `account_number` (digits 4..40), `id_type` (`cc` | `nit`),
  `id_number` (digits 5..20), `holder_name`, optional `bre_b_key`,
  `is_default` (partial unique index: one default per account),
  `created_by_user_id`. Members read via `is_account_member(account_id)`;
  writes are `service_role` only.
- `manual_payment_requests` — immutable `bank_account_snapshot` JSONB,
  `amount_cents > 0` (INTEGER max `2_147_483_647`), `currency = 'COP'`,
  `concept` 1..100, `status` (`pending|confirmed|rejected|expired|cancelled`),
  idempotency `request_id` (unique partial per `account_id`), `sent_at`,
  `expires_at` default `now() + 30 days`, confirmation/rejection/cancel
  timestamps. Contact/conversation/deal/bank-account FKs are
  `ON DELETE SET NULL`; the snapshot survives edits/deletes.
  Members read; writes `service_role` only.
- `manual_payment_receipts` — links a request to a `parser_documents`
  row plus contact/conversation/message, status
  (`processing|needs_review|failed|confirmed|rejected`), `extracted` /
  `match` JSONB (canonical receipt + amount match), review fields.
  Members read; writes `service_role` only. `parser_document_id` is
  unique partial and `ON DELETE SET NULL`; a missing/deleted document
  leaves the receipt manually reviewable (file preview unavailable).
- `parser_documents` — `purpose` (`parser|payment_receipt`, default
  `parser`) and nullable `payment_request_id`, index
  `(account_id, purpose, status)`. Existing rows stay `parser`.
  Parser list/count/limits/exports/detail/PATCH/approve/retry/delete/
  file/inbound queries filter `purpose = 'parser'`, so receipt documents
  never leak into the parser module, its UI/API or consume its quota.
  The parser queue claim RPC and cron worker are purpose-agnostic and
  drain both purposes **without** the parser module/flag gate.
- `redeem_invitation` is redeclared from 112 with all prior data-guards,
  seat revalidation and `account_feature_overrides`, adding the three new
  tables.
- `feature_flags` seeds `payments_bank_transfer_enabled` and
  `payments_receipt_review_enabled`, both `default_enabled = false`
  (`ON CONFLICT DO NOTHING`).

## Gating and flags

Manual transfer features require **both** layers, fail-closed:

1. Plan entitlement `payments.bank_transfer` (Starter/Pro/Business via
   the 112 matrix; Free is denied). Checked with `hasFeature` /
   `account_has_feature`.
2. DB flag `payments_bank_transfer_enabled` (registry default `false`).
   Checked with `isFeatureEnabled` for `{ accountId, userId }`.

`apps/web/src/lib/payments/gate.ts` exposes
`bankTransferEnabledForAccount`, `receiptReviewEnabledForAccount`
(`payments.receipt_review` + `payments_receipt_review_enabled`),
`requireManualPaymentsContext` and `requireReceiptReviewContext`
(fail-closed receipt review routes). Any error resolves to denied. No
new environment variables/flags were added; both are DB-only.

Role policy (mirrored in UI and server):

- Reads (`GET /api/payments/bank-accounts`, `GET /api/payments/manual-requests`,
  `GET /api/payments/manual-requests/[id]`, `GET /api/payments/receipts*`):
  **viewer+**.
- Mutations (create/update/delete bank accounts, create/cancel requests,
  confirm/reject receipts, AI tool): **admin+** on the HTTP routes
  (`hasMinRole(role, "admin")`);
  the AI tool runs server-side on behalf of the account's auto-reply
  config owner and is gated by feature+flag, not by an interactive role.
- The settings UI hides mutations for non-admins; the inbox panel is
  already admin-only through `CollectionsPanel` + `collections` module.

### Enabling with SQL (service role)

The flags remain OFF until approved. To canary one account:

```sql
INSERT INTO public.feature_flag_rules
  (flag_key, subject_type, subject_id, enabled, priority)
VALUES
  ('payments_bank_transfer_enabled', 'account', '<ACCOUNT_ID>', true, 0);
```

Global enable:

```sql
UPDATE public.feature_flags
SET default_enabled = true
WHERE key = 'payments_bank_transfer_enabled';
```

Disable by flipping the rule to `false`/deleting it or setting the flag's
`default_enabled = false`. Entitlement overrides still work through
`account_feature_overrides` (`payments.bank_transfer` /
`payments.receipt_review`). Receipt review uses the same SQL pattern
with `payments_receipt_review_enabled` and remains OFF until explicitly
approved; enabling receipt review does not require the bank-transfer
flag to be on for review APIs (capture still needs both flags for the
receipt feature).

## Services (`apps/web/src/lib/payments/`)

- `validation.ts` — pure shared validators/normalizers (`validateBankAccountInput`,
  `parseManualAmountCents`, `validateManualConcept`, DTO types), safe to
  import from client components.
- `bank-accounts.ts` — account-scoped CRUD on the service-role client
  with explicit `account_id` filters. Default semantics: the first
  account is default; setting a default clears the previous one for that
  account; unsetting/deleting the default promotes the oldest remaining
  account (or none when empty).
- `manual-payments.ts` — `createManualPaymentRequest`:
  validate amount/concept/requestId → replay by `(account_id, request_id)`
  → tenancy for contact/deal/conversation (conversation must belong to
  the contact; absent conversation resolves the contact's existing
  thread, never creates a chat) → pick bank account (explicit → default
  → oldest; `config_required` when none) → freeze snapshot → insert
  pending with 30-day expiry → optional WhatsApp send through
  `sendMessageToConversation` (no quota bypass) and `sent_at` update.
  A Meta/send failure never reverts the request: it returns `sent: false`
  plus `instructionsText` so the agent can copy manually. Also
  `buildManualPaymentInstructionsEs`, `listManualRequests`,
  `getManualRequest`, `cancelManualRequest` (conditional
  `pending → cancelled`).
- `api-helpers.ts` — stable validation-code → HTTP 400 mapping.
- `receipts.ts` — pure canonical receipt amount→cents conversion
  (`parseDecimalToMinorUnits`, never floats), amount match builder
  `{amount_matches, expected_amount_cents, extracted_amount_cents,
  delta_cents}` (`delta = extracted - expected`) and
  `syncReceiptReviewState` used by the parser worker to update the
  linked receipt (`needs_review` + extracted/match or `failed`).
- `receipt-inbound.ts` — best-effort WhatsApp media hook
  (`maybeEnqueuePaymentReceiptFromWhatsApp`).
- `receipt-review.ts` — account-scoped receipt list/detail/file-metadata
  queries plus `confirmReceipt` / `rejectReceipt` state machines and
  best-effort post-payment effects.

Stable API failure codes: `invalid_amount`, `amount_too_large`,
`invalid_concept`, `invalid_request_id`, `config_required` (HTTP 409),
`contact_not_found`, `deal_not_found`, `conversation_not_found`,
`bank_account_not_found` (404, never reveal another tenant's ids),
`save_failed` (500). Bank account validation codes:
`invalid_label`, `invalid_bank_name`, `invalid_account_type`,
`invalid_account_number`, `invalid_id_type`, `invalid_id_number`,
`invalid_holder_name`, `invalid_bre_b_key`. Mutating routes are rate
limited with `RATE_LIMITS.adminAction` per user; reads use
`RATE_LIMITS.billingRead`.

## APIs

| Route | Method | Role | Notes |
| --- | --- | --- | --- |
| `/api/payments/bank-accounts` | GET | viewer+ | lists accounts (default first, then oldest) |
| `/api/payments/bank-accounts` | POST | admin+ | create; first account becomes default; 201 |
| `/api/payments/bank-accounts/[id]` | PATCH | admin+ | partial update incl. `{ isDefault: true }` |
| `/api/payments/bank-accounts/[id]` | DELETE | admin+ | promotes oldest remaining if default deleted |
| `/api/payments/manual-requests` | GET | viewer+ | filters `contactId`, `conversationId`, `status`, `limit` |
| `/api/payments/manual-requests` | POST | admin+ | body `contactId`, optional `conversationId`/`dealId`/`bankAccountId`/`requestId`, `amountCents`, `concept`; returns `{ request, sent, instructionsText }`; 201 new / 200 replay |
| `/api/payments/manual-requests/[id]` | GET | viewer+ | account-scoped detail |
| `/api/payments/manual-requests/[id]/cancel` | POST | admin+ | only `pending` → `cancelled`; 409 otherwise |
| `/api/payments/receipts` | GET | viewer+ | filters `status` (comma or repeated; default all), `payment_request_id`, `contact_id`, `limit≤100`; newest first; request summary, extracted/match/review, `contactName`, `detectedMime`, `fileAvailable`; no cross-tenant rows |
| `/api/payments/receipts/[id]` | GET | viewer+ | account-scoped detail |
| `/api/payments/receipts/[id]/file` | GET | viewer+ | authenticated original proxy from the linked `parser_documents` bucket/path scoped to account; inline image/PDF, `no-store`/`nosniff`, sanitized `Content-Disposition`; 404 cross-tenant/missing doc/file |
| `/api/payments/receipts/[id]/confirm` | POST | admin+ | body optional `{note}` ≤1000; receipt `needs_review|failed` → `confirmed`, request `pending` → `confirmed`; runs effects best-effort; returns `{receipt, request, confirmation_sent}`; 409 conflicts |
| `/api/payments/receipts/[id]/reject` | POST | admin+ | body optional `{reason}` ≤1000; receipt `needs_review|failed` → `rejected`; request stays `pending` |

Manual-request/bank-account routes require session +
`requireManualPaymentsContext(minRole)`; receipt routes require
`requireReceiptReviewContext(minRole)` (`payments.receipt_review` +
`payments_receipt_review_enabled`). Both return 401 unauthenticated and
403 role/feature/flag denied. Mutating routes use
`RATE_LIMITS.adminAction`; reads/files use `RATE_LIMITS.billingRead`.

## Receipt capture and parser extraction (Slice 2)

- **WhatsApp inbound hook**: after the webhook persists a non-replay
  `image`/`document` message, it calls
  `maybeEnqueuePaymentReceiptFromWhatsApp` first. If it enqueues, the
  normal parser hook is skipped; otherwise the parser hook runs
  unchanged. Both hooks never throw/block the webhook.
- Hook conditions: `payments.receipt_review` entitlement AND
  `payments_receipt_review_enabled` flag; durable `chat-media` URL owned
  by the account (`parseMediaUrl` + `assertAccountPath`); input kind
  PDF/JPEG/PNG/WEBP only (XML/ZIP rejected); latest pending non-expired
  `manual_payment_requests` for the account+contact preferring a
  matching `conversation_id` (newest `created_at` first); dedupe by
  `message_id` across parser documents/receipts plus the unique index.
  It inserts `parser_documents` (`purpose='payment_receipt'`,
  `doc_type=null`, `source_channel='whatsapp_media'`, storage
  `chat-media`/path, `status='queued'`, `size_bytes=0`,
  `payment_request_id`) and `manual_payment_receipts`
  (`status='processing'`, ids). If the receipt insert fails, the parser
  row is deleted best-effort and the hook returns a safe failure reason.
  It never enforces the parser module cap/flag.
- **Parser worker**: `processParserDocument` branches on
  `doc.purpose`. Receipt documents allow only PDF/image inputs; PDF text
  uses the platform AI text model, images use the platform vision model
  (no BYOK, no CRM/contact data in the prompt). Extraction returns the
  canonical receipt fields (`amount` decimal string, `currency`,
  `paid_at`, `reference`, `sender_name`, `recipient_name`,
  `recipient_account_last4`, `bank_name`), normalizes the amount to
  integer cents with parser/money helpers and stores `match` vs the
  linked request amount. The parser document always ends
  `needs_review` (never auto-approved) and the receipt row is synced to
  `needs_review` with `extracted`/`match`. Transient failures requeue
  the parser doc with backoff while the receipt stays `processing`;
  permanent failures or exhausted attempts mark the parser doc
  `failed` and the receipt `failed` (still manually reviewable/confirmable
  with its original). Cost/tokens/model/provider are stored on
  `parser_documents` like parser docs. Cron/worker drain both purposes
  without requiring the parser module or `parser_enabled`.
- **Verification**: parser module list/detail/PATCH/approve/retry/
  delete/file/export/limits only see/accept `purpose='parser'`;
  payment_receipt docs resolve 404/409 or are excluded.

## Confirmation effects and idempotency

`POST /api/payments/receipts/[id]/confirm`:

1. Loads the account-scoped receipt; allowed only from `needs_review` or
   `failed` (confirmed → 409 `already_confirmed`, rejected → 409
   `already_processed`, processing → 409 `invalid_status`).
2. Loads the linked request; requires `status='pending'` and
   `expires_at > now` (confirmed → 409 `already_confirmed`, other
   terminal → 409 `already_processed`, expired → 409 `request_expired`).
3. Conditionally updates receipt `.in(status,[needs_review,failed])` to
   `confirmed` with `reviewed_by/at/note`, then conditionally updates the
   request `.eq(status,'pending')` to `confirmed` with
   `confirmed_at/by`. If the request update loses the race, the receipt
   transition is rolled back best-effort and the response is
   409 `already_confirmed`/`already_processed` with **no effects**.
4. Best-effort effects (never revert the confirmed payment): if
   `deal_id`, set `deals.status='won'` (account-scoped) and call
   `cancelCollectionReminders(..., reason='deal_won')`; if an existing
   conversation exists (request `conversation_id` or the contact's
   conversation, never creating a new chat), send the Spanish
   confirmation text via `sendMessageToConversation` with
   `senderId: null` and `bypassConversationQuota: true`. Failures log
   only ids/codes. Response includes `confirmation_sent`.

Reject keeps the request `pending` so another receipt can be submitted.
Never log receipt contents, extracted fields, account numbers or
confirmation text; only ids/codes/status.

## UI

- **Settings → Pagos** (`components/settings/bank-accounts-settings.tsx`,
  rendered by `PaymentsConfig` after the Wompi cards): section
  "Cuentas para transferencia / Bre-B" visible only when
  `useFeature("payments.bank_transfer")` and
  `useFeatureFlag("payments_bank_transfer_enabled")` are both true.
  Lists cards (label, bank, type, account number, holder, ID, Bre-B,
  default badge) and provides add/edit/delete/set-default for admins with
  client validation via `validateBankAccountInput`; non-admins see
  read-only list + admin note; toasts for errors/success.
- **Inbox `CollectionsPanel`** (`components/inbox/manual-payment-panel.tsx`):
  keeps the Wompi link flow and adds a "Transferencia / Bre-B" block when
  feature+flag are on. Fetches `/api/payments/bank-accounts` and the
  contact's requests; account selector (default preselected), amount
  prefilled from the open deal (pesos → cents via `pesosToCents`),
  concept prefilled from contact name, create/send request, shows
  instructions with copy when `sent:false`, and lists contact requests
  with status/amount/concept/account/sent state and cancel for pending.
  With no configured accounts it shows a CTA to `/settings/payments`.
  Feature/flag off hides the entire block.
- **`/pagos` "Pagos por confirmar"** (`app/(dashboard)/pagos/page.tsx`,
  `components/payments/payment-review-view.tsx`): client-gated by
  `useFeature("payments.receipt_review")` AND
  `useFeatureFlag("payments_receipt_review_enabled")` (off → unavailable
  state, no fetch) and wrapped in `RequireModule module="collections"`.
  Default list fetches pending receipts
  (`status=processing,needs_review,failed`), with a recent/all toggle
  and refresh. Cards show concept, expected amount, contact, request/
  receipt status, extracted amount/date/reference/sender/recipient/
  bank/last4, match badge (coincide/no coincide/sin monto), image/iframe
  preview through the authenticated file endpoint, and admin+ inline
  confirm (with warning/confirmation + optional note) / reject (with
  optional reason). Loading/empty/error/retry and toasts included; no
  console logs with PII.
- **Sidebar**: `Pagos` link (`/pagos`) visible only when the
  `collections` module is granted plus receipt feature+flag; header
  title `payments`; `/pagos` is in middleware `protectedPaths`.
- **Inbox `ManualPaymentPanel`**: when receipt feature+flag are on,
  shows a "Revisar comprobantes en Pagos" link, fetches the contact's
  receipts (`/api/payments/receipts?contact_id=...`) and shows the
  latest receipt status under each request; refreshes after creating a
  request. With the receipt flag off it does not fetch receipts.
- Copy lives in all four locales (`messages/{es,en,pt,ko}.json`) under
  `Payments.bankAccounts`, `Payments.manualRequests.api`,
  `Payments.receipts` (UI + API errors), `Collections.manual` and
  `Sidebar`/`Header` `payments` (plus `Collections.panel` for the
  existing links). Client confirmation text is hardcoded Spanish
  (mirrors Wompi).

## AI tool

`create_bank_transfer_request` (`apps/web/src/lib/ai/tools/bank-transfer-request.ts`):

- Params: `amount_cents` (required, integer COP cents ≤ `2_147_483_647`,
  digit strings accepted) and optional `name` (concept, default
  "Pago por transferencia", capped at 100 chars).
- Fail-closed gating on tool name, `payments_bank_transfer_enabled`
  flag + `payments.bank_transfer` feature, and the per-turn
  `hasNewerInbound` guard.
- Deterministic `requestId` from account + wamid (or conversation) +
  contact + amount + concept; retries replay the same request without
  resending.
- Calls `createManualPaymentRequest` with `sendToChat: true` using the
  default/oldest bank account; returns
  `{ ok: true, request_id, monto, enviado_al_chat }` or
  `{ ok: false, error }` (Spanish, including a clear message when no
  bank account is configured). Never throws on expected failures.
- Wired in `pipeline.ts` only for `auto_reply` when the `collections`
  module is on and the feature+flag gate passes; draft and playground
  never receive or execute tools. The prompt adds bank-transfer
  instructions only when the tool is offered.

## Security / PII

- Never log account numbers, ID numbers, holder names, Bre-B keys,
  instructions content or receipt contents. Logs use ids, account and
  stable error codes only.
- Routes/services always filter by the session `accountId`; cross-tenant
  ids return 404/nothing. RLS lets authenticated members read only their
  account rows; `authenticated`/`anon` have no writes and no direct
  access to feature flag tables.
- `redeem_invitation` refuses to delete an old account that has bank
  accounts, requests or receipts (functional check in
  `supabase/ci/manual-payments-checks.sql`).
- `.env.example` unchanged: no new env flags; DB flags only.

## Slice 3 (pending / optional)

Landing pricing/mock/FAQ copy mentioning Wompi link or transfer/Bre-B
with receipt review (all 4 locales), without changing prices/limits/
modules.

## Local verification

```bash
supabase db reset --local --no-seed
supabase db query --local --file supabase/ci/verify-schema.sql
```

Then run the functional checks in one transaction (each file starts with
`BEGIN` and ends with `ROLLBACK`):

```bash
for f in tenant-write-checks manual-payments-checks feature-flags-checks \
         parser-checks scheduling-checks; do
  supabase db query --local --file "supabase/ci/${f}.sql"
done
```

Re-apply `supabase/migrations/113_manual_payments.sql` against the local
DB to verify idempotency (tables/columns/indexes/policies/seed/function
replace are all idempotent).
