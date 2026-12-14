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
// Nunca se loguea el payload ni tokens: solo tipo de acción y ok/fail.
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
  resolvePayloadSiteUrl,
  type SendEmailHookPayload,
} from '@/lib/auth/send-email-hook';
import { resolveSiteUrl } from '@/lib/site-url';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FROM = 'Chatteo <auth@chatteo.co>';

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

  // Prefer the app origin from the signed payload's redirect_to
  // (emailRedirectTo sent by the app = https://app.chatteo.co). The env
  // fallback (NEXT_PUBLIC_SITE_URL) can point at the marketing domain,
  // where /auth/callback does not exist.
  const siteUrl = resolvePayloadSiteUrl(body) ?? resolveSiteUrl();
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
