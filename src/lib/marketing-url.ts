// ============================================================
// URL del sitio de marketing (landing pública) desde el app.
//
// Con el split (opción B), la landing vive en su propio workspace
// y dominio; el app es privado. Los links de marca del app (p.ej.
// el logo "chatteo" bajo las pantallas de auth) apuntan allá vía
// esta constante — jamás a una ruta local, que ya no existe.
//
// NEXT_PUBLIC_* se inlinea en el build: cambiar el dominio de
// marketing requiere rebuild del app.
// ============================================================

/** Default de producción: el dominio público de chatteo. */
export const DEFAULT_MARKETING_URL = 'https://chatteo.co';

/** Base absoluta del sitio de marketing, sin trailing slash. */
export const MARKETING_URL = (
  process.env.NEXT_PUBLIC_MARKETING_URL?.trim() || DEFAULT_MARKETING_URL
).replace(/\/+$/, '');
