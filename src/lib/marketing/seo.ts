// ============================================================
// SEO helpers de las páginas públicas de marketing.
// ============================================================

/** Marca fija — no se traduce (nombre propio del producto). */
export const SITE_NAME = 'partrio';

/** Locale social/OG de las páginas públicas (copy por defecto: es). */
export const OG_LOCALE = 'es_CO';

/**
 * URL absoluta para canonical / openGraph.url a partir de
 * NEXT_PUBLIC_SITE_URL. Sin env devuelve null: mejor no emitir
 * canonical que emitir uno contra un dominio inventado.
 */
export function canonicalUrl(path: string): string | null {
  const base = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!base) return null;
  const root = base.replace(/\/+$/, '');
  return path === '/' ? `${root}/` : `${root}${path}`;
}
