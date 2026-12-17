# Tasks: landing-deploy

> **Spec-corrections applied**: C1 (Namecheap → CF migration is a task), C2 (`chatteo-marketing`, not `chatteo-landing`), C3 (rollback = revert merge, never delete service), C4 (freshness via CF-Cache-Status MISS), C5 (phase name), C6 (NFR-1 measurable as p95 ≤ 200 ms, N=20).

## Task 1: Convert landing from static export to ISR web service

- **id**: L-1
- **title**: Convert `apps/landing/` from `output: "export"` to ISR web service
- **depends_on**: none
- **files to touch**:
  - `apps/landing/next.config.ts` — remove `output: "export"`; keep `images.unoptimized`; add `poweredByHeader: false`; add security headers from root (HSTS, nosniff, X-Frame-DENY, Referrer-Policy, Permissions-Policy); DO NOT port the `Cache-Control: private, no-store` rule (kills ISR `s-maxage`); add `headers()` for `/_next/static/*` to emit `Cache-Control: public, immutable, max-age=31536000`
  - `apps/landing/package.json` — add `"start": "next start"` to scripts
  - `apps/landing/app/layout.tsx` — add `export const revalidate = 300;` (so `/` and `/gracias` emit `s-maxage=300` instead of `s-maxage=31536000`)
  - `apps/landing/app/pricing/page.tsx` — add `export const revalidate = 300;`; replace BUILD TIME comment with ISR explanation
  - `apps/landing/lib/supabase/anon.ts` — wrap `fetch` with `signal: AbortSignal.timeout(8000)` in `createAnonClient()` options to prevent a paused Supabase from stalling regeneration
  - `apps/landing/README.md` — rewrite §Pricing to describe ISR 300s instead of build-time bake; update dev/build descriptions
  - `apps/landing/.env.example` — add `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_SITE_URL`; note ISR behavior
- **verify**: `pnpm --filter @chatteo/landing build` succeeds; `apps/landing/.next/` contains server files (not just `out/`); `pnpm --filter @chatteo/landing start` starts a Next.js server on port 3000 (or `$PORT`); `curl http://localhost:3000/pricing` returns HTML with `cache-control: s-maxage=300`; `curl http://localhost:3000/` returns HTML with `cache-control: s-maxage=300`
- **rollback**: revert all file changes (single git revert or restore from branch)
- **est. changed lines**: ~60

## Task 2: Add 5-minute keep-warm cron

- **id**: L-2
- **title**: Create 5-minute keep-warm cron for the free-tier landing service
- **depends_on**: none (parallel with L-1)
- **files to touch**:
  - `.render-cron-warm.yaml` (new, local artifact for reference) — or documented cron config for manual Render dashboard entry
- **verify**: Render cron is created with URL pointing to `<chatteo-marketing>.onrender.com/` (NOT chatteo.co — CF edge hit would not wake the origin); logs show incoming GET at ~5-min intervals; Render free-tier does not spin down after 15 minutes
- **rollback**: delete the Render cron job
- **est. changed lines**: ~0 (config only)

## Task 3: Deploy landing service on Render (split branch)

- **id**: L-3
- **title**: Create `chatteo-marketing` web service on Render from split branch
- **depends_on**: L-1, L-2
- **files to touch**:
  - Render dashboard: Web Service `chatteo-marketing`
  - Render env vars: `NODE_VERSION=22.12.0`, `NEXT_TELEMETRY_DISABLED=1`, `NEXT_PUBLIC_SUPABASE_URL` (optional — fallback catalogue works), `NEXT_PUBLIC_SUPABASE_ANON_KEY` (optional), `NEXT_PUBLIC_APP_URL=https://app.chatteo.co`, `NEXT_PUBLIC_SITE_URL=https://chatteo.co`
  - Render build command: `pnpm install --frozen-lockfile --filter @chatteo/landing... && pnpm --filter @chatteo/landing build`
  - Render start command: `pnpm --filter @chatteo/landing start`
  - Render root directory: leave empty (repo root)
  - Render branch: `chore/deps-cve-lockfile`
  - Render auto-deploy: on
  - Render health check: `/`
  - Render region: same as existing `Chatteo` service (verify)
