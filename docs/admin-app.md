# Platform admin app (`apps/admin`)

Internal Chatteo operations console, deployed separately as
`@chatteo/admin` (future `admin.chatteo.co`). Slice 1 covers platform
admins, feature flags / targeting rules / account feature overrides, and
the audit trail. The CRM app (`apps/web`) and landing (`apps/landing`)
are unchanged and share the same monorepo.

## Access model

- **Separate Next.js app** (`apps/admin`, local port `3002`) with its own
  build/deploy and its own host.
- **Same Supabase project and same email/password credentials**
  (Supabase Auth) as the CRM. Users sign in on the admin host with their
  existing Chatteo email/password.
- **Separate session on the admin host**: auth cookies are host-only for
  the admin origin and are not shared with `app.chatteo.co`. Logging out
  of the admin app signs out only that host's session.
- **Authorization is platform-only**: migration
  `114_admin_app.sql` adds `public.platform_admins(user_id ← auth.users,
role)`. Tenant roles (`profiles.account_role`: owner/admin/agent/viewer)
  never grant admin access. A signed-in CRM user without a
  `platform_admins` row is redirected to `/login?reason=not_admin`.
- Roles: `superadmin`, `support`, `viewer` (`platform_admins_role_check`).
- All admin mutations are recorded in `admin_audit_log` (actor, action,
  entity, entity_key, before/after JSONB). Feature-flag table changes are
  also captured by the `feature_flag_audit` trigger from migration 112.
- `platform_admins` and `admin_audit_log` have RLS enabled with **zero
  policies**; `PUBLIC`/`anon`/`authenticated` have no privileges and only
  `service_role` has DML. Neither table is account-scoped, so
  `redeem_invitation` does not need a guard entry.
- The service-role key is server-only (`apps/admin/src/lib/supabase/admin.ts`).
  It is used by the proxy/guard, server components/loaders and route
  handlers, never shipped to the browser. The browser only uses the
  Supabase URL + anon key for `signInWithPassword`.
- Mutating form POST routes enforce a **same-origin CSRF check**
  (`Origin`, falling back to `Referer`; fails closed) before auth/role
  checks and validation. Every route validates its inputs server-side and
  maps failures to short safe error codes (never raw DB text or secrets).

## Role matrix (Slice 1)

| Capability                                                                | viewer | support | superadmin |
| ------------------------------------------------------------------------- | ------ | ------- | ---------- |
| View flags, rules, overrides, overview and audit                          | yes    | yes     | yes        |
| View platform admins list                                                 | yes    | yes     | yes        |
| Create / delete account-scoped targeting rules (`subject_type = account`) | no     | yes     | yes        |
| Create / delete global / user / plan / rollout rules                      | no     | no      | yes        |
| Create / update / delete account feature overrides                        | no     | yes     | yes        |
| Edit flag `default_enabled` / `status`                                    | no     | no      | yes        |
| Add / update / remove platform admins                                     | no     | no      | yes        |

Guards:

- Removing or demoting the **last superadmin** is rejected server-side
  (`wouldRemoveLastSuperadmin`) and hidden in the UI. The guard applies to
  both demotion and removal; keeping the last superadmin as superadmin is
  allowed.
- Support can only create/delete account rules and account overrides; any
  other subject returns `403 forbidden` and is not written.
- Viewer sees no mutation forms and the route handlers reject writes with
  `403`.

Platform admin list visibility: all platform roles can read the list
(emails are looked up server-side with the service role); only
superadmins see add/update/remove forms.

## Login and session behavior

1. `/login` is public (also `/api/auth/*`). All other routes are protected
   by `apps/admin/src/proxy.ts`.
2. The login form calls `supabase.auth.signInWithPassword` with the admin
   host's browser client, then performs a full navigation to `/`.
