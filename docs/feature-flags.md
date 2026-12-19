# Feature flags and plan entitlements

Chatteo has two related but distinct DB-backed systems introduced by
migration `112_feature_flags.sql` (migration `113_manual_payments.sql`
adds the two manual-payments flags, both seeded default `false`):

1. **Entitlements** (what a plan/account is allowed to use)
   - `features` — catalog of modules (`kind = 'module'`) and capabilities
     (`kind = 'capability'`, e.g. `payments.wompi_byoa`).
   - `plan_features` — matrix of `plan_id × feature_key` with `enabled`
     and optional `limit_value`.
   - `account_feature_overrides` — per-account exceptions with optional
     `expires_at`, `reason`, and `granted_by`.
   - Read through the `account_has_feature(uuid, text)` RPC
     (`service_role` only). `account_has_module(uuid, text)` is kept as
     the legacy module gate and now delegates to `account_has_feature`.

2. **Feature flags** (rollout / kill-switches, ConfigCat-style)
   - `feature_flags` — flag definition with `default_enabled` and
     `status` (`active` / `archived`).
   - `feature_flag_rules` — targeting rules (`global`, `user`, `account`,
     `plan`, `rollout`) with priority, enabled value, optional validity
     window (`starts_at` / `ends_at`), and `rollout_percentage` for
     rollout rules.
   - Audit trail in `feature_flag_audit` (inserts/updates/deletes on
     flags, rules, plan features and account overrides).

Both layers are **server-authoritative**: all six tables have RLS enabled
with **no policies** and no privileges for `PUBLIC`, `anon`, or
`authenticated`; only `service_role` has `SELECT/INSERT/UPDATE/DELETE`.
The app reads them server-side through the flags loader/API/provider
(see Runtime below).
Administration is also available in the separate internal admin app
(`apps/admin`, migration 114) with role-gated flag defaults/status edits,
rule management and account overrides; see
[admin-app.md](./admin-app.md). The SQL examples below remain the
reference for bootstrap/service-role operations and for plan features,
which are not editable from the admin UI yet.

## Entitlement precedence

`account_has_feature(target_account_id, target_feature_key)` returns:

1. A live override for `(account_id, feature_key)` where
   `expires_at IS NULL OR expires_at > now()` — `enabled` wins
   (both `true` and `false` overrides take precedence over the plan).
2. Otherwise `plan_features.enabled` for the account's live
   subscription: `status IN ('trialing', 'active')`, and a `trialing`
   subscription only counts while `trial_ends_at > now()`.
3. Otherwise `false`.

`account_has_module(account_id, module)` is an alias for
`account_has_feature(account_id, module)`. `plans.modules` remains as a
legacy catalog column and is mirrored into `plan_features` by the seed.

Seeded features:

| key | kind | free | starter | pro | business |
| --- | --- | --- | --- | --- | --- |
| `crm_ai` | module | ✓ | ✓ | ✓ | ✓ |
| `collections` | module | — | ✓ | ✓ | ✓ |
| `scheduling` | module | — | — | ✓ | ✓ |
| `dian` | module | — | — | — | ✓ |
| `parser` | module | — | — | — | ✓ |
| `broadcasts` | module | — | — | ✓ | ✓ |
| `payments.wompi_byoa` | capability | — | ✓ | ✓ | ✓ |
| `payments.bank_transfer` | capability | — | ✓ | ✓ | ✓ |
| `payments.receipt_review` | capability | — | ✓ | ✓ | ✓ |

> Migration `116_broadcasts_module.sql` adds the `broadcasts` module (Pro and
> Business only) and seeds `plan_features` for all four plans. Free/Starter
> keep `max_broadcasts_mo = 0`; Pro has a monthly quota of 20 launched
> campaigns (UTC month); Business is unlimited.

## Flag evaluation

The pure evaluator lives in `libs/feature-flags`
(`@chatteo/feature-flags`, no Next/Supabase/Node-only imports):

- `FLAG_REGISTRY` — typed keys, names, descriptions and fail-safe
  `defaultEnabled`.
- `evaluateFlag(definition, flagRow, rules, context, now)` and
  `evaluateFlags(flags, rules, context, now)`.
- `rolloutBucket(flagKey, subject)` — deterministic FNV-1a 32-bit hash
  of `${flagKey}:${subject}` modulo 100 (synchronous, identical in
  Node and browsers).

Evaluation order:

