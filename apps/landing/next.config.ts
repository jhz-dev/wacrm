import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

/**
 * Landing de Chatteo — servidor Next con ISR.
 *
 * Antes era `output: "export"`: HTML plano, sin runtime, y los precios
 * quedaban horneados en el build. Ahora corre como web service con
 * `next start` y /pricing revalida cada 300s, así que un cambio de
 * precio en la tabla `plans` se ve sin rebuild.
 *
 * `images.unoptimized` se mantiene aunque haya servidor: la landing no
 * usa next/image hoy y activar el optimizador traería `sharp` al build
 * sin beneficio.
 *
 * Los headers de seguridad replican los del app (next.config.ts en la
 * raíz). La CSP se enforcea en producción y queda report-only en dev
 * (Next HMR necesita eval/websockets locales).
 */
const SECURITY_HEADERS = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    // La landing no graba voz; más estricto que el app, que necesita
    // microphone=(self) para las notas de voz del inbox.
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  },
  {
    key:
      process.env.NODE_ENV === "production"
        ? "Content-Security-Policy"
        : "Content-Security-Policy-Report-Only",
    value: [
      "default-src 'self'",
      // Next.js inline hydration/bootstrap scripts; no third-party scripts.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
] as const;

const nextConfig: NextConfig = {
  transpilePackages: ["@chatteo/billing-catalog"],
  images: {
    unoptimized: true,
  },
  // Stop `next dev` from writing an AGENTS.md inside landing/.
  agentRules: false,
  poweredByHeader: false,
  async headers() {
    return [
      {
        // Hashed assets change name on every build, so they are
        // immutable by definition. Cloudflare has a Cache Rule that
        // says "respect origin" for this path — this is the header it
        // respects.
        source: "/_next/static/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/:path*",
        headers: [...SECURITY_HEADERS],
      },
    ];
  },
};

export default withNextIntl(nextConfig);
