# Node dependency audit

Audit of every direct npm package declared in the Chatteo monorepo: what it does,
where it is actually used, whether it is needed, and what replacing it would take.
Audited at `main` `348bee5` (2026-12-18). Docs-only audit; no dependencies were
changed in this slice.

## Executive summary

- **51 unique direct package names** across 8 workspace manifests (root + 7
  workspaces), 90 workspace declarations:
  - **33 runtime-scope** third-party packages (`dependencies`; three of them also
    appear in `devDependencies` or `peerDependencies`: `react`, `react-dom`,
    `tw-animate-css`).
  - **18 dev-scope** packages (`devDependencies`).
  - **3 internal workspace packages** (`@chatteo/billing-catalog`,
    `@chatteo/emails`, `@chatteo/feature-flags`).
  - 48 third-party names unique after removing scope overlap.
- **No unused or dead direct dependencies were found.** `linkifyjs` has no direct
  imports but is a required peer of `linkify-react` (see notes).
- Verdicts: **39 Keep**, **10 Keep with conditions**, **2 Replace candidates**,
  **0 Remove candidates**.
- Two concrete cleanup candidates, both safe to slice independently:
  1. **`resend`** — used in one route; the DIAN delivery path already calls
     Resend's HTTP API with `fetch`. Removing it removes 5 transitive packages
     plus duplicate versions of `standardwebhooks` and `@react-email/render`.
  2. **`shadcn`** — only `shadcn/tailwind.css` is consumed at build time (in
     `apps/web` and `apps/landing`), plus the CLI config in `apps/web`. Its
     subtree is ~148 packages. The CSS can be inlined locally and the CLI
     invoked on demand with `pnpm dlx`.
- Version hygiene worth a small follow-up: `@types/node` is `^26` in
  web/admin/landing but `^22` in `mcp-server` (CI and production run Node 22),
  and `typescript` is `^6` everywhere except `mcp-server` (`^5.7`, resolving to
  5.9.3), producing duplicate copies in the store.
- Transitive footprint: ~833 store directories, ~938 MB on disk (including
  optional platform binaries), 902 packages / 1,591 files scanned with
  `safe-anything@1.2.1` (0 findings). The largest subtrees come from dev
  tooling (`eslint-config-next`, `shadcn`, `eslint`, `vitest`) and framework /
  SDK layers (`@modelcontextprotocol/sdk`, `next-intl`, `next`,
  `@react-email/components`, `recharts`).

## Method and scope

### Inventory

```bash
# Direct declarations per manifest
for f in package.json apps/*/package.json libs/*/package.json packages/*/package.json; do
  echo "=== $f"; cat "$f"
done

# Resolved tree (used for subtree sizes)
pnpm list -r --depth Infinity --json > /tmp/pnpm-tree.json

# Store footprint
ls node_modules/.pnpm | wc -l
du -sh node_modules
```

### Execution

Four parallel read-only subagent passes audited the direct packages by area
(web UI runtime, web data runtime, other workspaces, devDependencies +
transitive tree), using free NaN models (`nan/qwen3.6`, `nan/gemma4`). The
orchestrator then verified material usage claims against the repo and corrected
several subagent findings:

- `linkifyjs` is not "bundled" by `linkify-react`; it is a declared peer
  dependency (`peerDependencies: { linkifyjs: "4.4.0" }`) and stays a direct
  dependency even though it has no direct imports.
- `tsx` cannot be replaced by Node's native TypeScript stripping for
  `packages/emails/scripts/preview.tsx`: the preview imports `.tsx` templates
  (JSX), which Node's type stripping does not transform.
- `shadcn` is a build-time CSS dependency (`@import "shadcn/tailwind.css"`),
  not only an unused CLI.
- `playwright` is declared in `apps/web` but the QA scripts live in root
  `scripts/qa/`; from the root they only resolve here because an ambient
  `/Users/.../projects/node_modules/playwright` exists outside the repo.

### Verdict rubric

| Verdict                  | Meaning                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| **Keep**                 | Load-bearing integration or costly/high-risk to replace; no realistic smaller path.        |
| **Keep with conditions** | Keep now; revisit only on a named trigger or apply a small hygiene fix.                    |
| **Replace candidate**    | A smaller/built-in/on-demand alternative is realistic; migration path and effort included. |
| **Remove candidate**     | No runtime/build/test usage found, or duplicated by an existing package/platform feature.  |

Effort is **S** (under a day), **M** (a few days), **L** (a week or more).

## Full direct dependency table

### Runtime dependencies (33)