1. Missing flag row → `definition.defaultEnabled` (fail-safe).
2. Flag status not `active` (archived) → ignore rules, return the row's
   `default_enabled`.
3. Keep rules with `starts_at <= now` (or null) and `now < ends_at`
   (or null).
4. Order by subject precedence `user > account > plan > rollout > global`;
   within the same subject type by `priority DESC`, `created_at DESC`,
   `id ASC`.
5. First rule that matches the context wins and returns its `enabled`.
6. No matching rule → the row's `default_enabled`.

Rule matching uses `context.userId` for `user`, `context.accountId` for
`account`, `context.planId` for `plan`, and `global` always matches.
Rollout rules match when `rolloutBucket(flagKey, subject) <
rollout_percentage`. The stable rollout subject is
`context.subjectKey ?? context.userId ?? context.accountId ?? "global"`
(`subjectKey` is an optional explicit subject override, e.g. an
anonymous visitor id).

## Registry defaults vs DB seed

The registry holds **fail-safe code defaults** (what to use if the DB is
unavailable or the row is missing). The migration seed holds the
**current production state** so slice B can switch env reads to DB flags
without changing behavior.

| Flag key | Registry fail-safe | DB seed (current production) |
| --- | --- | --- |
| `scheduling_enabled` | `true` | `true` |
| `scheduling_google_sync_enabled` | `false` | `false` |
| `scheduling_deposits_enabled` | `false` | `true` |
| `parser_enabled` | `false` | `true` |
| `dian_enabled` | `false` | `true` |
| `dian_email_enabled` | `false` | `false` |
| `single_session_enforced` | `false` | `true` |
| `conversation_send_enforcement` | `true` | `true` |
| `ai_quota_enforcement` | `false` | `true` |
| `ai_breaker_enabled` | `true` | `true` |
| `ai_addon_packs_enabled` | `true` | `true` |
| `payments_bank_transfer_enabled` | `false` | `false` |
| `payments_receipt_review_enabled` | `false` | `false` |

The `feature_flags` seed uses `ON CONFLICT (key) DO NOTHING`, so
re-applying migration 112 never clobbers admin-edited flag defaults.
`features` and `plan_features` seeds upsert from the catalog on re-apply.

## Admin SQL examples

Run as the database owner or `service_role` (never from the browser
client). All writes are captured in `feature_flag_audit` with
`actor_user_id = auth.uid()` when a JWT subject is present, or `NULL`
for direct SQL sessions without claims.

### Create/update a flag

```sql
INSERT INTO public.feature_flags (key, name, description, default_enabled)
VALUES ('new_checkout', 'New checkout', 'Rollout of the new checkout', false)
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description;

UPDATE public.feature_flags
SET default_enabled = true,
    updated_by = NULL
WHERE key = 'new_checkout';
```

### Add targeting rules

```sql
-- Global rule (applies to everyone unless a higher-precedence rule matches).
INSERT INTO public.feature_flag_rules (flag_key, subject_type, enabled, priority)
VALUES ('new_checkout', 'global', true, 0);

-- User rule (subject_id = auth user id as text).
INSERT INTO public.feature_flag_rules (flag_key, subject_type, subject_id, enabled)
VALUES ('new_checkout', 'user', '<user-uuid>', true);

-- Account rule (subject_id = accounts.id as text).
INSERT INTO public.feature_flag_rules
  (flag_key, subject_type, subject_id, enabled, starts_at, ends_at)
VALUES
  ('new_checkout', 'account', '<account-uuid>', true,
   now(), now() + interval '7 days');

-- Plan rule.
INSERT INTO public.feature_flag_rules (flag_key, subject_type, subject_id, enabled)
VALUES ('new_checkout', 'plan', 'business', true);

-- Percentage rollout (0..100). Bucket = FNV-1a(flagKey:subject) % 100.
INSERT INTO public.feature_flag_rules
  (flag_key, subject_type, enabled, rollout_percentage, priority)
VALUES ('new_checkout', 'rollout', true, 10, 5);
```

Constraint coherence is enforced in the DB: `global` and `rollout` rules
must not set `subject_id`; `user`/`account`/`plan` rules must set it;
only `rollout` rules set `rollout_percentage`.

### Account entitlement override with expiry

