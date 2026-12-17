/**
 * Shared server-side template submission engine.
 *
 * Extracted from POST /api/whatsapp/templates/submit so the onboarding
 * bulk route reuses the exact same validation, dry-run, Meta call,
 * draft update and status normalization. The engine persists failures
 * (DRAFT + submission_error) and reports discriminated results; the
 * route/controller maps them to HTTP responses.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { NextResponse } from 'next/server';

import { getT } from '@/lib/i18n/translate';
import { submitMessageTemplate } from '@/lib/whatsapp/meta-api';
import { ensureMediaHeaderHandle } from '@/lib/whatsapp/template-header-handle';
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components';
import {
  isTemplatesDryRun,
  loadWabaCredentials,
  templatePayloadColumns,
} from '@/lib/whatsapp/template-route-helpers';
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize';
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators';

const t = getT('Api');

export interface WabaCredentials {
  wabaId: string;
  accessToken: string;
}

export interface ExistingTemplate {
  id: string;
  status: string | null;
  meta_template_id: string | null;
}

export type SubmitTemplatePayloadResult =
  | {
      kind: 'submitted';
      template: Record<string, unknown>;
      dryRun: boolean;
    }
  | { kind: 'already_exists'; template: ExistingTemplate }
  | { kind: 'validation_error'; message: string }
  | { kind: 'lookup_error'; message: string }
  | {
      kind: 'credentials_error';
      reason: 'not_configured' | 'waba_missing';
      response: NextResponse;
    }
  | { kind: 'header_error'; message: string }
  | {
      kind: 'meta_error';
      message: string;
      rawMessage: string;
      rateLimited: boolean;
    }
  | { kind: 'save_error'; message: string; metaTemplateId: string };

export interface SubmitTemplatePayloadArgs {
  supabase: SupabaseClient;
  accountId: string;
  userId: string;
  payload: TemplatePayload;
  /** Preloaded WABA credentials (bulk route loads once per batch). */
  credentials?: WabaCredentials;
  /** Explicit dry-run override; defaults to WHATSAPP_TEMPLATES_DRY_RUN. */
  dryRun?: boolean;
}

function buildTemplateRow(
  accountId: string,
  payload: TemplatePayload,
  extras: {
    status: 'DRAFT' | string;
    metaTemplateId: string | null;
    submissionError: string | null;
  },
) {
  return {
    // Account tenancy — required NOT NULL on message_templates as
    // of migration 017. Without this an INSERT throws on the
    // not-null constraint.
    account_id: accountId,
    name: payload.name,
    category: payload.category,
    language: payload.language,
    ...templatePayloadColumns(payload),
    status: extras.status,
    meta_template_id: extras.metaTemplateId,
    submission_error: extras.submissionError,
    // Clear stale rejection_reason whenever we re-submit; the
    // webhook will set it again if Meta still rejects.
    rejection_reason: null,
    last_submitted_at: new Date().toISOString(),
  };
}

function isUnsubmittedDraft(existing: ExistingTemplate) {
  return existing.meta_template_id === null && (existing.status ?? 'DRAFT') === 'DRAFT';
}

async function findExistingTemplate(
  supabase: SupabaseClient,
  accountId: string,
  payload: TemplatePayload,
) {
  return supabase
    .from('message_templates')
    .select('id, status, meta_template_id')
    .eq('account_id', accountId)
    .eq('name', payload.name)
    .eq('language', payload.language)
    .maybeSingle<ExistingTemplate>();
}

async function saveTemplateRow(
  supabase: SupabaseClient,
  existingDraftId: string | null,
  userId: string,
  row: ReturnType<typeof buildTemplateRow>,
): Promise<{
  data: Record<string, unknown> | null;
  error: { message: string } | null;
}> {
  if (existingDraftId) {
    const res = await supabase
      .from('message_templates')
      .update(row)
      .eq('id', existingDraftId)
      .eq('account_id', row.account_id)
      .is('meta_template_id', null)
      .select()
      .single();
    return {
      data: (res.data as Record<string, unknown> | null) ?? null,
      error: res.error ?? null,
    };
  }
  const res = await supabase
    .from('message_templates')
    .insert({ ...row, user_id: userId })
    .select()
    .single();
  return {
    data: (res.data as Record<string, unknown> | null) ?? null,
    error: res.error ?? null,
  };
}

