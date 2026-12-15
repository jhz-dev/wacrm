import { createHmac } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

import { POST } from './route';

const SITE_URL = 'https://app.chatteo.co';
const SECRET_BYTES = Buffer.from('0123456789abcdef0123456789abcdef');
const SECRET_B64 = SECRET_BYTES.toString('base64');
const HOOK_SECRET = `v1,whsec_${SECRET_B64}`;

interface SentPayload {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
}

interface HookPayload {
  user?: {
    email?: string;
    new_email?: string;
    user_metadata?: Record<string, unknown>;
  };
  email_data?: {
    email_action_type?: string;
    token?: string;
    token_hash?: string;
    token_hash_new?: string;
    redirect_to?: string;
  };
}

function signHeaders(
  payload: string,
  secretBytes: Buffer = SECRET_BYTES,
  msgId = 'msg_test_1',
  timestamp = Math.floor(Date.now() / 1000)
): Record<string, string> {
  const signature = createHmac('sha256', secretBytes)
    .update(`${msgId}.${timestamp}.${payload}`)
    .digest('base64');
  return {
    'webhook-id': msgId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${signature}`,
  };
}

function makeRequest(
  payload: HookPayload,
  options: { secretBytes?: Buffer; unsigned?: boolean; url?: string } = {}
): Request {
  const body = JSON.stringify(payload);
  const headers = options.unsigned
    ? {}
    : signHeaders(body, options.secretBytes);
  return new Request(options.url ?? 'http://localhost/api/auth/send-email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

function sentCalls(): SentPayload[] {
  return sendMock.mock.calls.map((call) => call[0] as SentPayload);
}

function callbackUrl(text: string): URL {
  const match = text.match(/https?:\/\/\S+\/auth\/callback\?\S+/);
  expect(match, 'expected a callback link in the email text').not.toBeNull();
  return new URL((match as RegExpMatchArray)[0]);
}

beforeEach(() => {
  vi.stubEnv('SEND_EMAIL_HOOK_SECRET', HOOK_SECRET);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE_URL);
  vi.stubEnv('RESEND_API_KEY', 're_test_key');
  vi.stubEnv('EMAIL_DELIVERY', '');
  sendMock.mockResolvedValue({ data: { id: 'email_1' }, error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('POST /api/auth/send-email — firma y validación', () => {
  it('firma válida → 200 y envía el correo con from/to/subject/html correctos', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com', user_metadata: {} },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_signup',
        },
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sentCalls()[0];
    expect(sent.from).toBe('Chatteo <auth@chatteo.co>');
    expect(sent.to).toEqual(['ana@example.com']);
    expect(sent.subject).toBe('Confirma tu correo en Chatteo');
    expect(sent.html).toContain('<!DOCTYPE html>');
    expect(sent.html).toContain('Confirma tu correo');
    expect(sent.text).toContain('https://app.chatteo.co/auth/callback');
  });

  it('firma inválida → 401 y no llama a Resend', async () => {
    const wrongSecret = Buffer.from('ffffffffffffffffffffffffffffffff');
    const res = await POST(
      makeRequest(
        {
          user: { email: 'ana@example.com' },
          email_data: { email_action_type: 'signup', token_hash: 'h' },
        },
        { secretBytes: wrongSecret }
      )
    );

    expect(res.status).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('sin SEND_EMAIL_HOOK_SECRET → 401 y no llama a Resend', async () => {
    vi.stubEnv('SEND_EMAIL_HOOK_SECRET', '');
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: { email_action_type: 'signup', token_hash: 'h' },
      })
    );

    expect(res.status).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('action type desconocido → 400 y no llama a Resend', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'password_changed',
          token_hash: 'h',
        },
      })
    );

    expect(res.status).toBe(400);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/send-email — links por flujo', () => {
  it('signup → link con token_hash, type=signup y next=/onboarding', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: { email_action_type: 'signup', token_hash: 'hash_123' },
      })
    );

    expect(res.status).toBe(200);
    const url = callbackUrl(sentCalls()[0].text);
    expect(url.origin).toBe(SITE_URL);
    expect(url.pathname).toBe('/auth/callback');
    expect(url.searchParams.get('token_hash')).toBe('hash_123');
    expect(url.searchParams.get('type')).toBe('signup');
    expect(url.searchParams.get('next')).toBe('/onboarding');
  });

  it('recovery → next=/reset-password', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'recovery',
          token_hash: 'hash_reset',
        },
      })
    );

    expect(res.status).toBe(200);
    const url = callbackUrl(sentCalls()[0].text);
    expect(url.searchParams.get('token_hash')).toBe('hash_reset');
    expect(url.searchParams.get('type')).toBe('recovery');
    expect(url.searchParams.get('next')).toBe('/reset-password');
  });

  it('reauthentication → manda el código y ningún link', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'reauthentication',
          token: '654321',
        },
      })
    );

    expect(res.status).toBe(200);
    const sent = sentCalls()[0];
    expect(sent.subject).toBe('Tu código de verificación de Chatteo');
    expect(sent.text).toContain('654321');
    expect(sent.html).toContain('654321');
    expect(sent.text).not.toContain('/auth/callback');
    expect(sent.html).not.toContain('/auth/callback');
  });

  it('redirect_to same-origin con ruta → se usa como next', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_invite',
          redirect_to: `${SITE_URL}/join/tok_abc`,
        },
      })
    );

    expect(res.status).toBe(200);
    const url = callbackUrl(sentCalls()[0].text);
    expect(url.searchParams.get('next')).toBe('/join/tok_abc');
  });

  it('redirect_to hacia /auth/callback?next=… → conserva el next interno', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_invite',
          redirect_to: `${SITE_URL}/auth/callback?next=${encodeURIComponent(
            '/join/tok_callback'
          )}`,
        },
      })
    );

    expect(res.status).toBe(200);
    const url = callbackUrl(sentCalls()[0].text);
    expect(url.searchParams.get('next')).toBe('/join/tok_callback');
  });

  it('redirect_to externo → ignora el origen y usa el default del flujo', async () => {
    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_invite',
          redirect_to: 'https://evil.example/phish',
        },
      })
    );

    expect(res.status).toBe(200);
    const url = callbackUrl(sentCalls()[0].text);
    expect(url.searchParams.get('next')).toBe('/onboarding');
  });
});

describe('POST /api/auth/send-email — email change', () => {
  it('con token_hash_new → 2 envíos: actual (email_change_current) y nuevo (email_change)', async () => {
    const res = await POST(
      makeRequest({
        user: {
          email: 'old@example.com',
          new_email: 'new@example.com',
        },
        email_data: {
          email_action_type: 'email_change',
          token_hash: 'hash_old',
          token_hash_new: 'hash_new',
        },
      })
    );

    expect(res.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(2);
    const [current, next] = sentCalls();

    expect(current.to).toEqual(['old@example.com']);
    expect(current.subject).toBe(
      'Se pidió cambiar el correo de tu cuenta en Chatteo'
    );
    const currentUrl = callbackUrl(current.text);
    expect(currentUrl.searchParams.get('token_hash')).toBe('hash_old');
    expect(currentUrl.searchParams.get('type')).toBe('email_change');
    expect(currentUrl.searchParams.get('next')).toBe('/settings');

    expect(next.to).toEqual(['new@example.com']);
    expect(next.subject).toBe('Confirma tu nuevo correo en Chatteo');
    const nextUrl = callbackUrl(next.text);
    expect(nextUrl.searchParams.get('token_hash')).toBe('hash_new');
    expect(nextUrl.searchParams.get('type')).toBe('email_change');
    expect(nextUrl.searchParams.get('next')).toBe('/settings');
  });

  it('sin token_hash_new (Secure Email Change OFF) → 1 envío al nuevo con token_hash', async () => {
    const res = await POST(
      makeRequest({
        user: {
          email: 'old@example.com',
          new_email: 'new@example.com',
        },
        email_data: {
          email_action_type: 'email_change',
          token_hash: 'hash_single',
        },
      })
    );

    expect(res.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const sent = sentCalls()[0];
    expect(sent.to).toEqual(['new@example.com']);
    expect(sent.subject).toBe('Confirma tu nuevo correo en Chatteo');
    const url = callbackUrl(sent.text);
    expect(url.searchParams.get('token_hash')).toBe('hash_single');
    expect(url.searchParams.get('type')).toBe('email_change');
    expect(url.searchParams.get('next')).toBe('/settings');
  });
});

describe('POST /api/auth/send-email — metadata y errores de Resend', () => {
  it('name/locale de user_metadata aparecen en el correo', async () => {
    const res = await POST(
      makeRequest({
        user: {
          email: 'ana@example.com',
          user_metadata: { locale: 'en', full_name: '  Ana  ' },
        },
        email_data: { email_action_type: 'signup', token_hash: 'hash_en' },
      })
    );

    expect(res.status).toBe(200);
    const sent = sentCalls()[0];
    expect(sent.subject).toBe('Confirm your email on Chatteo');
    expect(sent.text).toContain('Hi, Ana:');
    expect(sent.html).toContain('Ana');
  });

  it('Resend devuelve { error } → 500', async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'boom', name: 'application_error' },
    });

    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: { email_action_type: 'signup', token_hash: 'hash_err' },
      })
    );

    expect(res.status).toBe(500);
  });

  it('Resend lanza → 500', async () => {
    sendMock.mockRejectedValueOnce(new Error('network down'));

    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: { email_action_type: 'signup', token_hash: 'hash_throw' },
      })
    );

    expect(res.status).toBe(500);
  });
});

describe('POST /api/auth/send-email — delivery mode', () => {
  function infoLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls.map((call) => call.map(String).join(' '));
  }

  it('EMAIL_DELIVERY=console → 200, no llama a Resend y loguea el link', async () => {
    vi.stubEnv('EMAIL_DELIVERY', 'console');
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation(() => undefined);

    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_console',
        },
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(sendMock).not.toHaveBeenCalled();

    const lines = infoLines(infoSpy);
    expect(
      lines.some(
        (line) =>
          line.includes('[email:console] signup') &&
          line.includes('ana@example.com')
      )
    ).toBe(true);
    expect(
      lines.some((line) =>
        line.includes(
          'https://app.chatteo.co/auth/callback?token_hash=hash_console&type=signup&next=%2Fonboarding'
        )
      )
    ).toBe(true);
  });

  it('EMAIL_DELIVERY=console en producción → 500 y no llama a Resend', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('EMAIL_DELIVERY', 'console');
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);

    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_prod_console',
        },
      })
    );

    expect(res.status).toBe(500);
    expect(sendMock).not.toHaveBeenCalled();
    expect(
      infoLines(warnSpy).some((line) =>
        line.includes('console delivery is disabled in production')
      )
    ).toBe(true);
  });

  it('EMAIL_DELIVERY desconocido → 500 y no llama a Resend', async () => {
    vi.stubEnv('EMAIL_DELIVERY', 'smtp');

    const res = await POST(
      makeRequest({
        user: { email: 'ana@example.com' },
        email_data: {
          email_action_type: 'signup',
          token_hash: 'hash_unknown',
        },
      })
    );

    expect(res.status).toBe(500);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('development sin RESEND_API_KEY ni EMAIL_DELIVERY → console con origen local', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('EMAIL_DELIVERY', '');
    vi.stubEnv('RESEND_API_KEY', '');
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation(() => undefined);

    const res = await POST(
      makeRequest(
        {
          user: { email: 'ana@example.com' },
          email_data: {
            email_action_type: 'signup',
            token_hash: 'hash_dev',
          },
        },
        { url: 'http://localhost:3000/api/auth/send-email' }
      )
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(sendMock).not.toHaveBeenCalled();

    const lines = infoLines(infoSpy);
    expect(
      lines.some((line) =>
        line.includes(
          'http://localhost:3000/auth/callback?token_hash=hash_dev&type=signup&next=%2Fonboarding'
        )
      )
    ).toBe(true);
  });
});