```sql
INSERT INTO public.account_feature_overrides
  (account_id, feature_key, enabled, reason, expires_at)
VALUES
  ('<account-uuid>', 'scheduling', true, 'sales pilot', now() + interval '30 days')
ON CONFLICT (account_id, feature_key) DO UPDATE
SET enabled = EXCLUDED.enabled,
    reason = EXCLUDED.reason,
    expires_at = EXCLUDED.expires_at;
```

A `false` override denies a feature even when the plan includes it; an
expired override is ignored and the plan value applies again. Delete the
row to revert.

### Inspect effective state and audit trail

```sql
-- Effective entitlements for an account.
SELECT f.key, public.account_has_feature('<account-uuid>', f.key) AS enabled
FROM public.features f
ORDER BY f.key;

-- Rules for a flag in evaluation order (precedence table is in the TS evaluator).
SELECT id, subject_type, subject_id, enabled, rollout_percentage,
       priority, starts_at, ends_at
FROM public.feature_flag_rules
WHERE flag_key = 'new_checkout'
ORDER BY priority DESC, created_at DESC, id ASC;

-- Recent audit rows.
SELECT created_at, entity, entity_key, action, actor_user_id, before, after
FROM public.feature_flag_audit
ORDER BY created_at DESC
LIMIT 50;
```

## Runtime: server loader, API and client

The runtime wiring lives in:

- `apps/web/src/lib/feature-flags/server.ts` (server-only)
  - `getFeatureFlags(ctx)` / `isFeatureEnabled(key, ctx)`: load active and
    archived `feature_flags` rows plus `feature_flag_rules` with the
    service role, evaluate with the pure evaluator and cache successful
    snapshots in-process for ~30s with promise dedupe. DB/config errors
    return the `FLAG_REGISTRY` fail-safe defaults (never throw; failures
    are not cached so recovery is immediate).
  - Context is `{ userId?, accountId?, planId? }` (plus optional
    `subjectKey` for explicit rollout subjects). When a plan-targeted rule
    exists for the evaluated flag(s), `planId` is missing, and
    `accountId` is present, the loader resolves the live subscription's
    `plan_id` (`active`, or unexpired `trialing`) and caches it briefly; a
    lookup failure simply matches no plan rule.
  - `hasFeature(accountId, featureKey)` calls the `account_has_feature`
    RPC and fails closed (`false`). `getAccountFeatures(accountId)`
    resolves every catalog key from `features` (seeded fallback keys if
    the catalog query fails) through that RPC. `requireFeature(featureKey)`
    mirrors `requireModule`: resolves `getCurrentAccount()` and throws a
    localized `ForbiddenError` (403) when the entitlement is missing.
  - Test helpers: `__resetFeatureFlagsCacheForTests()` clears caches and
    overrides; `__setFeatureFlagForTests(key, value)` injects a flag value
    for unit/route tests without DB access.
- `GET /api/feature-flags`: authenticated (`getCurrentAccount`), returns
  `{ flags: Record<FlagKey, boolean>, features: Record<string, boolean> }`
  scoped to the caller's user/account, with `Cache-Control: no-store`.
  Internal rule ids/subjects/raw rows are never returned.
- `apps/web/src/components/providers/feature-flags-provider.tsx` (client):
  fetches `/api/feature-flags` once on mount (same-origin credentials),
  exposes `{ flags, features, loading }`, and fails closed to
  false/empty on loading/error. Hooks: `useFeatureFlag(key)` (typed) and
  `useFeature(featureKey)`. Wired in `DashboardShell` inside
  `AuthProvider`; the server `(dashboard)/layout.tsx` preloads
  `getFeatureFlags` + `getAccountFeatures` and passes them as
  `initialFlags`/`initialFeatures`, so the first paint already has the
  final snapshot (no sidebar nav jump or upgrade-gate flash). Server
  enforcement is always authoritative; the client snapshot is UI
  convenience only.
- `RequireModule` and `useModuleGrant` (sidebar module links) read the
  shared provider snapshot instead of making their own
  `/api/billing/subscription` calls. While the snapshot is still loading
  (e.g., if preload was unavailable), `RequireModule` renders an
  optional neutral `loadingFallback` (gates use `ModuleGateLoading`),
  never the upgrade wall; the upgrade/denied `fallback` is only shown
  after the entitlement resolves to false.

### Migrated product flags (env → DB)

These 11 keys are now DB flags only; production code no longer reads
their former env variables (`process.env.*ENABLED` / `*ENFORCEMENT`).
Behavior in production is preserved by the DB seed values while registry
defaults remain fail-safe on DB outages. Migration 113 adds two more
DB-only flags (`payments_bank_transfer_enabled`,
`payments_receipt_review_enabled`, both default `false`) for manual
transfers; see [manual-payments.md](./manual-payments.md).

