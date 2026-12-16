# Chatteo landing

Sitio público de marketing de Chatteo: landing (`/`), precios (`/pricing`) y
confirmación post-pago (`/gracias`). Es un workspace pnpm independiente del app
(`Chatteo` en la raíz del repo) y corre como servidor Next (`next start`) con
ISR (`revalidate=300`), servido desde el dominio de marketing.

## Por qué existe

El app principal es un CRM privado (no-index, con middleware de sesión). La
landing pública no necesita compartir sesión ni chrome del dashboard: separarla
permite desplegarla en un dominio distinto (chatteo.co) con costos y superficie
de ataque mínimos, mientras el app vive en el suyo (cutover de dominios es una
etapa aparte). El runtime de Next se usa para ISR: los precios salen de la tabla
`plans` y se refrescan sin rebuild.

## Duplicación deliberada (v1)

Estos archivos son **copias** del app, no imports compartidos:

- `app/globals.css`, `postcss.config.mjs` — Tailwind 4 + tokens de tema.
- `i18n/` — patrón de locale/request de next-intl (default `es`).
- `lib/billing/{plans,types}.ts` — catálogo espejo de los seeds 061/089/092.
- `lib/currency.ts` — solo `formatCop` (la UI pública es COP-fija).
- `lib/supabase/anon.ts` — cliente anónimo para leer `plans` en render/ISR.

La duplicación v1 es DELIBERADA y está documentada: la extracción a
`packages/design` / `packages/shared` queda para después. Regla de oro hasta
entonces: **los precios del catálogo espejo no se cambian acá** — la fuente de
verdad es la migración 061 (y los límites de IA de 089/092) y el espejo del app
(`src/lib/billing/plans.ts`); `lib/billing/plans.test.ts` fija los números para
que cualquier drift falle en CI en ambos lados.

## Pricing con ISR (revalidate 300)

La home (`/`) y `/pricing` comparten `lib/marketing/pricing-server.ts`: leen la
tabla `plans` con el cliente anónimo (sin cookies → render cacheable) y mapean
los tiers en `lib/marketing/pricing.ts`. Ambas rutas exportan
`revalidate = 300` (igual que el layout), así que un cambio en `plans` se ve en
el sitio en un máximo de ~5 minutos **sin rebuild ni redeploy**.

Sin env de Supabase — o si la consulta falla, viene vacía o trae basura — se usa
el catálogo espejo de `lib/billing/plans.ts`: la página nunca se ve vacía. El
fetch del cliente anónimo tiene timeout propio (8s) para no colgar la
regeneración si Supabase está pausado; si falla, Next sigue sirviendo la última
copia válida.

Los `NEXT_PUBLIC_*` (app URL, canonical, idioma) se resuelven en build; el año
del footer se renderiza en cada regeneración ISR.

## Links cruzados al app

TODO enlace al signup/login sale absoluto vía `appUrl()` (`lib/app-url.ts`),
base `NEXT_PUBLIC_APP_URL` (default local `http://localhost:3000`). Las rutas
internas (`/`, `/pricing`) siguen siendo `<Link>` relativos. En el app, el link
de marca apunta de vuelta al marketing con `NEXT_PUBLIC_MARKETING_URL`.

## Desarrollo

```sh
pnpm install                            # desde la raíz del repo (workspace)
pnpm --filter chatteo-landing dev       # http://localhost:3001
pnpm --filter chatteo-landing test
pnpm --filter chatteo-landing typecheck
pnpm --filter chatteo-landing build     # compila la app Next (CI/deploy)
```

Copiá `.env.example` a `.env.local` para probar contra Supabase real o con otra
app URL. Para previsualizar el build local: `pnpm --filter chatteo-landing start`.
