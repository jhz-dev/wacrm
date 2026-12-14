# Chatteo landing

Sitio público de marketing de Chatteo: landing (`/`), precios (`/pricing`) y
confirmación post-pago (`/gracias`). Es un workspace pnpm independiente del app
(`Chatteo` en la raíz del repo) y se exporta como sitio **100% estático**
(`output: 'export'` → `landing/out`), servible desde cualquier CDN/hosting
estático.

## Por qué existe

El app principal es un CRM privado (no-index, con middleware de sesión). La
landing pública no necesita servidor: separarla permite desplegarla en un
dominio distinto (chatteo.co) con costos y superficie de ataque mínimos,
mientras el app vive en el suyo (cutover de dominios es una etapa aparte).

## Duplicación deliberada (v1)

Estos archivos son **copias** del app, no imports compartidos:

- `app/globals.css`, `postcss.config.mjs` — Tailwind 4 + tokens de tema.
- `i18n/` — patrón de locale/request de next-intl (default `es`).
- `lib/billing/{plans,types}.ts` — catálogo espejo del seed 061.
- `lib/currency.ts` — solo `formatCop` (la UI pública es COP-fija).
- `lib/supabase/anon.ts` — cliente anónimo para leer `plans` en el build.

La duplicación v1 es DELIBERADA y está documentada: la extracción a
`packages/design` / `packages/shared` queda para después. Regla de oro hasta
entonces: **los precios del catálogo espejo no se cambian acá** — la fuente de
verdad es la migración 061 y el espejo del app (`src/lib/billing/plans.ts`);
`lib/billing/plans.test.ts` fija los números para que cualquier drift falle en
CI en ambos lados.

## Pricing en build time

`/pricing` consulta Supabase (tabla `plans`, anon key) **durante `next build`**
y hornea el resultado en el HTML estático. Sin env de Supabase — o si la
consulta falla — cae al catálogo espejo: la página nunca se ve vacía.

> ⚠ **Cambiar precios requiere rebuild + redeploy del landing.** En el app esto
> era ISR de 5 minutos; el export estático no tiene runtime.

Lo mismo aplica a `NEXT_PUBLIC_*` en general (app URL, canonical, idioma) y al
año del footer: todo queda fijado en el build.

## Links cruzados al app

TODO enlace al signup/login sale absoluto vía `appUrl()` (`lib/app-url.ts`),
base `NEXT_PUBLIC_APP_URL` (default local `http://localhost:3000`). Las rutas
internas (`/`, `/pricing`) siguen siendo `<Link>` relativos. En el app, el link
de marca apunta de vuelta al marketing con `NEXT_PUBLIC_MARKETING_URL`.

## Desarrollo

```sh
pnpm install                  # desde la raíz del repo (workspace)
pnpm --filter chatteo-landing dev      # http://localhost:3001
pnpm --filter chatteo-landing test
pnpm --filter chatteo-landing typecheck
pnpm --filter chatteo-landing build    # genera landing/out
```

Copiá `.env.example` a `.env.local` para probar contra Supabase real o con otra
app URL. Para previsualizar el export: `npx serve landing/out`.
