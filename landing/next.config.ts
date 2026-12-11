import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

/**
 * Landing estática de chatteo.
 *
 * `output: "export"` prerenderiza TODO el sitio a HTML plano en
 * `landing/out` — no hay servidor Node en producción, se sirve desde
 * cualquier CDN/hosting estático. Consecuencias deliberadas:
 *
 *  - Los precios de /pricing se hornearan en el build (fetch a
 *    Supabase con la anon key si hay env; catálogo espejo si no).
 *    Cambiar precios requiere REBUILD + redeploy del landing.
 *  - `images.unoptimized`: el optimizador de imágenes de Next necesita
 *    servidor; la landing no usa next/image hoy, pero queda fijado
 *    para que un asset futuro no rompa el export.
 *  - Sin headers()/redirects()/middleware (no existen en export); los
 *    headers de seguridad y el routing los configura el host estático.
 */
const nextConfig: NextConfig = {
  output: "export",
  images: {
    unoptimized: true,
  },
  // Stop `next dev` from writing an AGENTS.md inside landing/.
  agentRules: false,
};

export default withNextIntl(nextConfig);