3. The proxy validates the session with `supabase.auth.getUser()`
   (refreshing cookies when needed and copying refreshed cookies onto
   redirects), then looks up `platform_admins` by user id through the
   service role:
   - no session → page redirect `/login`; API `401 {"error":"unauthenticated"}`
   - signed in but not a platform admin → `/login?reason=not_admin`;
     API `403 {"error":"not_admin"}`
   - lookup error / misconfiguration → fail closed with
     `/login?reason=unavailable`; API `503 {"error":"unavailable"}`
4. Protected layouts/pages call `requireAdminPage()` as defense in depth.
5. Sign out is a same-origin `POST /api/auth/logout` form that clears the
   host session and redirects to `/login`.

There is no signup/password-reset flow in the admin app: users are
provisioned in the CRM by email/password, then allow-listed as platform
admins.

## Bootstrap the first superadmin (SQL)

Migration `114_admin_app.sql` intentionally does **not** seed any email or
admin row. After applying migrations, promote an existing `auth.users`
account by exact email using the SQL editor or a service-role/owner psql
session:

```sql
-- 1. Find the auth user id for the exact email (case-insensitive match).
SELECT id, email
FROM auth.users
WHERE lower(email) = lower('admin@example.com');

-- 2. Promote that user as the first superadmin.
INSERT INTO public.platform_admins (user_id, role, notes)
SELECT id, 'superadmin', 'bootstrap superadmin'
FROM auth.users
WHERE lower(email) = lower('admin@example.com')
ON CONFLICT (user_id) DO UPDATE
SET role = EXCLUDED.role,
    notes = EXCLUDED.notes;
```

Verify with `SELECT user_id, role FROM public.platform_admins;`. If the
email does not exist, create the user first (sign up in the CRM or invite
them via Supabase Auth) and re-run the promotion. Never commit real admin
emails to migrations or seed files.

## Local development

```bash
pnpm install --frozen-lockfile
cp apps/admin/.env.example apps/admin/.env.local   # fill in Supabase values
supabase db reset --local --no-seed                # applies migration 114 locally
pnpm dev:admin                                     # http://localhost:3002
```

`apps/admin/.env.local` needs:

| Variable                        | Notes                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`      | Same project as the CRM.                                                                                |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public anon key for browser sign-in.                                                                    |
| `SUPABASE_SERVICE_ROLE_KEY`     | Server-only; bypasses RLS for admin tables. Never expose to the browser or commit.                      |
| `NEXT_PUBLIC_ADMIN_URL`         | Optional canonical admin origin (extra allowed origin for CSRF checks). Local: `http://localhost:3002`. |

At least one `platform_admins` row is required for the signed-in user.
Use the bootstrap SQL above against the local database; then sign in at
`http://localhost:3002/login` with that user's email/password.

Useful checks:

```bash
pnpm --filter @chatteo/admin typecheck
pnpm --filter @chatteo/admin test
pnpm --filter @chatteo/admin lint
supabase db query --local --file supabase/ci/verify-schema.sql
db=$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n 1)
docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < supabase/ci/admin-app-checks.sql
```

## UI pages

Theme: the admin app uses the Chatteo app's default dark + emerald design
tokens (copied into `apps/admin/src/app/globals.css` with `@theme inline`
mappings: neutral `oklch` surfaces, primary `#065F46`, hover `#054A36`,
primary-soft tints, radii `0.625rem`, status tokens, Inter via
`next/font`). Semantic utilities (`bg-background`, `bg-card`, `bg-muted`,
`border-border`, `text-foreground`, `text-muted-foreground`,
`bg-primary`/`text-primary-foreground`, `bg-primary-soft`, `ring-ring`,
`status-*`) are used throughout; admin stays dark-only with no theme
picker.

Layout: protected routes share a left sidebar on desktop (`Chatteo` +
`Admin` marker, navigation pills, account email/role and sign-out form at
the bottom) and a horizontal-scroll top nav with account controls on
mobile. Content is constrained to `max-w-6xl` with consistent page
headers (title + lead).

- `/` — overview: compact summary panel (active/archived flags, targeting
  rules, account overrides, platform admins, feature catalog) with quick
  links to Flags/Overrides/Admins/Audit and the latest 10 audit entries
  (safe fields only).
