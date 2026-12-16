// ============================================================
// single-session — pure helpers shared by the middleware, auth
// routes and login page.
//
// Keep this module client-safe (no server-only imports): the login
// page imports the activate helper and constants from here.
// ============================================================

export const SESSION_REPLACED_REASON = "session_replaced";
export const LOGIN_PATH = "/login";
export const ACTIVATE_PATH = "/api/auth/session/activate";
export const SESSION_REPLACED_LOGIN_PATH = `${LOGIN_PATH}?reason=${SESSION_REPLACED_REASON}`;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Global kill switch; default OFF, only explicit "true" enables it. */
export function isSessionEnforcementEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.SINGLE_SESSION_ENFORCED;
  if (raw === undefined) return false;
  return raw.trim().toLowerCase() === "true";
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Decode the `session_id` UUID claim from a Supabase access token JWT.
 * Only used to compare against the authoritative active session row;
 * never trust this value for authorization on its own.
 */
export function extractSessionIdFromAccessToken(
  accessToken: string | null | undefined,
): string | null {
  if (!accessToken) return null;
  const parts = accessToken.split(".");
  if (parts.length !== 3) return null;
  const payload = parts[1];
  if (!payload) return null;

  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const sessionId = (parsed as { session_id?: unknown }).session_id;
    return isUuid(sessionId) ? sessionId.toLowerCase() : null;
  } catch {
    return null;
  }
}

export interface SessionReader {
  auth: {
    getSession(): Promise<{
      data: {
        session: { access_token?: string | null } | null;
      };
    }>;
  };
}

export interface AuthSessionReader extends SessionReader {
  auth: SessionReader["auth"] & {
    getUser(): Promise<{ data: { user: unknown } }>;
  };
}

/** Read the current session's `session_id` claim from the client's cookies. */
export async function readSessionIdFromClient(
  supabase: SessionReader,
): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return extractSessionIdFromAccessToken(data.session?.access_token);
}

/**
 * Authoritative variant for routes: call getUser() first (validates and
 * refreshes the session), then decode the refreshed access token.
 */
export async function resolveSessionId(
  supabase: AuthSessionReader,
): Promise<string | null> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  return readSessionIdFromClient(supabase);
}

/** Requests to these paths are never evicted by the session check. */
export function shouldExemptFromSessionCheck(pathname: string): boolean {
  if (pathname === "/auth" || pathname.startsWith("/auth/")) return true;
  if (
    pathname === "/api/auth/session" ||
    pathname.startsWith("/api/auth/session/")
  ) {
    return true;
  }
  if (pathname === "/logout" || pathname.startsWith("/logout/")) return true;
  return false;
}

export function isSupabaseAuthCookieName(name: string): boolean {
  return name.startsWith("sb-") && name.includes("-auth-token");
}

export interface CookieSourceLike {
  cookies: { getAll(): Array<{ name: string }> };
}

export interface CookieSinkLike {
  cookies: {
    set(
      name: string,
      value: string,
      options: { maxAge: number; path: string },
    ): unknown;
  };
}

/**
 * Expire every Supabase auth cookie (including chunked `.0`/`.1`
 * variants and base64/tokens-only variants sharing the storage key)
 * present on the request.
 */
export function clearSupabaseAuthCookies(
  request: CookieSourceLike,
  response: CookieSinkLike,
): void {
  const names = new Set(
    request.cookies
      .getAll()
      .map((cookie) => cookie.name)
      .filter(isSupabaseAuthCookieName),
  );
  for (const name of names) {
    response.cookies.set(name, "", { maxAge: 0, path: "/" });
  }
}

/**
 * Same-origin check for the activate endpoint: if an Origin header is
 * present it must match the Host / x-forwarded-host of the request.
 */
export function isSameOriginRequest(request: {
  headers: { get(name: string): string | null };
  url: string;
}): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  const forwardedHost = request.headers.get("x-forwarded-host");
  const host =
    forwardedHost?.split(",")[0]?.trim() ||
    request.headers.get("host") ||
    new URL(request.url).host;
  if (!host) return false;

  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

type ActivateFetch = (
  input: string,
  init?: RequestInit,
) => Promise<{ ok: boolean }>;

/**
 * Client-side login gate: record the just-created session as active.
 * Returns false on network/HTTP failure so the login page can stay put.
 */
export async function activateUserSession(
  fetcher: ActivateFetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetcher(ACTIVATE_PATH, {
      method: "POST",
      credentials: "same-origin",
    });
    return response.ok;
  } catch {
    return false;
  }
}