| Package                     | Declared                       | Workspaces                   | What it does                                                                                                             | Usage evidence                                                                                                                                                                  | Verdict                  | Replacement / notes                                                                                                                                                                                                                            |
| --------------------------- | ------------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@base-ui/react`            | `^1.9.0`                       | web                          | Headless, accessible UI primitives (dialog, popover, select, tabs, menu, switch, tooltip, accordion, scroll area, etc.). | 18 UI component files under `apps/web/src/components/ui/` import primitives (`@base-ui/react/…`).                                                                               | **Keep**                 | Foundation of the entire UI kit; replacing means rebuilding 15+ accessible primitives.                                                                                                                                                         |
| `@dagrejs/dagre`            | `^3.1.3`                       | web                          | Directed-graph layout engine (rank/order pass).                                                                          | 1 file: `apps/web/src/lib/flows/layout.ts` (`autoLayout` for flows with all-zero positions).                                                                                    | **Keep**                 | 1 transitive package, ~30 KB gz; hand-rolled BFS layout would degrade branch readability. Only runs once for unpositioned flows.                                                                                                               |
| `@dnd-kit/core`             | `^6.3.1`                       | web                          | Accessible drag-and-drop primitives (sensors, collision detection, overlay).                                             | 2 files: `components/pipelines/pipeline-board.tsx` (Kanban drag), `components/pipelines/pipeline-settings.tsx` (stage reorder).                                                 | **Keep**                 | Native HTML5 DnD loses pointer/touch/keyboard accessibility parity and drag overlay.                                                                                                                                                           |
| `@dnd-kit/sortable`         | `^10.0.0`                      | web                          | Sortable list strategy on top of `@dnd-kit/core`.                                                                        | `components/pipelines/pipeline-settings.tsx`.                                                                                                                                   | **Keep**                 | Coupled to the core package; replaces nothing by itself.                                                                                                                                                                                       |
| `@dnd-kit/utilities`        | `^3.2.2`                       | web                          | Transform/CSS helpers for dnd-kit.                                                                                       | `components/pipelines/pipeline-settings.tsx` (`CSS` helper).                                                                                                                    | **Keep**                 | Tiny helper package; removing it does not reduce meaningful footprint.                                                                                                                                                                         |
| `@modelcontextprotocol/sdk` | `^1.31.0`                      | mcp-server                   | Official MCP protocol SDK (`McpServer`, stdio transport, tool result types).                                             | 6 files under `apps/mcp-server/src/` (server bootstrap + tool registrations).                                                                                                   | **Keep**                 | The MCP server is built on it; 70-package subtree but no realistic replacement.                                                                                                                                                                |
| `@react-email/components`   | `1.0.12`                       | emails                       | Email-safe React primitives (`Html`, `Body`, `Container`, `Button`, …).                                                  | `packages/emails/src/templates.tsx` (one `AuthEmail` template covering 7 auth email types, 4 locales).                                                                          | **Keep with conditions** | Only realistic replacement is hand-written HTML strings; revisit only if email templates move out of React or install size becomes a priority. 39-package subtree.                                                                             |
| `@react-email/render`       | `2.3.2`                        | emails                       | Renders the React email element tree to an HTML string.                                                                  | `packages/emails/src/render.tsx` (~59 lines) and `scripts/preview.tsx`.                                                                                                         | **Keep with conditions** | Same trigger as `@react-email/components`; a `react-dom/server` serializer would be ~30 lines but adds maintenance for little gain.                                                                                                            |
| `@supabase/ssr`             | `^0.12.7`                      | web, admin                   | Supabase cookie helpers for Next.js middleware, Server Components, and browser clients.                                  | 8 files across `apps/web/src` (`middleware.ts`, auth callback, Supabase clients) and `apps/admin/src` (proxy, server/browser clients).                                          | **Keep**                 | Re-implementing cookie chunking and session refresh would be fragile; core auth bridge.                                                                                                                                                        |
| `@supabase/supabase-js`     | `^2.120.0`                     | web, admin, landing          | Supabase JS client for Postgres, Auth, Storage, and Realtime.                                                            | ~168 files in `apps/web/src`; admin service-role client; landing anon client for `/pricing` ISR (`lib/supabase/anon.ts`).                                                       | **Keep**                 | The data/auth layer itself.                                                                                                                                                                                                                    |
| `@xyflow/react`             | `^12.12.0`                     | web                          | React Flow node-graph canvas (pan/zoom, node dragging, edge wiring, minimap, controls).                                  | `apps/web/src/components/flows/flow-canvas.tsx` (custom nodes, multi-handle connections, keyboard delete) + CSS import.                                                         | **Keep**                 | Core flow builder view; native SVG/HTML replacement would be 1000+ lines of interaction code.                                                                                                                                                  |
| `class-variance-authority`  | `^0.7.1`                       | web                          | Typed component variant helper (`cva`).                                                                                  | 4 UI files: `button.tsx`, `badge.tsx`, `alert.tsx`, `tabs.tsx`.                                                                                                                 | **Keep**                 | 1 transitive package; inlining variants would hurt consistency for no real gain.                                                                                                                                                               |
| `clsx`                      | `^2.1.1`                       | web                          | Conditional className builder.                                                                                           | `apps/web/src/lib/utils.ts` (`cn()` helper, imported across the app).                                                                                                           | **Keep**                 | 1 transitive package; `cn()` is the cross-cutting styling primitive.                                                                                                                                                                           |
| `date-fns`                  | `^4.4.0`                       | web                          | Date formatting/parsing, relative time, and locale helpers.                                                              | 22 files including inbox timestamps, DIAN invoice formatting, billing, scheduling agenda, parser, AI usage; locales `es`, `enUS`, `ptBR`, `ko`.                                 | **Keep**                 | 0 transitive packages; replacing `formatDistanceToNow`, `isToday`, DIAN `PP p` with locale packs is effort L and risks date/timezone regressions.                                                                                              |
| `fast-xml-parser`           | `^5.12.1`                      | web                          | XML parser with entity expansion disabled.                                                                               | `apps/web/src/lib/parser/xml.ts` (+ `export.test.ts`); DIAN/UBL invoice parsing.                                                                                                | **Keep**                 | 7 transitive packages; critical for DIAN parser.                                                                                                                                                                                               |
| `fflate`                    | `^0.8.4`                       | web                          | Pure-JS ZIP/OOXML compression.                                                                                           | 5 files: `lib/parser/zip.ts`, `export.ts`, `process.ts` and tests; uploads and OOXML export.                                                                                    | **Keep**                 | 0 transitive packages; replaces heavier `jszip`/`exceljs` already.                                                                                                                                                                             |
| `linkify-react`             | `^4.4.0`                       | web                          | React wrapper that renders URLs as safe links.                                                                           | `apps/web/src/lib/inbox/linkify-text.tsx` (`LinkifyText`), used by `components/inbox/message-bubble.tsx` in 7 render paths.                                                     | **Keep**                 | 2-package subtree; avoids hand-rolled URL regex + HTML injection risk.                                                                                                                                                                         |
| `linkifyjs`                 | `^4.4.0`                       | web                          | Link-detection engine behind `linkify-react`.                                                                            | 0 direct imports. Declared peer of `linkify-react` (`peerDependencies: { linkifyjs: "4.4.0" }`).                                                                                | **Keep with conditions** | Not dead code: pnpm strict resolution requires the peer to be available. Keep unless `linkify-react` stops being used.                                                                                                                         |
| `lucide-react`              | `^1.77.0`                      | web, landing                 | SVG icon components.                                                                                                     | ~153 files across web and landing (web UI + 6 landing marketing icons).                                                                                                         | **Keep**                 | 0 runtime transitive; ubiquitous across UI; replace only with a sprite system and no functional gain.                                                                                                                                          |
| `next`                      | `16.4.6`                       | web, admin, landing          | Next.js 16 App Router framework (SSR, route handlers, ISR, build).                                                       | All three Next apps; `next.config.ts` in each app.                                                                                                                              | **Keep**                 | Core framework.                                                                                                                                                                                                                                |
| `next-intl`                 | `^4.14.9`                      | web, landing                 | Next.js i18n routing, message catalogs, ICU formatter.                                                                   | ~245 files in `apps/web/src` (4 locales, parity + ICU safety tests) and 40 files in landing.                                                                                    | **Keep**                 | 54-package subtree; replacing means rewriting every `t()` call, routing, and message validation layer.                                                                                                                                         |
| `opus-recorder`             | `^8.0.5`                       | web                          | Browser-side Ogg/Opus recorder/encoder.                                                                                  | `apps/web/src/components/inbox/message-composer.tsx` dynamic import + vendored `public/opus/encoderWorker.min.js`; ambient type shim `src/types/opus-recorder.d.ts`.            | **Keep**                 | Meta accepts Ogg/Opus voice notes; in-browser encoding avoids server ffmpeg/transcode. Revisit only if browser `MediaRecorder` provides Ogg/Opus across all supported browsers.                                                                |
| `react`                     | `19.2.4` (peer/dev `^19`)      | web, admin, landing, emails  | React 19 UI runtime.                                                                                                     | All apps and email templates; peer/dev dep of `@chatteo/emails`.                                                                                                                | **Keep**                 | Core framework.                                                                                                                                                                                                                                |
| `react-dom`                 | `19.2.4` (peer/dev `^19`)      | web, admin, landing, emails  | React DOM renderer.                                                                                                      | All apps; SSR/test rendering and email peer.                                                                                                                                    | **Keep**                 | Core framework.                                                                                                                                                                                                                                |
| `recharts`                  | `^3.11.0`                      | web                          | React charting library.                                                                                                  | 2 files: `components/ui/sparkline.tsx` and `components/ui/bar-chart.tsx` (Tremor-vendored chart using Recharts internals/types).                                                | **Keep with conditions** | 38-package subtree for 2 charts. Revisit if bundle budget becomes a priority; custom SVG is effort M and risks tooltip/legend/accessibility regressions.                                                                                       |
| `resend`                    | `6.44.0`                       | web                          | Transactional email SDK.                                                                                                 | 1 production file: `apps/web/src/app/api/auth/send-email/route.ts` (`new Resend(...)`, `resend.emails.send`); test mocks `'resend'`.                                            | **Replace candidate**    | Effort **S**, risk low. `lib/dian/delivery.ts` already sends to `https://api.resend.com/emails` with `fetch`. Removes 5 transitive packages plus duplicate `standardwebhooks@1.1.1` and optional peer `@react-email/render@2.0.6`. Plan below. |
| `sonner`                    | `^2.0.8`                       | web                          | Toast notifications.                                                                                                     | ~97 files across inbox, settings, billing, DIAN, flows, onboarding; `Toaster` in `themed-toaster.tsx`.                                                                          | **Keep**                 | 3-package subtree; app-wide notification primitive.                                                                                                                                                                                            |
| `standardwebhooks`          | `1.4.2`                        | web                          | Standard Webhooks HMAC verification.                                                                                     | `apps/web/src/app/api/auth/send-email/route.ts` verifies Supabase Send Email Hook signatures (fail-closed); helper in `lib/auth/send-email-hook.ts`.                            | **Keep**                 | 0 transitive; security-critical webhook verification.                                                                                                                                                                                          |
| `tailwind-merge`            | `^3.7.1`                       | web                          | Resolves conflicting Tailwind utility classes.                                                                           | `apps/web/src/lib/utils.ts` (`cn()`).                                                                                                                                           | **Keep**                 | 1 transitive package; part of the `cn()` primitive with `clsx`.                                                                                                                                                                                |
| `tw-animate-css`            | `^1.4.0`                       | web (runtime), landing (dev) | Tailwind v4 animation utilities (`animate-in`, `fade-in-*`, `zoom-in-*`, `slide-in-*`).                                  | `@import "tw-animate-css"` in `apps/web/src/app/globals.css` and `apps/landing/app/globals.css`; used in ~24 UI component files (dialog, popover, tooltip, alert-dialog, etc.). | **Keep with conditions** | Pure CSS, processed at build. Move from `dependencies` to `devDependencies` in `apps/web/package.json` to match landing and the fact it is not a runtime JS import.                                                                            |
| `undici`                    | `^7.29.1` (override `^7.30.1`) | web                          | Node HTTP client with custom dispatcher/Agent support.                                                                   | `apps/web/src/lib/webhooks/pinned-fetch.ts` (`Agent`, `buildConnector`, custom `lookup`, `fetch` with dispatcher) for SSRF-safe outbound fetches.                               | **Keep**                 | Node's global fetch does not expose the pinned-DNS connector/dispatcher surface needed for SSRF protection. Keep override aligned.                                                                                                             |
| `unpdf`                     | `^3.1.0`                       | web                          | Serverless PDF.js build for text extraction.                                                                             | 3 files: `lib/parser/process.ts` (DIAN PDF attachment) and `lib/ai/upload-parse.ts` (AI knowledge upload) plus route comment.                                                   | **Keep**                 | 0 transitive; no native deps; core to PDF ingestion.                                                                                                                                                                                           |
| `zod`                       | `^4.6.6`                       | mcp-server                   | Runtime schema validation and TypeScript inference.                                                                      | 3 files (`apps/mcp-server/src/tools/{read,write,broadcast}.ts`) defining MCP tool `inputSchema`s (~30 schemas).                                                                 | **Keep**                 | Only workspace using zod; MCP SDK consumes the schema objects. Override `zod: ^4.6.6` in `pnpm-workspace.yaml` is security hardening.                                                                                                          |

