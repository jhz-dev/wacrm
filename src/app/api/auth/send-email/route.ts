// ============================================================
// POST /api/auth/send-email — Supabase Send Email Hook.
//
// Supabase Auth delega el envío de todos sus correos (signup,
// recovery, invite, magiclink, email_change, reauthentication) a este
// endpoint en vez de usar sus templates. Acá:
//   1. Se verifica la firma Standard Webhooks (fail-closed: sin
//      secreto o firma inválida → 401, sin enviar nada).
//   2. Se valida el tipo de acción (allowlist) y se arman los links
//      hacia nuestro /auth/callback con token_hash + type + next.
//   3. Se renderizan las plantillas de @chatteo/emails con el locale
//      del usuario (user_metadata.locale) y se envían por Resend.
//
// Email change con Secure Email Change ON manda DOS correos: uno al
// correo actual (email_change_current, con token_hash) y otro al
// nuevo (email_change, con token_hash_new). Con la opción OFF hay un
// solo correo al nuevo con token_hash.
//
// Nunca se loguea el payload ni tokens en producción: solo tipo de acción
// y ok/fail. En desarrollo, EMAIL_DELIVERY=console imprime el link/código
// en la consola del dev server (refused in production) y no llama a Resend.
// ============================================================

import { renderAuthEmail } from '@chatteo/emails';
import { NextResponse } from 'next/server';
import { Resend } from 'resend';
import { Webhook } from 'standardwebhooks';

import {
  InvalidEmailHookPayloadError,
  isEmailActionType,
  parseHookSecret,
  resolveEmailJobs,
  type SendEmailHookPayload,
} from '@/lib/auth/send-email-hook';
import { resolveSiteUrl } from '@/lib/site-url';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FROM = 'Chatteo <auth@chatteo.co>';

type EmailDeliveryMode = 'resend' | 'console';

function resolveDeliveryMode(): EmailDeliveryMode | null {
  const configured = process.env.EMAIL_DELIVERY?.trim();
  if (!configured) {
    if (
      process.env.NODE_ENV === 'development' &&
      !process.env.RESEND_API_KEY?.trim()
    ) {
      return 'console';
    }
    return 'resend';
  }
  if (configured === 'resend' || configured === 'console') {
    return configured;
  }
  return null;
}

function isChatteoHost(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'chatteo.co' || host.endsWith('.chatteo.co');
  } catch {
    return false;
  }
}

function resolveEmailSiteUrl(request: Request): string | null {
  const configured = resolveSiteUrl();
  if (
    process.env.NODE_ENV === 'development' &&
    (!configured || isChatteoHost(configured))
  ) {
    return new URL(request.url).origin;
  }
  return configured;
}

function logResult(action: string, ok: boolean): void {
  const line = `[POST /api/auth/send-email] action=${action} ${ok ? 'ok' : 'fail'}`;
  if (ok) console.info(line);
  else console.warn(line);
}

export async function POST(request: Request) {
  const payload = await request.text();
  const headers = Object.fromEntries(request.headers);

  const secret = parseHookSecret(process.env.SEND_EMAIL_HOOK_SECRET);
  if (!secret) {
    logResult('unknown', false);
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const webhook = new Webhook(secret);
    webhook.verify(payload, headers);
  } catch {
    logResult('unknown', false);
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: SendEmailHookPayload;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Not an object');
    }
    body = parsed as SendEmailHookPayload;
  } catch {
    logResult('unknown', false);
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  const actionType = body.email_data?.email_action_type;
  if (!isEmailActionType(actionType)) {
    logResult('unknown', false);
    return NextResponse.json(
      { error: 'Unsupported email action type' },
      { status: 400 }
    );
  }

  const deliveryMode = resolveDeliveryMode();
  if (!deliveryMode) {
    logResult(actionType, false);
    console.warn(
      '[email] invalid EMAIL_DELIVERY value; expected "console" or "resend"'
    );
    return NextResponse.json(
      { error: 'Invalid email delivery mode' },
      { status: 500 }
    );
  }
  if (deliveryMode === 'console' && process.env.NODE_ENV === 'production') {
    logResult(actionType, false);
    console.warn('[email:console] console delivery is disabled in production');
    return NextResponse.json(
      { error: 'Console email delivery is disabled in production' },
      { status: 500 }
    );
  }

  const siteUrl = resolveEmailSiteUrl(request);
  if (!siteUrl) {
    logResult(actionType, false);
    return NextResponse.json(
      { error: 'Site URL is not configured' },
      { status: 500 }
    );
  }

  let jobs;
  try {
    jobs = resolveEmailJobs(body, siteUrl);
  } catch (error) {
    logResult(actionType, false);
    if (error instanceof InvalidEmailHookPayloadError) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }
    return NextResponse.json(
      { error: 'Failed to build email' },
      { status: 500 }
    );
  }

  if (deliveryMode === 'console') {
    for (const job of jobs) {
      console.info(`[email:console] ${job.type} → ${job.to}`);
      console.info(job.url ? `  ${job.url}` : `  code: ${job.code ?? ''}`);
    }
    logResult(actionType, true);
    return NextResponse.json({}, { status: 200 });
  }

  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    for (const job of jobs) {
      const rendered = await renderAuthEmail({
        type: job.type,
        locale: job.locale,
        name: job.name,
        url: job.url,
        code: job.code,
      });
      const { error } = await resend.emails.send({
        from: FROM,
        to: [job.to],
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      });
      if (error) {
        throw new Error('Resend send failed');
      }
    }
  } catch {
    logResult(actionType, false);
    return NextResponse.json(
      { error: 'Failed to send email' },
      { status: 500 }
    );
  }

  logResult(actionType, true);
  return NextResponse.json({}, { status: 200 });
}
