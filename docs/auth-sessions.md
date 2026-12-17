# Auth sessions: one active session per user

Chatteo enforces **one active session per user** across devices and browsers.
Signing in anywhere replaces the previous session; the older device is evicted
with a friendly message on its next request. This is app-level enforcement for
all plans, independent of billing/seat logic.

## Mechanism

Supabase access tokens carry a `session_id` claim (the `auth.sessions` primary
key). Refresh token rotation keeps the same `session_id`, so a device keeps its
identity across token refreshes.

Migration **108** (`supabase/migrations/108_single_session.sql`) adds:

| Object | Purpose |
| --- | --- |
| `public.user_active_sessions` | One row per user (`user_id` PK, FK to `auth.users` `ON DELETE CASCADE`) storing the active `session_id` UUID plus timestamps/optional metadata. RLS enabled with **no client policies** and no direct table privileges for `anon`/`authenticated`. |
| `activate_user_session()` | SECURITY DEFINER (`SET search_path = public`). Upserts the caller's row from `auth.uid()` + `auth.jwt()->>'session_id'`. Last login wins; idempotent when the `session_id` is unchanged. |
| `ensure_active_session()` | SECURITY DEFINER. If the caller has no row yet (pre-migration session or a callback that could not activate), inserts it with the caller's claim; never overwrites an existing row. Returns the active session UUID for the middleware to compare. |
| `release_user_session()` | Optional logout cleanup: deletes the caller's row only when it matches the caller's current `session_id`. Not required for correctness because `activate_user_session` overwrites. |

RPCs are self-scoped (identity derives from the JWT, never from request
arguments) and executable by `authenticated` and `service_role`; `anon` is
revoked.

## Server flow

1. **Password login** (`/login`) calls `POST /api/auth/session/activate` after
   `signInWithPassword` succeeds and waits for `200 {ok:true}` before navigating.
   If activation fails the page shows an error and stays on `/login`.
2. **Email links** (`/auth/callback`: confirmation, recovery, invite, magic
   link) call `activate_user_session()` server-side after the exchange/OTP
   succeeds. Activation is best-effort: failures are logged (code only) and
   never break the redirect.
3. **Activate endpoint** (`POST /api/auth/session/activate`) validates
   same-origin (`Origin` vs `Host` / `x-forwarded-host`), requires a valid
   session (401), reads the `session_id` claim from the server session (422
   `no_session_id` if absent), and calls `activate_user_session()` through the
   user-scoped client. The body is ignored. Runs even when enforcement is off.

## Middleware enforcement

`apps/web/src/middleware.ts` runs after the existing `getUser()` refresh (issue #288).

- Only active when the DB feature flag `single_session_enforced` is on
  (registry default **OFF**, fail-safe; production seed is ON). Middleware
  passes `{ userId }` because account context is not loaded there. See
  [docs/feature-flags.md](./feature-flags.md).
- If the user is signed in, the flag is on, and the path is not exempt
  (`/auth/*`, `/api/auth/session/*`, `/logout`):
  - Decode `session_id` from the (possibly refreshed) access token. Legacy
    tokens without the claim are allowed through.
  - Call `ensure_active_session()`. On DB/network error the middleware
    **fails open** and logs only an error code (availability over eviction).
  - If the returned active UUID differs from the token's `session_id`:
    - `/api/*` returns `401` JSON `{ "error": "<localized>", "code": "session_replaced" }`.
    - Pages redirect to `/login?reason=session_replaced`.
    - Both branches expire every incoming `sb-*-auth-token*` cookie (including
      chunked `.0`/`.1` and verifier variants) and deliberately do **not** copy
      refreshed cookies for the evicted session.
- Matching sessions keep the existing behavior and preserve rotated auth
  cookies on redirects.
- `/login?reason=session_replaced` shows the localized explanation (es/en/pt/ko)
  and lets the user sign in again; that login replaces the other device.

Logout (`SessionsCard` global sign-out, `/join` sign-out) keeps working: the
stale row does not block future logins because `activate_user_session` upserts
over it; `release_user_session` is available for optional cleanup.

## Configuration

- `single_session_enforced` is a DB feature flag (`feature_flags`,
  migration 112), not an env variable. The registry default is OFF
  (fail-safe); the DB seed sets it ON for current production.
- Enable/disable with SQL under the service role as shown in
  [docs/feature-flags.md](./feature-flags.md#admin-sql-examples).

## Rollout & rollback

1. Apply migration 108 (expand-only, idempotent) and deploy the code with the
   flag unset/OFF. Activation already records rows; middleware does not block.
2. Enable the `single_session_enforced` flag in staging and test two browsers:
   login A → login B → next request in A redirects to
   `/login?reason=session_replaced` (API returns 401 `session_replaced`),
   refresh in B keeps working, recovery link replaces A, global sign-out lets A
   log in again.
3. Enable in production only with explicit owner approval.
4. Rollback: set `single_session_enforced` to `false` in `feature_flags` (no
   app redeploy needed). The table
   and RPCs remain harmless and expand-only.

## Known limitations / tradeoffs

- **Access-token window / direct Supabase calls**: the check covers every
  page and API of the app. A replaced device's raw access token could still be
  used directly against PostgREST/Realtime until it expires (≤1 hour) because
  Supabase does not revoke issued access tokens. Future mitigation: RLS
  `session_is_valid()` helper or shorter JWT expiry.
- **Latency**: one extra RPC (`ensure_active_session`) per authenticated
  non-exempt request while enforcement is on.
- **Fail-open**: if the database/RPC is unavailable, requests are allowed
  rather than locking every user out. The activate endpoint itself is
  fail-closed for password login (the page retries), and callbacks stay
  best-effort.
- **Pre-migration sessions**: the first request claims the row with its
  `session_id`; a later login on another device replaces it normally.
- **Races**: two simultaneous logins both call `activate`; the last one to
  commit wins, which is acceptable. `ensure_active_session` uses
  `ON CONFLICT DO NOTHING` and never wins over activation.

## Verification

- Static migration checks: `apps/web/src/lib/auth/single-session-migration.test.ts`.
- Unit/route tests: `apps/web/src/lib/auth/single-session.test.ts`,
  `apps/web/src/app/api/auth/session/activate/route.test.ts`,
  `apps/web/src/app/auth/callback/route.test.ts`, `apps/web/src/middleware.test.ts`,
  `apps/web/src/app/(auth)/login/page.test.tsx`.
- Local SQL: `supabase db reset --local --no-seed`, then
  `supabase db query --local --file supabase/ci/verify-schema.sql`,
  `supabase/ci/tenant-write-checks.sql` and
  `supabase/ci/single-session-checks.sql`; re-apply migration 108 to verify
  idempotency.
