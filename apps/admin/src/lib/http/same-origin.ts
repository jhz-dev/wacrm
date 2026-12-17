// CSRF protection helper for admin mutations (form POSTs).
// Pure: operates on the standard Request / header shape and is covered by tests.
//
// Rules:
// - If `Origin` is present it must be a valid http(s) origin matching the
//   request URL origin (or an explicitly allow-listed origin such as
//   NEXT_PUBLIC_ADMIN_URL). An invalid/mismatched Origin is rejected — no
//   fallback to Referer.
// - Otherwise fall back to the origin of `Referer`.
// - With neither header the request is rejected (fail closed).

export function normalizeOrigin(
  value: string | null | undefined
): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export interface SameOriginOptions {
  /** Extra origins accepted in addition to the request URL origin. */
  allowedOrigins?: readonly (string | null | undefined)[];
  /** Canonical public origin (e.g. NEXT_PUBLIC_ADMIN_URL) preferred for redirects. */
  canonicalOrigin?: string | null;
}

/**
 * Resolve the public origin for redirects.
 *
 * Behind Render's reverse proxy, `request.url` can be built from the internal
 * bind address (`http://0.0.0.0:10000`) when HOSTNAME/PORT are set for the
 * standalone server. The canonical public origin (if configured) wins;
 * otherwise use the proxy's forwarded host/proto or Host header, falling back
 * to request.url. The returned value is always a normalized http(s) origin.
 */
export function requestPublicOrigin(
  request: Request,
  options: SameOriginOptions = {}
): string {
  const canonical = normalizeOrigin(options.canonicalOrigin);
  if (canonical) return canonical;

  const forwardedHost = request.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const host = forwardedHost || request.headers.get('host')?.trim() || '';
  if (/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) {
    const forwardedProto = request.headers
      .get('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const fallbackProto = normalizeOrigin(request.url)?.startsWith('http:')
      ? 'http'
      : 'https';
    const proto =
      forwardedProto === 'http' || forwardedProto === 'https'
        ? forwardedProto
        : fallbackProto;
    const viaHeaders = normalizeOrigin(`${proto}://${host}`);
    if (viaHeaders) return viaHeaders;
  }

  return normalizeOrigin(request.url) ?? 'http://localhost:3002';
}

export function isSameOriginRequest(
  request: Request,
  options: SameOriginOptions = {}
): boolean {
  const requestOrigin = normalizeOrigin(request.url);
  if (!requestOrigin) return false;

  const allowed = new Set<string>([
    requestOrigin,
    requestPublicOrigin(request, options),
  ]);
  for (const candidate of options.allowedOrigins ?? []) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) allowed.add(normalized);
  }

  const originHeader = request.headers.get('origin');
  if (originHeader !== null) {
    const sourceOrigin = normalizeOrigin(originHeader);
    return sourceOrigin !== null && allowed.has(sourceOrigin);
  }

  const refererHeader = request.headers.get('referer');
  if (refererHeader !== null) {
    const sourceOrigin = normalizeOrigin(refererHeader);
    return sourceOrigin !== null && allowed.has(sourceOrigin);
  }

  return false;
}
