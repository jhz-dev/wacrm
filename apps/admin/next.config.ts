import path from 'node:path';
import type { NextConfig } from 'next';

/**
 * Security headers for the admin console. Mirrors the baseline from the
 * CRM app and landing (HSTS, nosniff, frame denial, referrer policy,
 * restricted permissions) plus a CSP that allows the Supabase Auth calls
 * made by the login form. Enforced in production; report-only in dev.
 * The admin app is internal and never indexable (see root layout
 * metadata robots).
 */
const SECURITY_HEADERS = [
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  },
  {
    key:
      process.env.NODE_ENV === 'production'
        ? 'Content-Security-Policy'
        : 'Content-Security-Policy-Report-Only',
    value: [
      "default-src 'self'",
      // Next.js needs inline/eval for its hydration and dev bundles.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      // Supabase Auth (email/password sign-in) and REST from the browser.
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
] as const;

const nextConfig: NextConfig = {
  // Self-contained server bundle (.next/standalone) for the future
  // Render service; harmless for local `next start`.
  output: 'standalone',
  // Monorepo: trace dependencies from the workspace root so the
  // standalone bundle includes shared workspace pieces and emits under
  // `.next/standalone/apps/admin/server.js`.
  outputFileTracingRoot: path.join(process.cwd(), '../..'),
  // Stop `next dev` from writing an AGENTS.md inside apps/admin/.
  agentRules: false,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/_next/static/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        source: '/:path*',
        headers: [...SECURITY_HEADERS],
      },
    ];
  },
};

export default nextConfig;