- **verify**:
  1. `<chatteo-marketing>.onrender.com` responds with 200 on `/` and `/pricing`
  2. `curl -sI https://<chatteo-marketing>.onrender.com/pricing | grep cache-control` returns `s-maxage=300`
  3. `/pricing` shows actual prices (DB present) OR catalog fallback (DB absent) — both acceptable
  4. Cron from L-2 is actively pinging the origin
- **rollback**: delete the `chatteo-marketing` service on Render; no public traffic is affected
- **est. changed lines**: ~0 (config only)

## Task 4: Add custom domains to services

- **id**: L-4
- **title**: Add custom domains to landing and existing app services
- **depends_on**: L-3
- **files to touch**:
  - Render dashboard — `chatteo-marketing` service: add `chatteo.co` and `www.chatteo.co` as custom domains
  - Render dashboard — existing `Chatteo` service (srv-dce1hkd6e07s73an36ug): add `app.chatteo.co` as custom domain
  - Remove `chatteo.co` and `www` from existing `Chatteo` service (if present)
- **verify**:
  1. `app.chatteo.co` resolves to `chatteo-z52e.onrender.com` or Render IP (direct, no Cloudflare yet)
  2. Landing service accepts `chatteo.co` and `www.chatteo.co`
  3. `curl -sI https://app.chatteo.co` returns 200 with CRM app content
  4. Landing still accessible via `.onrender.com` hostname
- **rollback**: remove custom domains from each service; services revert to `.onrender.com` hostname
- **est. changed lines**: ~0 (config only)

## Task 5: Migrate DNS from Namecheap to Cloudflare

- **id**: L-5
- **title**: Migrate nameservers from Namecheap BasicDNS to Cloudflare
- **depends_on**: L-4
- **files to touch**:
  - Namecheap registrar: replace nameservers with Cloudflare's nameservers
  - Cloudflare: zone `chatteo.co` should auto-populate from existing Cloudflare DNS records (or manually import)
- **verify**:
  1. `dig NS chatteo.co @1.1.1.1` returns Cloudflare nameservers
  2. Cloudflare dashboard shows zone as "Active"
  3. Existing DNS records (A @, CNAME www, CNAME app) are present in Cloudflare
- **rollback**: revert nameservers at Namecheap to `dns1/dns2.registrar-servers.com` (propagation ≤ TTL, typically 24h; CF keeps the zone config)
- **est. changed lines**: ~0 (external config only)

## Task 6: Configure Cloudflare (DNS, SSL, cache rules, redirect)

- **id**: L-6
- **title**: Configure Cloudflare DNS records, SSL/TLS, cache rules, and redirect
- **depends_on**: L-5
- **files to touch**:
  - Cloudflare DNS records:
    - `@` (apex): CNAME → `<chatteo-marketing>.onrender.com`, **proxied** (orange cloud)
    - `www`: CNAME → `chatteo.co`, **proxied**
    - `app`: CNAME → `chatteo-z52e.onrender.com`, **DNS only** (grey cloud)
  - Cloudflare SSL/TLS: Full (strict) + Always Use HTTPS
  - Cloudflare Cache Rule A: `(http.host eq "chatteo.co" or http.host eq "www.chatteo.co") and starts_with(http.request.uri.path, "/_next/static/")` → Edge TTL: respect origin (immutable 1y), Browser TTL: respect origin
  - Cloudflare Cache Rule B: `(http.host eq "chatteo.co" or http.host eq "www.chatteo.co") and not starts_with(http.request.uri.path, "/_next/static/")` → Edge TTL: **override 300s**, Browser TTL: **bypass/0** (load-bearing for ISR)
  - Cloudflare Redirect Rule: `http.host eq "www.chatteo.co"` → 301 `concat("https://chatteo.co", http.request.uri.path)`
