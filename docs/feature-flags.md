# Feature flags and plan entitlements

Chatteo has two related but distinct DB-backed systems introduced by
migration `112_feature_flags.sql` (feature-flags Slice A):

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
The app reads them server-side (slice B adds the loader/API/provider).
There is no admin UI yet — administration is done with SQL under the
service role as shown below.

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
| `payments.wompi_byoa` | capability | — | ✓ | ✓ | ✓ |
| `payments.bank_transfer` | capability | — | ✓ | ✓ | ✓ |
| `payments.receipt_review` | capability | — | ✓ | ✓ | ✓ |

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

## Migration status and next slice

**Slice A (this change):** migration 112, `@chatteo/feature-flags`
registry/evaluator/tests, DB checks, and these docs. Runtime behavior of
the existing 11 env flags is unchanged.

**Slice B (pending):** server loader with 30s cache and fail-safe
fallback in `apps/web/src/lib/feature-flags/server.ts`, entitlement
helpers (`hasFeature`/`requireFeature`), `GET /api/feature-flags`,
client provider/hook, migration of the 11 product flag gates from env
reads to DB flags, and removal of those env variables from
`.env.example`/docs. Provider/secret/timeout/cron env vars (for example
`AI_PLATFORM_ENABLED`, keys, URLs) are configuration, not flags, and stay
in env.
