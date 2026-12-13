// ============================================================
// URL del app (signup/login) desde la landing estática.
//
// La landing y el app viven en dominios distintos (opción B del
// split): TODO enlace de la landing que cruce al app debe salir
// absoluto vía este helper — jamás rutas relativas como "/signup",
// que en el dominio de marketing serían un 404.
//
// Default local http://localhost:3000 (el puerto del `pnpm dev` del
// app) para que el desarrollo sin .env funcione de una.
// ============================================================

/** Puerto del dev server del app en local. */
export const DEFAULT_APP_URL = 'http://localhost:3000';

/**
 * URL absoluta al app. `path` debe empezar con "/"; sin path
 * devuelve la raíz del app. Trailing slash de la env se recorta
 * para no duplicar barras.
 */
export function appUrl(path = ''): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL)
    .replace(/\/+$/, '');
  if (!path) return base;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}