- `/flags` — scannable flag list only (key, name, default on/off, status,
  rules count, updated); each row links to `/flags/[key]`. Supports
  optional `?status=active|archived|all` and `?q=` GET filters with
  counts. Links to `/overrides`; non-superadmins see a role-aware
  read-only note.
- `/flags/[key]` — flag detail: breadcrumb back to Flags, header with
  name/key/description and default/status/rule-count badges. Superadmins
  get the default/status edit form (`POST /api/flags/update`); targeting
  rules for this flag are listed/created/deleted per the role matrix
  (rule form locks the flag key via a hidden `flag_key`; delete forms
  carry `rule_id` + hidden `flag_key`); links to `/audit?source=flags`.
  Unknown keys render a clean "Flag not found" error state.
- `/overrides` — account feature overrides list/create/update/delete
  (superadmin + support; viewer read-only) using the features catalog
  and plans count; forms post to `/api/overrides/upsert` and
  `/api/overrides/delete`.
- `/admins` — platform admins list joined with auth emails server-side;
  superadmin add/update/remove with last-superadmin guard.
- `/audit` — newest 100 `admin_audit_log` entries and newest 100
  `feature_flag_audit` entries, read-only, with escaped JSON snapshots.
  Source tabs (`?source=admin|flags`, default `admin`) render one table
  at a time; snapshots stay in `<details>` with a tokenized dark code
  panel.
- `/login` — email/password login on the dark/emerald theme,
  `not_admin` / `unavailable` banners, sign-out form.

Action redirects (all via `runAdminFormAction` 303 with safe notice/error
codes; path callbacks are validated by `safeAdminPath` and fall back to
`/flags` when unsafe):

- `/api/flags/update` → `/flags/[submitted key]` (fallback `/flags`).
- `/api/flags/rules/create` and `/api/flags/rules/delete` →
  `/flags/[flag_key]` from the form (fallback `/flags`).
- `/api/overrides/upsert` and `/api/overrides/delete` → `/overrides`.
- `/api/admins/*` → `/admins`.

The admin UI copy is English-only (internal tool); all app UI is
server-rendered forms with progressive enhancement (no client data
fetching, no secrets in the client bundle explicit error/empty/loading
states).

## Future deploy (not part of Slice 1)

No Render service or domain is created in Slice 1. When promoting the
app:

- Create a Render web service (rootDir repo root, branch `main`) for
  `admin.chatteo.co` and point DNS at it. Keep `apps/admin` independent
  from the CRM/landing deploy hooks.
- Example build/start commands (same standalone bundle pattern as the CRM):

  ```bash
  # build
  corepack pnpm install --frozen-lockfile --filter @chatteo/admin... \
    && corepack pnpm --filter @chatteo/admin build \
    && cp -r apps/admin/.next/static apps/admin/.next/standalone/apps/admin/.next/static
  # start (from repo root)
  node apps/admin/.next/standalone/apps/admin/server.js
  ```

- Set the same `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  and server-only `SUPABASE_SERVICE_ROLE_KEY` on the admin service plus
  `NEXT_PUBLIC_ADMIN_URL=https://admin.chatteo.co`. The admin service can
  be on its own subdomain; auth cookies stay host-only for that origin.
- **Recommended hardening:** put **Cloudflare Access** in front of
  `admin.chatteo.co` (allow-list the internal team / IdP group) as a
  second gate before the app's own `platform_admins` check. It is optional
  and not wired in Slice 1; the app must remain secure without it.
- Wire the new service into the deploy workflow when the owner approves
  creating it; do not flip production `feature_flags` rows as part of
  deploy.

## Out of scope for Slice 1 (next slices)

- Accounts / users / support tools, subscriptions and usage views.
- Billing operations, invoices, Wompi events, manual payment review in
  admin.
- Crons / webhooks / parser queue / AI usage and cost views.
- Plans/features catalog editor and plan_features matrix editor (still
  SQL as documented in `docs/feature-flags.md`).
- Render admin service creation + `admin.chatteo.co` domain + Cloudflare
  Access setup.
