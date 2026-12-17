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
}

export function isSameOriginRequest(
  request: Request,
  options: SameOriginOptions = {}
): boolean {
  const requestOrigin = normalizeOrigin(request.url);
  if (!requestOrigin) return false;

  const allowed = new Set<string>([requestOrigin]);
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