### Dev dependencies (18)

| Package                       | Declared                                                      | Workspaces                                 | What it does                                    | Usage evidence                                                                                                                                                                                                                                                                                                                                                                                                             | Verdict                  | Replacement / notes                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@tailwindcss/postcss`        | `^4`                                                          | web, admin, landing                        | Tailwind CSS 4 PostCSS integration.             | `@import "tailwindcss"` in all three `globals.css`; PostCSS config files.                                                                                                                                                                                                                                                                                                                                                  | **Keep**                 | Required build pipeline for Tailwind 4 (43-package subtree).                                                                                                                                                                                                                                                                                                                    |
| `@types/node`                 | `^26` (web/admin/landing), `^22.19.0` (mcp-server)            | web, admin, landing, mcp-server            | Node.js type definitions.                       | `tsconfig.json` type resolution for all Node-side code.                                                                                                                                                                                                                                                                                                                                                                    | **Keep with conditions** | Align to `^22` (matching `engines.node >=22.12.0` and CI Node 22) or bump engines/CI consistently. Current skew allows Node 26-only APIs to typecheck while breaking CI/production; also duplicates `undici-types`. Effort **S**.                                                                                                                                               |
| `@types/react`                | `^19`                                                         | web, admin, landing, emails                | React type definitions.                         | TS/React typechecking.                                                                                                                                                                                                                                                                                                                                                                                                     | **Keep**                 | Consistent across workspaces.                                                                                                                                                                                                                                                                                                                                                   |
| `@types/react-dom`            | `^19`                                                         | web, admin, landing, emails                | React DOM type definitions.                     | TS typechecking.                                                                                                                                                                                                                                                                                                                                                                                                           | **Keep**                 | Consistent across workspaces.                                                                                                                                                                                                                                                                                                                                                   |
| `eslint`                      | `^9`                                                          | web, admin                                 | JavaScript/TypeScript linter (flat config).     | Root `pnpm run lint` → per-app `eslint` scripts.                                                                                                                                                                                                                                                                                                                                                                           | **Keep**                 | Core CI gate (86-package subtree).                                                                                                                                                                                                                                                                                                                                              |
| `eslint-config-next`          | `16.3.8`                                                      | web, admin                                 | Next.js ESLint rules.                           | Per-app `eslint` lint config; 261-package subtree (mostly via Next/React plugin toolchain).                                                                                                                                                                                                                                                                                                                                | **Keep with conditions** | Minor version skew with `next@16.4.6`; align to the matching 16.4.x release on the next dependency bump.                                                                                                                                                                                                                                                                        |
| `playwright`                  | `1.59.1`                                                      | web                                        | Browser automation for QA scripts.              | 5 root scripts under `scripts/qa/` (`signup-and-cookies.mjs`, `capture-split.mjs`, `record-billing-flow.mjs`, `record-landing.mjs`, `record-onboarding-wizard.mjs`).                                                                                                                                                                                                                                                       | **Keep with conditions** | No `package.json` script; root-level scripts only resolve it via an ambient parent `node_modules` outside the repo. Move the dep to root `devDependencies` (or add `pnpm --filter @chatteo/web exec node …` wrappers) so QA runs are reproducible. Browser binaries live in the Playwright cache, not `node_modules`.                                                           |
| `prettier`                    | `^3.10.2`                                                     | root                                       | Code formatter.                                 | Root `format` / `format:check` scripts; `.prettierrc`.                                                                                                                                                                                                                                                                                                                                                                     | **Keep**                 | Standard tooling.                                                                                                                                                                                                                                                                                                                                                               |
| `prettier-plugin-tailwindcss` | `^0.8.1`                                                      | root                                       | Sorts Tailwind class strings during formatting. | `.prettierrc` plugin; formats JSX class lists.                                                                                                                                                                                                                                                                                                                                                                             | **Keep**                 | Pairs with Prettier.                                                                                                                                                                                                                                                                                                                                                            |
| `shadcn`                      | `^4.24.1`                                                     | web, landing                               | shadcn CLI + Tailwind CSS helper stylesheet.    | `apps/web/components.json`; `@import "shadcn/tailwind.css"` in both `apps/web/src/app/globals.css` and `apps/landing/app/globals.css`. Source uses only its `data-*` custom variants (`data-open:`, `data-closed:`, `data-disabled:`, `data-active:`, `data-horizontal:`, `data-vertical:`, `data-checked:`) and accordion keyframes; no `no-scrollbar`, `scroll-fade-*`, or `shimmer` utilities are referenced in source. | **Replace candidate**    | Effort **S/M**, risk low-medium. Inline the used CSS (the 637-line/16 KB `shadcn/dist/tailwind.css` or a trimmed subset) into app stylesheets; drop the devDependency from landing and web; run the CLI on demand with `pnpm dlx shadcn@latest` when adding components. Removes the ~148-package shadcn subtree (including Babel CLI/MCP server deps) from install. Plan below. |
| `tailwindcss`                 | `^4`                                                          | web, admin, landing                        | Tailwind CSS 4 framework.                       | `@import "tailwindcss"` in all three `globals.css`.                                                                                                                                                                                                                                                                                                                                                                        | **Keep**                 | Core styling pipeline.                                                                                                                                                                                                                                                                                                                                                          |
| `tsx`                         | `^4.23.16`                                                    | emails                                     | TypeScript/JSX execution loader.                | `packages/emails/package.json` `preview` script (`tsx scripts/preview.tsx`); 1 script.                                                                                                                                                                                                                                                                                                                                     | **Keep with conditions** | Dev-only preview server. Not replaceable by Node type stripping as-is because the preview imports `.tsx` templates (JSX). Remove only if the preview is rewritten to compiled JS or integrated into tests; not worth it now. Adds `esbuild` transitive build permission in `pnpm-workspace.yaml`.                                                                               |
| `turbo`                       | `^2.11.17`                                                    | root                                       | Turborepo task orchestrator/cache.              | Root `lint`, `typecheck`, `test`, `build`, `dev` scripts; `turbo.json`; CI runs these scripts.                                                                                                                                                                                                                                                                                                                             | **Keep**                 | Core monorepo automation.                                                                                                                                                                                                                                                                                                                                                       |
| `typescript`                  | `^6` (web/admin/landing/feature-flags), `^5.7.0` (mcp-server) | all TS workspaces                          | TypeScript compiler/checker.                    | Per-workspace `typecheck` scripts (`tsc --noEmit`) and `next build` type checking; mcp-server `tsc` build.                                                                                                                                                                                                                                                                                                                 | **Keep with conditions** | Resolves two versions (6.0.3 and 5.9.3). Align `mcp-server` to `^6` after running `pnpm --filter wacrm-mcp typecheck` and build/publish checks; removes a duplicate compiler copy. Effort **S**.                                                                                                                                                                                |
| `vitest`                      | `^5.1.2`                                                      | web, admin, landing, emails, feature-flags | Unit/component test runner.                     | Per-workspace `test` scripts; ~496 test files in web, plus admin/landing/emails/libs.                                                                                                                                                                                                                                                                                                                                      | **Keep**                 | Core test gate (79-package subtree).                                                                                                                                                                                                                                                                                                                                            |

### Internal workspace packages (3)

| Package                    | Declared      | Workspaces   | What it does                                                                             | Usage evidence                                                                                                     | Verdict  | Replacement / notes                           |
| -------------------------- | ------------- | ------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------- | --------------------------------------------- |
| `@chatteo/billing-catalog` | `workspace:*` | web, landing | Shared plan catalog (ids, prices, limits, modules). Pure TS, zero external dependencies. | `apps/web` billing code + `apps/landing/lib/billing/*`; `transpilePackages` in both Next configs.                  | **Keep** | Workspace-linked; keeps plan catalog in sync. |
| `@chatteo/emails`          | `workspace:*` | web          | React Email auth templates + renderer (7 email types, 4 locales).                        | `apps/web/src/app/api/auth/send-email/route.ts`, `lib/auth/send-email-hook.ts`; `transpilePackages` in web config. | **Keep** | Workspace-linked; single consumer.            |
| `@chatteo/feature-flags`   | `workspace:*` | web          | Pure feature-flag registry and deterministic evaluator.                                  | ~20 files in `apps/web` (layout preload, server/client evaluation, AI/scheduling/parser gates) + tests.            | **Keep** | Workspace-linked; zero runtime deps.          |

## Detailed replacement candidates

### 1. `resend` → direct `fetch` (effort S, risk low)

**Current state**

- `apps/web/src/app/api/auth/send-email/route.ts` imports `Resend`, creates a
  client per request, and loops over rendered auth emails calling
  `resend.emails.send({ from, to, subject, html, text })`.
- `apps/web/src/lib/dian/delivery.ts` already posts to the same API with
  `fetch` (`RESEND_EMAILS_URL = "https://api.resend.com/emails"`), bearer auth,
  `AbortController` timeout, and explicit error mapping.
- `resend@6.44.0` pulls `postal-mime@2.7.6`, `standardwebhooks@1.1.1` (duplicate
  of the direct `1.4.2`), and an optional peer `@react-email/render@2.0.6`
  (duplicate of the package's `2.3.2`).

**Migration outline**

1. Add a small shared helper (e.g. `lib/email/send-resend.ts`) or reuse the
   DIAN pattern: `POST https://api.resend.com/emails` with
   `Authorization: Bearer ${RESEND_API_KEY}`, JSON body, timeout via
   `AbortController`; return `{ id }` or throw on non-2xx / malformed JSON.
2. Replace `new Resend(...).emails.send(...)` in `send-email/route.ts` with the
   helper; keep the existing payload/error logging behavior (no PII/secrets in
   logs).
3. Update `apps/web/src/app/api/auth/send-email/route.test.ts`: replace the
   `vi.mock('resend')` with a `fetch` mock (similar to
   `lib/dian/delivery.test.ts`). Add one assertion for non-2xx and timeout.
4. Remove `"resend"` from `apps/web/package.json`; run `pnpm install` and check
   lockfile diff (expect removal of `resend`, `postal-mime`, nested
   `standardwebhooks@1.1.1`, and the optional `@react-email/render@2.0.6`
   resolution if no other consumer).
5. Verify `pnpm --filter @chatteo/web test src/app/api/auth/send-email`,
   `pnpm run typecheck`, `pnpm run lint`, and `safe-anything`.

**Tradeoff**: lose the SDK's typed request/response and retry helpers; the
route sends a couple of emails per webhook and has no retry loop, so direct
`fetch` matches the existing DIAN implementation.

### 2. `shadcn` → inline Tailwind CSS (effort S/M, risk low-medium)

**Current state**

- `apps/web/package.json` and `apps/landing/package.json` both declare
  `shadcn: ^4.24.1` as a devDependency solely to resolve
  `@import "shadcn/tailwind.css"` from `globals.css`.
- `apps/web/components.json` uses `"style": "base-nova"` and `iconLibrary:
"lucide"`; landing has no `components.json`.
- `shadcn/dist/tailwind.css` (637 lines, ~16 KB) defines accordion keyframes,
  `data-*` custom variants, `no-scrollbar`, `scroll-fade-*`, and `shimmer`
  utilities. Source usage verified:
  - `data-open:`, `data-closed:`, `data-disabled:`, `data-active:`,
    `data-horizontal:`, `data-vertical:`, `data-checked:` in UI components
    (`dialog`, `alert-dialog`, `popover`, `tooltip`, `tabs`, `select`,
    `dropdown-menu`, `separator`, `scroll-area`, `radio-group`, `accordion`,
    `contact-detail-view`).
  - `data-open:animate-accordion-down` / `data-closed:animate-accordion-up` in
    `components/ui/accordion.tsx`.
  - `no-scrollbar`, `scroll-fade-*`, `shimmer` are not referenced in source.
- The shadcn subtree is ~148 packages per install (includes
  `@babel/core`, `@modelcontextprotocol/server`, etc.), the second-largest dev
  subtree after `eslint-config-next`.

**Migration outline**

1. Add a local stylesheet (e.g. `apps/web/src/app/shadcn.css` and
   `apps/landing/app/shadcn.css`, or one shared file referenced by both) with
   the required subset from `shadcn/dist/tailwind.css`: accordion keyframes +
   the `data-*` custom variants actually used. Keeping the full file is also
   acceptable and reduces drift risk; start with the full file, trim later.
2. Replace `@import "shadcn/tailwind.css";` with a relative import of the local
   file in both `globals.css` files. Keep import order (`tailwindcss` →
   `tw-animate-css` → local shadcn CSS) unchanged.
3. Remove `"shadcn"` from `apps/web/package.json` and
   `apps/landing/package.json` devDependencies; run `pnpm install` (no
   `allowBuilds` entry exists for shadcn; check lockfile diff).
4. Keep `apps/web/components.json` for future component generation and invoke
   the CLI ad hoc with `pnpm dlx shadcn@latest add <component>` (document in
   `docs/monorepo.md` or component README if adopted).
5. Verify visually that dialog/popover/tooltip/tabs/accordion animations and
   select/dropdown states render unchanged (`apps/web`, `apps/landing`), then
   run typecheck/lint/tests and `safe-anything`. No `pnpm build` locally per
   repo rules; CI build validates CSS compilation.

**Tradeoff**: local CSS must be refreshed manually when shadcn's stylesheet
changes; the CLI is no longer pinned in `node_modules`, so use a pinned
`pnpm dlx shadcn@4.24.1` command when generating components.

### 3. Conditional hygiene (no removal)

- **`@types/node`**: change `apps/web`, `apps/admin`, `apps/landing` to
  `"@types/node": "^22"` to match `engines.node >=22.12.0` and CI Node 22 (or
  intentionally bump engines + CI + Render to Node 26 first). Removes duplicate
  `@types/node` / `undici-types` versions.
- **`typescript`**: align `apps/mcp-server` from `^5.7.0` to `^6` after
  typechecking the published MCP build; removes duplicate compiler versions
  (5.9.3 + 6.0.3).
- **`eslint-config-next`**: align `16.3.8` with `next@16.4.6` on the next
  dependency sweep.
- **`tw-animate-css`**: move from `apps/web` `dependencies` to
  `devDependencies` (only imported in CSS, processed at build time).
- **`playwright`**: move from `apps/web` devDependencies to root
  devDependencies (where `scripts/qa/` lives) or wrap QA scripts with
  `pnpm --filter @chatteo/web exec` so they do not depend on an ambient
  `node_modules` outside the repo.
- **`linkifyjs`**: keep as direct dependency; it is a required peer of
  `linkify-react` even with zero direct imports.
- **`tsx`**: keep while `packages/emails/scripts/preview.tsx` runs `.tsx`
  sources; Node type stripping does not transform JSX.

## Transitive footprint

Method: `pnpm list -r --depth Infinity --json` walked into each workspace
dependency tree. Deduped nodes are not expanded by `pnpm`'s JSON output, so
per-subtree counts are approximate lower bounds for a few packages (notably
`@supabase/supabase-js`, which shows `dedupedDependenciesCount: 13`).

- **Store**: 833 entries under `node_modules/.pnpm` (~938 MB, includes optional
  platform binaries). `safe-anything@1.2.1` reported 1,591 files / 902 packages
  / 0 findings (run before this docs-only change).
- **Resolved graph**: 888 unique `name@version` entries / 832 unique names
  reachable (`pnpm list` tree); 90 direct workspace declarations.
- **Duplicates**: 55 package names have more than one version reachable.
  Expected/tooling duplicates include `eslint-visitor-keys` (3 versions),
  `cookie`, `semver` (6.3.2 + 7.8.6, pinned via security overrides), `minimatch`,
  `brace-expansion`, `ajv` (6 + 8), `chalk`, `debug`, `globals`, `fast-glob`,
  and the email/HTML chain (`htmlparser2`, `entities`, `selderee`, `leac`).
  Actionable duplicates: `typescript`, `@types/node`, `standardwebhooks`
  (1.4.2 direct + 1.1.1 via `resend`), `@react-email/render` (2.3.2 direct +
  2.0.6 via `resend` optional peer).
- **Security overrides** live in `pnpm-workspace.yaml` (`undici`, `zod`,
  `postcss`, `sharp`, `hono`, `body-parser`, `js-yaml`, `nanoid`,
  `brace-expansion`, `cross-spawn`, `qs`, `semver`, etc.). Keep them when
  removing/upgrading packages; `undici` override floor (`^7.30.1`) is above the
  declared `^7.29.1`, which is why 7.30.5 resolves.

Largest dependency subtrees (unique transitive `name@version` packages excluding
the package itself; from the widest workspace declaring it):

| Direct dependency           | Workspace  | Transitive packages |
| --------------------------- | ---------- | ------------------: |
| `eslint-config-next`        | admin      |                 261 |
| `shadcn`                    | landing    |                 148 |
| `eslint`                    | admin      |                  86 |
| `vitest`                    | admin      |                  79 |
| `@modelcontextprotocol/sdk` | mcp-server |                  70 |
| `next-intl`                 | landing    |                  54 |
| `next`                      | admin      |                  53 |
| `@tailwindcss/postcss`      | admin      |                  43 |
| `@react-email/components`   | emails     |                  39 |
| `recharts`                  | web        |                  38 |
| `@xyflow/react`             | web        |                  24 |
| `@react-email/render`       | emails     |                  18 |
| `@base-ui/react`            | web        |                  12 |
| `@supabase/ssr`             | admin      |                  11 |
| `fast-xml-parser`           | web        |                   7 |
| `turbo`                     | root       |                   6 |
| `@dnd-kit/core`             | web        |                   5 |
| `resend`                    | web        |                   5 |

Zero-transitive direct packages (single tree node): `date-fns`, `fflate`,
`lucide-react`, `sonner`, `standardwebhooks`, `unpdf`, `class-variance-authority`,
`clsx`, `tailwind-merge`, `opus-recorder`, `linkifyjs`, `@dagrejs/dagre`,
`@types/*`, `prettier`.

## Prioritized roadmap

1. **P0 — safe, low-risk cleanup (S)**
   - Remove `resend`, switch auth email route to `fetch` (matches DIAN delivery)
     and update its test mock.
   - Move `tw-animate-css` to `devDependencies` in `apps/web`.
   - Align `@types/node` to `^22` (or bump CI/engines if Node 26 is intended).
   - Align `mcp-server` `typescript` to `^6` after its typecheck/build passes.
2. **P1 — trim the largest removable dev subtree (S/M)**
   - Inline `shadcn/tailwind.css` and remove `shadcn` from web/landing
     devDependencies; use `pnpm dlx shadcn@latest` when generating components.
   - Move `playwright` declaration to root (or wrap QA scripts) so
     `scripts/qa/*.mjs` resolve reproducibly.
3. **P2 — evaluate only with a concrete trigger (M/L)**
   - `@react-email/*` (57 transitive packages combined): replace only if email
     templates move to plain HTML / Resend-hosted templates and the React
     preview is no longer needed. Risk: email-client HTML regressions.
   - `recharts` (38 packages for 2 charts): revisit if JS bundle budget becomes
     a priority; hand-built SVG chart effort M.
   - `date-fns`, `next-intl`, `@xyflow/react`, `@dnd-kit/*`, `opus-recorder`,
     `unpdf`, `undici`, `standardwebhooks`: keep; replacements are high-effort
     or security/browser critical.
4. **P3 — guardrails**
   - Re-run `safe-anything` after every dependency change; keep security
     overrides in `pnpm-workspace.yaml`.
   - Add no new dependency without updating this table and verifying its
     transitive footprint.

## Caveats

- Direct package verdicts are based on static imports, dynamic imports, CSS
  `@import`s, scripts, configs, and tests at `348bee5`. Runtime-only dynamic
  behavior (e.g. `opus-recorder` worker in `public/opus`) was checked in source.
- Transitive counts vary with platform (macOS/Linux optional dependencies) and
  dedupe expansion; use the commands in [Method and scope](#method-and-scope) to
  reproduce.
- No package was removed in this slice; every replacement proposal must land as
  its own reviewed slice with typecheck/lint/tests and `safe-anything` clean.
