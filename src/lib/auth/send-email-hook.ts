// ============================================================
// Helpers puros del Supabase Send Email Hook.
//
// Supabase Auth llama a /api/auth/send-email cuando tiene que mandar
// un correo (signup, recovery, invite, magiclink, email_change,
// reauthentication). Acá se valida el payload y se arman los trabajos
// de envío (destinatario, tipo de plantilla, locale, link/código) sin
// tocar HTTP ni Resend, para poder testearlos aislados.
// ============================================================

import type { AuthEmailType } from '@chatteo/emails';

import { safeNextPath } from '@/lib/auth/callback';

export const EMAIL_ACTION_TYPES = [
  'signup',
  'recovery',
  'invite',
  'magiclink',
  'email_change',
  'reauthentication',
] as const;

export type EmailActionType = (typeof EMAIL_ACTION_TYPES)[number];

const ALLOWED_ACTION_TYPES: ReadonlySet<string> = new Set(EMAIL_ACTION_TYPES);

export function isEmailActionType(value: unknown): value is EmailActionType {
  return typeof value === 'string' && ALLOWED_ACTION_TYPES.has(value);
}

export interface SendEmailHookPayload {
  user?: {
    email?: string | null;
    new_email?: string | null;
    user_metadata?: Record<string, unknown> | null;
  } | null;
  email_data?: {
    email_action_type?: string | null;
    token?: string | null;
    token_hash?: string | null;
    token_hash_new?: string | null;
    redirect_to?: string | null;
    site_url?: string | null;
  } | null;
}

export interface EmailJob {
  type: AuthEmailType;
  to: string;
  locale: string;
  name?: string;
  url?: string;
  code?: string;
}

/** Payload estructuralmente inválido (falta token/email/type). → 400. */export class InvalidEmailHookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidEmailHookPayloadError';
  }
}

/**
 * Normaliza el secreto del hook. Supabase lo entrega como
 * `v1,whsec_<base64>`; también aceptamos `whsec_<base64>` y el base64
 * pelado. `Webhook` de standardwebhooks espera el base64 sin prefijo.
 */
export function parseHookSecret(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutVersion = trimmed.replace(/^v1,/, '');
  const withoutPrefix = withoutVersion.replace(/^whsec_/, '');
  return withoutPrefix.length > 0 ? withoutPrefix : null;
}

export function buildActionUrl(input: {
  siteUrl: string;
  tokenHash: string;
  type: EmailActionType | 'email_change_current';
  next: string;
}): string {
  const base = input.siteUrl.replace(/\/+$/, '');
  const type =
    input.type === 'email_change_current' ? 'email_change' : input.type;
  return (
    `${base}/auth/callback` +
    `?token_hash=${encodeURIComponent(input.tokenHash)}` +
    `&type=${encodeURIComponent(type)}` +
    `&next=${encodeURIComponent(input.next)}`
  );
}

function defaultNextPath(action: EmailActionType): string | null {
  switch (action) {
    case 'signup':
      return '/onboarding';
    case 'recovery':
      return '/reset-password';
    case 'invite':
      return '/onboarding';
    case 'magiclink':
      return '/dashboard';
    case 'email_change':
      return '/settings';
    case 'reauthentication':
      return null;
  }
}

/**
 * `next` del link de auth. Si `redirect_to` es del mismo origen que
 * `siteUrl` y trae una ruta, se deriva de ahí (incluye el `next`
 * interno cuando `redirect_to` apunta a `/auth/callback`, como manda
 * buildSignupOptions). Cualquier otro valor cae al default del flujo.
 */
