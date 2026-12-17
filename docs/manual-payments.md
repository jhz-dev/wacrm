# Manual payments (bank transfer / Bre-B)

Status: **Slice 1 complete** (migration `113_manual_payments.sql`).
Slice 1 ships per-account bank accounts, manual payment requests, the
settings/inbox UI, and the AI tool `create_bank_transfer_request`.
Receipt capture, parser extraction and human review (`/pagos`) are
**pending Slice 2**; the tables/columns/flags for them already exist.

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
- `manual_payment_receipts` — schema only in Slice 1: links a request to
  a `parser_documents` row plus contact/conversation/message, status
  (`processing|needs_review|failed|confirmed|rejected`), `extracted` /
  `match` JSONB, review fields. Members read; writes `service_role` only.
- `parser_documents` — new `purpose` (`parser|payment_receipt`, default
  `parser`) and nullable `payment_request_id`, index
  `(account_id, purpose, status)`. Existing rows stay `parser`. Parser
  list/count/limits/exports/detail queries now filter
  `purpose = 'parser'` so future receipt documents never leak into the
  parser module or consume its quota.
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
(reserved for Slice 2: `payments.receipt_review` +
`payments_receipt_review_enabled`) and `requireManualPaymentsContext`.
Any error resolves to denied. No new environment variables/flags were
added; both are DB-only.

Role policy (mirrored in UI and server):

- Reads (`GET /api/payments/bank-accounts`, `GET /api/payments/manual-requests`,
  `GET /api/payments/manual-requests/[id]`): **viewer+**.
- Mutations (create/update/delete bank accounts, create/cancel requests,
  AI tool): **admin+** on the HTTP routes (`hasMinRole(role, "admin")`);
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
`account_feature_overrides` (`payments.bank_transfer`). Keep
`payments_receipt_review_enabled` OFF until Slice 2 is deployed.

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

All routes require session + `requireManualPaymentsContext(minRole)`:
401 unauthenticated, 403 role/feature/flag denied.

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
- Copy lives in all four locales (`messages/{es,en,pt,ko}.json`) under
  `Payments.bankAccounts`, `Payments.manualRequests.api` and
  `Collections.manual` (plus `Collections.panel` for the existing links).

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

## Slice 2 (pending)

Receipt capture from WhatsApp media (`parser_documents.purpose =
'payment_receipt'` + `manual_payment_receipts`), parser receipt
extraction/prompt/vision, worker routing that drains receipts without
requiring the parser module/flag, `/api/payments/receipts*` review
endpoints (list/detail/private file confirm/reject, admin+, idempotent
post-payment effects), `/pagos` "Pagos por confirmar" UI + sidebar, and
landing/copy updates. Do not enable
`payments_receipt_review_enabled` until that slice is deployed.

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