| Flag key | Runtime gate / where enforced |
| --- | --- |
| `scheduling_enabled` | `lib/scheduling/gate.ts`: dashboard scheduling APIs, portal writes, AI pipeline/tool availability. |
| `scheduling_google_sync_enabled` | `lib/scheduling/gate.ts` + calendar sync/routes/webhook/cron (`connect`, `callback`, `disconnect`, `status`, webhook has no account context; sync passes account context). |
| `scheduling_deposits_enabled` | `isDepositCheckoutAvailable` in `lib/scheduling/deposits.ts` (with `collections` module + connected Wompi BYOA). |
| `parser_enabled` | `lib/parser/gate.ts`: parser APIs, inbound media hook, RSC `/documentos` pages. |
| `dian_enabled` | `lib/dian/gate.ts`: DIAN APIs, worker/drain, RSC `/facturacion` + `/settings/dian` pages. |
| `dian_email_enabled` | `dianDeliveryEmailEnabled` (DB flag AND `DIAN_EMAIL_FROM` env config): invoice send/worker/`delivery.emailConfigured`. |
| `single_session_enforced` | Middleware `ensure_active_session` eviction gate; passes `{ userId }` (account context is not loaded in middleware). |
| `conversation_send_enforcement` | Outbound send gate in `lib/billing/conversation-quota.ts` (account context). |
| `ai_quota_enforcement` | `isQuotaEnforcementEnabled` in `lib/ai/quota.ts` + auto-reply, resume route, AI config/onboarding routes/UI snapshot. |
| `ai_breaker_enabled` | `breakerEnabled` in `lib/ai/resilience.ts`, resolved asynchronously once per generate/embeddings call chain and passed to the sync circuit state helpers. |
| `ai_addon_packs_enabled` | `lib/billing/addons.ts` status/checkout sale gate (already-paid packs stay honored). |
| `payments_bank_transfer_enabled` | `lib/payments/gate.ts` (+ routes, AI tool pipeline): manual transfer/Bre-B accounts, requests, UI and `create_bank_transfer_request`, also requires `payments.bank_transfer`. |
| `payments_receipt_review_enabled` | `lib/payments/gate.ts` + `receipt-inbound.ts` / receipt APIs / `/pagos` / CollectionsPanel: manual-payment receipt capture/review (also requires `payments.receipt_review`); seeded OFF. |

Provider/secret/timeout/cron env vars (`AI_PLATFORM_ENABLED`, provider
keys/URLs/models, `DIAN_EMAIL_FROM`, `*_CRON_SECRET`,
`SCHEDULING_PORTAL_SECRET`, breaker thresholds/cooldowns, parser caps and
worker bounds) are deployment configuration, not flags, and remain in
env.

## Migration status and next slice

**Slice A (complete):** migration 112, `@chatteo/feature-flags`
registry/evaluator/tests, DB checks, and base docs.

**Slice B (this change):** server loader/cache/fail-safe fallback and
entitlement helpers in `apps/web/src/lib/feature-flags/server.ts`,
`GET /api/feature-flags`, client provider/hooks, migration of the 11
product flag gates from env reads to DB flags, and removal of those env
variables from `.env.example`/docs.

**Manual payments (migration 113):** adds
`payments_bank_transfer_enabled` and `payments_receipt_review_enabled`
(13 registry flags total), both seeded `false`. Runtime gating lives in
`apps/web/src/lib/payments/gate.ts`; enabling SQL and feature behavior
are documented in [manual-payments.md](./manual-payments.md).

**Admin app Slice 1 (migration 114, `apps/admin`):** platform admin
allow-list (`platform_admins`), `admin_audit_log`, login/guard on a
separate admin host, `/flags` for flag defaults/status + targeting rules
+ account feature overrides with role gating and audit, `/admins` with a
last-superadmin guard, and `/audit` combining `admin_audit_log` and
`feature_flag_audit`. See [admin-app.md](./admin-app.md).

**Pending:** admin UI for plan features / `plan_features` matrix and
accounts/billing/ops views (next slices); until then those remain
SQL/service-role as shown above. Manual-payments Slice 2 receipt
capture/review is implemented in code behind
`payments_receipt_review_enabled` (seeded OFF).
