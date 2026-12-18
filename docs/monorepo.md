# Monorepo (Turborepo)

Chatteo is a pnpm + Turborepo workspace:

```text
apps/
  web/            # app.chatteo.co — Next.js fullstack (UI + API route handlers + crons + middleware)
  landing/        # chatteo.co — Next.js marketing/ISR site
  admin/          # admin.chatteo.co (future) — Next.js platform admin console (@chatteo/admin, local port 3002)
  mcp-server/     # wacrm-mcp MCP server (published package)
libs/
  billing-catalog/# @chatteo/billing-catalog — shared plan ids/prices/limits/modules (web + landing)
  feature-flags/  # @chatteo/feature-flags — flag registry + pure evaluator
packages/
  emails/         # @chatteo/emails — React Email auth templates
supabase/         # migrations + CI SQL checks (shared by both apps via repo root)
docs/ scripts/ demos/
```

## Why

- One place for shared catalogs (`libs/*`) and non-app packages (`packages/*`).
- Turbo caches and orchestrates `lint`, `typecheck`, `test` and `build` per workspace.
- `apps/web` remains a fullstack Next app for now (UI + route handlers in
  one deployable); a separate backend/worker app can be extracted later without
  moving domain logic if/when needed.
- `apps/admin` is a separate Next app + deploy for internal platform
  operations (feature flags/rules/overrides, platform admins, audit); it
  shares the Supabase project and repo tooling but keeps its own login
  session on the admin host. See [admin-app.md](./admin-app.md).

## Commands (run from repo root)

```bash
pnpm install
pnpm dev                              # web + landing in parallel
pnpm dev:web                          # http://localhost:3000
pnpm dev:landing                      # http://localhost:3001
pnpm dev:admin                        # http://localhost:3002
pnpm --filter @chatteo/web dev        # http://localhost:3000
pnpm --filter @chatteo/landing dev    # http://localhost:3001
pnpm --filter @chatteo/admin dev      # http://localhost:3002
pnpm run typecheck                    # all workspaces with a typecheck script
pnpm run test                         # web + landing + admin + emails
pnpm run lint                         # web + admin ESLint
pnpm run build                        # all builds (CI; do not run locally unless needed)
pnpm --filter @chatteo/web test src/lib/billing
pnpm --filter @chatteo/landing test
pnpm --filter @chatteo/admin test
```

## Dependency audit

See [node-dependency-audit.md](./node-dependency-audit.md) for the inventory of
every direct npm package across the workspaces (purpose, usage evidence,
necessity verdict, replacement plan) and the transitive footprint summary. Keep
that table updated when adding or removing dependencies.

## Environment files

- `apps/web/.env.local` — read by Next dev/build for the CRM app. Copy from
  root `.env.example` (`cp .env.example apps/web/.env.local`). The root
  `.env.example` remains the canonical variable template for the app + cron/infra.
- `apps/landing/.env.local` — read by the landing app (`apps/landing/.env.example`).
- `apps/admin/.env.local` — read by the admin app
  (`apps/admin/.env.example`): same Supabase URL/anon key, plus the
  server-only service-role key and optional `NEXT_PUBLIC_ADMIN_URL`.
  See [admin-app.md](./admin-app.md).
- Root `.env.local` — used by Docker Compose (`docker-compose.yml`) and `supabase` local config.
- `.env.local` files are gitignored; never commit secrets.

## Deploy (Render) commands

Both services have `rootDir` at the repo root and build from `main` via the
Render deploy hooks in `.github/workflows/deploy.yml`.

- **app** (`chatteo`, `srv-dce1hkd6e07s73an36ug`):
  - build: `corepack pnpm install --frozen-lockfile && corepack pnpm --filter @chatteo/web build && cp -r apps/web/public apps/web/.next/standalone/apps/web/public && cp -r apps/web/.next/static apps/web/.next/standalone/apps/web/.next/static`
  - start: `node apps/web/.next/standalone/apps/web/server.js` (run from repo root)
- **landing** (`chatteo-landing`, `srv-dceo07nf3r2c73daqfog`):
  - build: `corepack pnpm install --frozen-lockfile --filter @chatteo/landing... && corepack pnpm --filter @chatteo/landing build`
  - start: `corepack pnpm --filter @chatteo/landing start`

**Admin (future, not deployed in Slice 1):** separate Render service for
`admin.chatteo.co`, rootDir repo root, with the same Supabase env vars
plus server-only `SUPABASE_SERVICE_ROLE_KEY` and
`NEXT_PUBLIC_ADMIN_URL=https://admin.chatteo.co`:

- build: `corepack pnpm install --frozen-lockfile --filter @chatteo/admin... && corepack pnpm --filter @chatteo/admin build && cp -r apps/admin/.next/static apps/admin/.next/standalone/apps/admin/.next/static`
- start: `node apps/admin/.next/standalone/apps/admin/server.js` (run from repo root)

Cloudflare Access in front of `admin.chatteo.co` is recommended as
defense-in-depth; see [admin-app.md](./admin-app.md).

Docker (`Dockerfile`) builds `@chatteo/web` only and runs the standalone
bundle (`apps/web/server.js`).

## Tests reading root files

Vitest runs per app with cwd `apps/web`, `apps/landing` or `apps/admin`.
Tests that read `supabase/*`/`docs/*` from disk use `repoRoot()`
(`apps/web/src/test/repo-root.ts`, `apps/admin/src/test/repo-root.ts`)
instead of bare `process.cwd()`.
