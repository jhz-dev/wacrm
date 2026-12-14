// ============================================================
// URL canónica del sitio — helper de absolutización contra
// NEXT_PUBLIC_SITE_URL.
//
// Vivía en src/lib/marketing/seo.ts junto a las páginas públicas;
// al extraer la landing al workspace `landing/` (split opción B),
// el único consumidor que quedó en el app es la cobranza BYOA:
// lib/collections/payment-links.ts deriva de acá el redirect_url
// post-pago de Wompi (…/gracias, servida por el landing).
// ============================================================

/**
 * URL absoluta para canonical / redirect_url a partir de
 * NEXT_PUBLIC_SITE_URL. Sin env devuelve null: mejor no emitir
 * canonical que emitir uno contra un dominio inventado.
 */
export function canonicalUrl(path: string): string | null {
  const base = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!base) return null;
  const root = base.replace(/\/+$/, '');
  return path === '/' ? `${root}/` : `${root}${path}`;
}

/**
 * Origen canónico del app sin trailing slash. Usa NEXT_PUBLIC_SITE_URL
 * y cae a NEXT_PUBLIC_APP_URL (aliases heredados de deploys anteriores).
 * Null si ninguno está configurado.
 */
export function resolveSiteUrl(): string | null {
  const base =
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (!base) return null;
  return base.replace(/\/+$/, '');
}
