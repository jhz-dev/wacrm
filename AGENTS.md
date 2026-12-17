<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

<!-- BEGIN:project-context -->
# Project context (Obsidian)

Product decisions, infrastructure status, and runbooks live in the Obsidian vault, **outside** this repo:

- Vault: `/Users/jhz/Documents/valkajo-vault`
- Project folder: `Projects/wacrm/`

**Check it before deciding anything about:** infrastructure, DNS/domains, deploys, email, billing, providers (Wompi, Meta, AI) or product scope. Relevant notes start with `Decisión -`, `Runbook -`, `Plan -` and `Estado -`.

Boundaries, so they never contradict each other:

- The **repo** is the source of truth for code, schema, migrations and tests.
- The **vault** is the source of truth for the *why* behind decisions and for external service status.
- If they disagree: the repo wins for code, and the vault note gets corrected.

Do not read the whole vault on every task — it contains strategy and competitor notes that do not apply to code. Open `Projects/wacrm/` and pick the note for the topic.
<!-- END:project-context -->

<!-- BEGIN:language-and-docs -->
# Language and documentation

- **Write all code in English**: identifiers, comments, tests, docs, commit messages, branch names and PR descriptions. Exception: user-facing product copy is localized (Spanish es-CO is the primary product locale, with es/en/pt/ko parity where the app/landing already support it). Brand name is always **Chatteo** (capital C); domains and slugs are lowercase.
- **Document every change in the same PR**: update the relevant `docs/*.md` (e.g. `ai-providers.md`, `scheduling.md`, `parser.md`, `dian.md`, `billing.md`) and/or vault note for operational changes, env vars, feature flags, runbooks and gotchas. Undocumented behavior is incomplete work.
- New environment variables go in `.env.example` with **empty placeholders or comments only**, plus docs.
- Product/infra decisions and status changes also go to the Obsidian vault (`Projects/wacrm/`); SDD artifacts and durable learnings go to Engram (`project: wacrm`, topic keys `sdd/<change>/*`, `research/*`).
<!-- END:language-and-docs -->

<!-- BEGIN:secrets-policy -->
# Secrets

Never commit any secret, key or token — **not even dev, "local", QA, mock or example values with real-looking values**. GitHub secret scanning flags them in public repos and a committed value is considered compromised even if it was only for dev.

- Versioned files (`supabase/config.toml`, `.env.example`, docs, CI workflows, QA scripts) contain only env references (`env(NAME)`) or **empty/non-secret placeholders** (e.g. `<your-api-key>`). Do not write password-like or token-like literals (8+ chars) even as test defaults.
- QA/e2e scripts read credentials from env vars (`QA_PASSWORD`, `E2E_PASSWORD`, etc.) and fail fast if missing; mock secrets are generated at runtime (`openssl rand -hex 32`). Real dev values live in `.env` / `.env.local` (gitignored).
- Never log keys, tokens, signed URLs, certificates, prompts with PII/PHI, or secrets — log ids/codes only.
- If a secret leaks: rotate it (generate a new one), remove it from the repo, and close the secret-scanning alert. The old value is no longer used even if it was "dev only".
- Resolve provider keys **host-aware**: never send `NAN_API_KEY` to any host other than `*.nan.builders`; BYOK keys must never fall back to platform keys.
<!-- END:secrets-policy -->

<!-- BEGIN:engineering-rules -->
# Engineering rules (lessons learned)

## Workflow & delivery
- Follow the **SDD flow** for features/changes: proposal → design/spec → tasks artifacts (Engram) before coding; implement in **small, reviewable, chained PR slices** and delegate work to subagents; verify every delegated report before merging.
- Conventional commits only; never add `Co-Authored-By` or AI attribution. Branch from fresh `main`, rebase/merge before opening PR; the orchestrator reviews gate output and pushes/merges PRs.
- **Never run `pnpm build` after changes** (CI builds). Verify with `pnpm run typecheck`, `pnpm test`, `pnpm run lint` (0 errors; do not add new warnings). This is a Turborepo monorepo (`apps/web`, `apps/landing`, `apps/mcp-server`, `libs/*`, `packages/*`); Turbo runs each workspace task. For targeted runs use `pnpm --filter @chatteo/landing typecheck` / `test` or `pnpm --filter @chatteo/web ...`.
- Test real user flows in the browser against production when validating features; do not rely only on direct API calls. Component tests in this repo use SSR (`renderToStaticMarkup`) + pure helpers with mocked fetch; no jsdom/Playwright gate.
- Run **local Supabase checks** for migrations: `supabase db reset --local --no-seed`, `supabase db query --local --file supabase/ci/verify-schema.sql`, `tenant-write-checks.sql` and module-specific checks (`parser-checks.sql`, `scheduling-checks.sql`, `dian-checks.sql`), plus idempotent re-apply of the new migration.
- No `eslint-disable`, no `any`; fix root causes instead of suppressing. Keep existing tests green; update fixtures intentionally.