export function resolveNextPath(
  action: EmailActionType,
  redirectTo: string | null | undefined,
  siteUrl: string
): string | null {
  const fallback = defaultNextPath(action);
  if (fallback === null) return null;
  if (typeof redirectTo !== 'string' || !redirectTo.trim()) return fallback;

  let base: URL;
  let target: URL;
  try {
    base = new URL(siteUrl);
    target = new URL(redirectTo.trim(), base);
  } catch {
    return fallback;
  }
  if (target.origin !== base.origin) return fallback;

  if (target.pathname === '/auth/callback') {
    const inner = target.searchParams.get('next');
    if (inner) return safeNextPath(inner, fallback);
    return fallback;
  }

  if (!target.pathname || target.pathname === '/') return fallback;
  return safeNextPath(`${target.pathname}${target.search}`, fallback);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function requiredString(value: unknown, field: string): string {
  const parsed = nonEmptyString(value);
  if (!parsed) {
    throw new InvalidEmailHookPayloadError(`Missing ${field}`);
  }
  return parsed;
}

function resolveLocale(metadata: Record<string, unknown>): string {
  return nonEmptyString(metadata.locale) ?? 'es';
}

function resolveName(metadata: Record<string, unknown>): string | undefined {
  return nonEmptyString(metadata.full_name) ?? undefined;
}

/**
 * The app's signup sends `emailRedirectTo = <app origin>/auth/callback?next=…`,
 * so `email_data.redirect_to` carries the real app origin
 * (https://app.chatteo.co). `email_data.site_url` is Supabase's own API URL
 * (…supabase.co) and is NOT the app. Prefer the redirect_to origin when it
 * is a valid https URL; fall back to the env (NEXT_PUBLIC_SITE_URL) otherwise.
 */
function httpsOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function resolvePayloadSiteUrl(
  payload: SendEmailHookPayload
): string | null {
  return httpsOrigin(payload.email_data?.redirect_to);
}

export function resolveEmailJobs(
  payload: SendEmailHookPayload,
  siteUrl: string
): EmailJob[] {
  const emailData = payload.email_data;
  const user = payload.user;
  if (!emailData || typeof emailData !== 'object') {
    throw new InvalidEmailHookPayloadError('Missing email_data');
  }
  if (!user || typeof user !== 'object') {
    throw new InvalidEmailHookPayloadError('Missing user');
  }

  const effectiveSiteUrl = httpsOrigin(emailData.redirect_to) ?? siteUrl;

  const actionType = emailData.email_action_type;
  if (!isEmailActionType(actionType)) {
    throw new InvalidEmailHookPayloadError('Unsupported email_action_type');
  }

  const metadata =
    user.user_metadata && typeof user.user_metadata === 'object'
      ? user.user_metadata
      : {};
  const locale = resolveLocale(metadata);
  const name = resolveName(metadata);
  const common = name ? { locale, name } : { locale };

  if (actionType === 'reauthentication') {
    const email = requiredString(user.email, 'user.email');
    const code = requiredString(emailData.token, 'email_data.token');
    return [{ type: 'reauthentication', to: email, ...common, code }];
  }

  const tokenHash = requiredString(
    emailData.token_hash,
    'email_data.token_hash'
  );
  const next =
    resolveNextPath(actionType, emailData.redirect_to, effectiveSiteUrl) ??
    defaultNextPath(actionType);
  if (!next) {
    throw new InvalidEmailHookPayloadError('Missing next path');
  }

  if (actionType === 'email_change') {
    const newEmail = requiredString(user.new_email, 'user.new_email');
    const tokenHashNew = nonEmptyString(emailData.token_hash_new);
    const url = (hash: string) =>
      buildActionUrl({
        siteUrl: effectiveSiteUrl,
        tokenHash: hash,
        type: 'email_change',
        next,
      });

    if (tokenHashNew) {
      const currentEmail = requiredString(user.email, 'user.email');
      return [
        {
          type: 'email_change_current',
          to: currentEmail,
          ...common,
          url: url(tokenHash),
        },
        {
          type: 'email_change',
          to: newEmail,
          ...common,
          url: url(tokenHashNew),
        },
      ];
    }

    return [
      {
        type: 'email_change',
        to: newEmail,
        ...common,
        url: url(tokenHash),
      },
    ];
  }

  const email = requiredString(user.email, 'user.email');
  return [
    {
      type: actionType,
      to: email,
      ...common,
      url: buildActionUrl({
        siteUrl: effectiveSiteUrl,
        tokenHash,
        type: actionType,
        next,
      }),
    },
  ];
}