/**
 * Validate and submit one template payload to Meta (or dry-run), then
 * persist/update the local message_templates row.
 */
export async function submitTemplatePayload(
  args: SubmitTemplatePayloadArgs,
): Promise<SubmitTemplatePayloadResult> {
  const { supabase, accountId, userId, payload } = args;

  if (payload.category === 'Authentication') {
    return { kind: 'validation_error', message: t('templates.authNotSupported') };
  }

  try {
    validateTemplatePayload(payload);
  } catch (e) {
    return {
      kind: 'validation_error',
      message: e instanceof Error ? e.message : t('templates.validationFailed'),
    };
  }

  const { data: existing, error: existingErr } = await findExistingTemplate(
    supabase,
    accountId,
    payload,
  );
  if (existingErr) {
    return { kind: 'lookup_error', message: t('templates.submitFailed') };
  }
  if (existing && !isUnsubmittedDraft(existing)) {
    return { kind: 'already_exists', template: existing };
  }
  const existingDraftId = existing?.id ?? null;

  const dryRun = args.dryRun ?? isTemplatesDryRun();

  let metaTemplateId: string;
  let metaStatus: string;

  if (dryRun) {
    metaTemplateId = `dry-run-${crypto.randomUUID()}`;
    metaStatus = 'PENDING';
  } else {
    let creds: WabaCredentials;
    if (args.credentials) {
      creds = args.credentials;
    } else {
      const loaded = await loadWabaCredentials(supabase, accountId);
      if (!loaded.ok) {
        return {
          kind: 'credentials_error',
          reason: loaded.reason,
          response: loaded.response,
        };
      }
      creds = loaded;
    }
    const { wabaId, accessToken } = creds;

    // Media headers (image/video/document) need a Resumable-Upload
    // handle (Meta rejects a plain URL at creation). Derive it from
    // header_media_url before building the payload. Surfaces an
    // actionable error (missing META_APP_ID, unreachable URL, wrong
    // type/size). No-op for text-only templates.
    try {
      await ensureMediaHeaderHandle(payload, accessToken, accountId);
    } catch (e) {
      return {
        kind: 'header_error',
        message: e instanceof Error ? e.message : t('templates.headerUploadFailed'),
      };
    }

    const metaPayload = buildMetaTemplatePayload(payload);
    try {
      const meta = await submitMessageTemplate({
        wabaId,
        accessToken,
        payload: metaPayload,
      });
      metaTemplateId = meta.id;
      metaStatus = meta.status;
    } catch (e) {
      const message = e instanceof Error ? e.message : t('templates.metaSubmitFailed');
      // Persist the failure so the user can retry; row stays DRAFT
      // until they fix and re-submit.
      await saveTemplateRow(
        supabase,
        existingDraftId,
        userId,
        buildTemplateRow(accountId, payload, {
          status: 'DRAFT',
          metaTemplateId: null,
          submissionError: message,
        }),
      );
      const isRateLimit = /\b429\b/.test(message);
      return {
        kind: 'meta_error',
        message: isRateLimit ? t('templates.rateLimit') : message,
        rawMessage: message,
        rateLimited: isRateLimit,
      };
    }
  }

  const { data: row, error: saveErr } = await saveTemplateRow(
    supabase,
    existingDraftId,
    userId,
    buildTemplateRow(accountId, payload, {
      status: normalizeStatus(metaStatus),
      metaTemplateId,
      submissionError: null,
    }),
  );

  if (saveErr) {
    // The submit succeeded on Meta's side but we failed to persist
    // locally. That's a data-drift state — surface the meta_template_id
    // so the user can recover via "Sync from Meta".
    return {
      kind: 'save_error',
      message: saveErr.message,
      metaTemplateId,
    };
  }

  return {
    kind: 'submitted',
    template: row ?? {},
    dryRun,
  };
}