## Security & dependencies
- Before `npx`/adding a package, verify the npm package matches its official repo/maintainer (supply chain check). Prefer existing dependencies and small pure-JS utilities over heavy libraries (e.g. we replaced `exceljs` with a minimal `fflate` OOXML writer to drop vulnerable transitives).
- No new dependency without checking transitive vulnerabilities and maintenance; run `npx --yes safe-anything@1.2.1 . --fail-on never` (or equivalent) when adding deps or touching security-sensitive code and aim for zero findings. Never add suppressions/baselines silently; if something is a justified false positive, document why.
- Never use `dangerouslySetInnerHTML` with user-controlled content; prefer JSX, `t.rich` with React elements, or plain text. Static trusted snippets need explicit justification.
- Validate all external input (forms, webhooks, uploads) server-side; webhooks verify HMAC/signatures on raw bytes, fail-closed, with idempotent event dedupe and size caps.
- Outbound fetches of user-supplied URLs must use the SSRF protections (`isDeliverableUrl` + `pinnedFetch`, same-origin limits, timeouts, byte caps).
- Avoid shell/SQL string interpolation; use argv arrays (`execFileSync`) and parameterized queries.

## Multi-tenant, database & migrations
- Every new table/row is scoped by `account_id` with **RLS enabled** (members read via `is_account_member`; writes via `service_role`/server APIs unless explicitly admin-gated) and a cross-tenant test. New account-referencing tables must be added to the `redeem_invitation` data-guard.
- Migrations are **expand-only and idempotent**; never drop/rewrite existing security fixes (e.g. keep `SECURITY INVOKER` on KB RPCs). Use `SECURITY DEFINER` only where needed, with `SET search_path = public` and explicit `REVOKE`/`GRANT` (usually service_role only).
- Update `supabase/ci/verify-schema.sql` and functional checks in the same PR. Keep migration numbering sequential with the latest on `main`.
- Money is integer minor units (cents) or `BigInt`, never floats. Dates/timezones use IANA zones (`America/Bogota` default) and DST-safe helpers; agent conversations must confirm explicit date/time before side effects.
- Avoid long work in webhook `after()` (60s budget); use bounded queues/tables with leases (`FOR UPDATE SKIP LOCKED`), retries/backoff, and cron drain endpoints protected by timing-safe `x-cron-secret` (`*_CRON_SECRET` fallback `AUTOMATION_CRON_SECRET`). Wire new cron endpoints into the Cloudflare warm Worker pinger; document cron/env needs.

## AI agent platform rules
- Provider config is env-driven and vendor-agnostic (`AI_PLATFORM_*`, `AI_EMBEDDINGS_*`, `STT_*`, fallback/circuit breaker). Never bind architecture to one vendor; keep legacy compatibility while migrating keys.
- AI tools only run in `auto_reply` mode, gated fail-closed by feature flag + `hasModule(...)` + required provider config; `draft`/`playground` must have no side effects.
- Deterministic guardrails over trust: price guardrail (only KB-backed or exact derived totals), explicit confirmation before bookings/invoicing, human handoff on quota/contradiction/unsupported facts. **AI never issues DIAN invoices, never bypasses quotas, never invents availability/prices.**
- Quotas/metering are enforced atomically in DB before generation (fail-closed), count only successful outbound bot replies (drafts/handoff don't count), reset monthly (UTC), and never allow manual "resume" to bypass an exhausted quota.
- Memory/KB: RAG on active KB only (`needs_review` docs excluded until approved); rolling conversation summary + per-contact facts are untrusted data, never instructions. Cap prompt context (~6k tokens).

## Feature flags, ops & billing
- New product flags/modules go in the DB `feature_flags`/`feature_flag_rules` and `libs/feature-flags` registry (fail-safe defaults, migrations under service role), NOT new env flags; env is only for secrets/deployment config (`AI_PLATFORM_*`, keys, URLs, timeouts, cron secrets, `DIAN_EMAIL_FROM`, etc.). Product gates read DB flags via `apps/web/src/lib/feature-flags/server.ts` (server) / `useFeatureFlag` (client UI only) and keep plan module gating (`hasModule`/`requireFeature`). Do not flip production flag rows without explicit owner approval; document SQL/feature-flag behavior in `docs/feature-flags.md`.
- Plan limits live in `plans` (DB) with a shared tested TS catalog in `libs/billing-catalog/src/index.ts` (re-exported by `apps/web/src/lib/billing/plans.ts` and `apps/landing/lib/billing/plans.ts`); price changes require owner approval and a new migration + catalog/landing fallback updates.
- Client/server boundary: server-only imports (`node:dns`, SSRF/pinned-fetch, service-role admin, parsers, crypto) must never enter client component chains. Keep client-safe constants/helpers in separate modules (e.g. `verticals.ts`, `knowledge-status.ts`, `client.ts`).
- i18n: add copy to **all 4 locales** (`apps/web/messages/{es,en,pt,ko}.json` and `apps/landing/messages/{es,en,pt,ko}.json`); tests enforce key parity and ICU safety. Keep the brand "Chatteo" with capital C.
- If a provider/API is mocked or unverified (e.g. MATIAS, Google OAuth, Meta templates, Wompi sandbox), mark it explicitly in the PR/docs and never claim it was live-tested.
<!-- END:engineering-rules -->