- **verify**:
  1. `curl -sI https://chatteo.co` returns CF headers (`cf-cache-status`, `Server: cloudflare`)
  2. `curl -sI https://app.chatteo.co` returns NO Cloudflare headers (proves DNS-only)
  3. `curl -sI https://chatteo.co/_next/static/css/...` returns long-lived `max-age=31536000`
  4. `curl -sI https://chatteo.co/` shows Edge TTL override (CF-Cache-Status: HIT/MISS with stale-while-revalidate)
  5. `curl -I https://www.chatteo.co` returns 301 → `https://chatteo.co`
  6. `dig @1.1.1.1 A app.chatteo.co` does NOT return a Cloudflare IP (proves DNS-only)
- **rollback**: revert DNS records to original (A @ 216.24.57.1, CNAME www → `chatteo-z52e.onrender.com`); delete CF cache/redirect rules
- **est. changed lines**: ~0 (external config only)

## Task 7: Verify full cutover (all routes, all domains)

- **id**: L-7
- **title**: End-to-end verification of landing site from all public domains
- **depends_on**: L-6
- **files to touch**: none (verification only)
- **verify**:
  1. `https://chatteo.co/` → marketing hero (not CRM /login)
  2. `https://chatteo.co/pricing` → pricing page with `s-maxage=300`
  3. `https://chatteo.co/gracias` → post-payment page (indexable)
  4. `https://www.chatteo.co/` → 301 → `https://chatteo.co/`
  5. `https://app.chatteo.co/` → CRM app (login redirect)
  6. `https://app.chatteo.co` returns NO Cloudflare headers
  7. SEO: no `Set-Cookie` header on landing responses
  8. NFR-1 measurable: p95 response time ≤ 200 ms over N=20 requests (edge HIT)
  9. Freshness test: update a price in Supabase → visible on `/pricing` within 600s (C4: verify via CF-Cache-Status transition from HIT to MISS to HIT with new content)
  10. Cron keep-warm active at ~5-min intervals
  11. Landing service not affected by CRM app deployments
- **rollback**: revert DNS records to point to `chatteo-z52e.onrender.com` (C3: rollback before merge = revert DNS, NEVER delete the landing service)
- **est. changed lines**: ~0 (verification only)

## Task 8: Merge split to main and switch service branch

- **id**: L-8
- **title**: Merge `chore/deps-cve-lockfile` to `main` and switch landing service branch
- **depends_on**: L-7
- **files to touch**:
  - Git: merge `chore/deps-cve-lockfile` → `main`
  - Render dashboard — `chatteo-marketing` service: switch branch from `chore/deps-cve-lockfile` to `main`
  - Render dashboard — existing `Chatteo` service: disable auto-deploy (pin to `dc2e1c1` — pre-split state)
- **verify**:
  1. `main` has the split monorepo (apps/landing/ directory with ISR config)
  2. CI on `main` passes (typecheck + test both landing and app)
  3. `pnpm --filter @chatteo/landing build` on `main` succeeds (isolated build, no CRM impact)
  4. `pnpm build` (root, CRM) on `main` succeeds (no landing workspace dependency)
  5. `chatteo-marketing` service deploys from `main`
  6. `Chatteo` service auto-deploy disabled (prevents unwanted rebuilds)
  7. Landing site still live at `chatteo.co` after merge
  8. CRM app `/` on `app.chatteo.co` still works (redirect to /login)
- **rollback**: revert merge on `main` (git revert); switch `chatteo-marketing` back to `chore/deps-cve-lockfile` branch; re-enable auto-deploy on `Chatteo` (C3: never delete the landing service before validating)
- **est. changed lines**: ~0 (merge + config only)

## Task 9: Update documentation

- **id**: L-9
- **title**: Update READMEs and deployment docs to reflect ISR architecture
- **depends_on**: L-8
- **files to touch**:
  - `apps/landing/README.md` — fully rewrite to describe ISR web service, Render config, Cloudflare setup, deployment process
  - `README.md` (root) — update to document monorepo structure with landing workspace
  - `apps/landing/.env.example` — finalize with all required env vars and descriptions
- **verify**:
  1. `apps/landing/README.md` describes ISR 300s, `pnpm --filter @chatteo/landing build` and `start`
  2. Root `README.md` documents the split monorepo structure
  3. No references to `output: "export"` remain in documentation
- **rollback**: revert README changes (single revert or restore from branch)
- **est. changed lines**: ~40