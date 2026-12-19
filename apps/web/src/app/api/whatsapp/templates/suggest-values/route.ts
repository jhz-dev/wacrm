// ============================================================
// POST /api/whatsapp/templates/suggest-values — editable template
// variable suggestions from the conversation context (agent+).
//
// Deterministic mapping only: order_ready {{1}} = contact.name,
// {{2}} = validated order summary (cached extraction or on-demand
// AI extraction when the cache is missing/stale). Other templates
// return blank suggestions without calling AI (never invent values).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import {
  ORDER_CONTEXT_VERSION,
  extractOrderContextWithAi,
  latestConversationMessageId,
  sanitizeOrderSummary,
  type OrderContext,
} from '@/lib/ai/conversation-context';
import { logAiUsage } from '@/lib/ai/usage';
import { collectVariableSlots } from '@/lib/whatsapp/template-slots';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');
const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

function sanitizeContactName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function asCachedContext(value: unknown): OrderContext | null {
  if (!value || typeof value !== 'object') return null;
  const ctx = value as Partial<OrderContext>;
  if (ctx.version !== ORDER_CONTEXT_VERSION) return null;
  return {
    version: ORDER_CONTEXT_VERSION,
    summary: typeof ctx.summary === 'string' ? ctx.summary : null,
    amountMinor: typeof ctx.amountMinor === 'number' ? ctx.amountMinor : null,
    expectedOrderDate:
      typeof ctx.expectedOrderDate === 'string' ? ctx.expectedOrderDate : null,
    evidence: {
      summaryMessageIds: Array.isArray(ctx.evidence?.summaryMessageIds)
        ? ctx.evidence!.summaryMessageIds
        : [],
      amountMessageIds: Array.isArray(ctx.evidence?.amountMessageIds)
        ? ctx.evidence!.amountMessageIds
        : [],
      dateMessageIds: Array.isArray(ctx.evidence?.dateMessageIds)
        ? ctx.evidence!.dateMessageIds
        : [],
    },
  };
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const userLimit = checkRateLimit(`template-suggest:${userId}`, RATE_LIMITS.aiDraft);
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `template-suggest-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const body = await request.json().catch(() => null);
    const conversationId =
      body && typeof body.conversation_id === 'string' ? body.conversation_id : '';
    const templateId =
      body && typeof body.template_id === 'string' ? body.template_id : '';
    if (!isUuid(conversationId) || !isUuid(templateId)) {
      return NextResponse.json(
        { error: t('common.invalidRequestBody') },
        { status: 400 },
      );
    }

    // RLS scopes both reads to the caller's account (cross-tenant => 404).
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select(
        'id, contact_id, ai_order_context, ai_order_context_message_id, ai_order_context_version',
      )
      .eq('id', conversationId)
      .maybeSingle();
    if (convErr) {
      console.error('[templates/suggest-values] conversation lookup failed:', convErr.code ?? 'error');
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 });
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 });
    }

    const { data: template, error: tplErr } = await supabase
      .from('message_templates')
      .select('id, name, status, body_text, header_type, header_content, buttons')
      .eq('id', templateId)
      .eq('status', 'APPROVED')
      .maybeSingle();
    if (tplErr) {
      console.error('[templates/suggest-values] template lookup failed:', tplErr.code ?? 'error');
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
    }
    if (!template) {
      return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
    }

    const slots = collectVariableSlots(template);
    const bodyValues = slots.bodyVars.map(() => '');
    const isOrderReady = template.name === 'order_ready';
    const needsOrder =
      (isOrderReady && slots.bodyVars.includes('2')) ||
      slots.bodyVars.some((k) =>
        /^(order_?summary|pedido|resumen_pedido)$/i.test(k),
      );

    let contactName = '';
    if (conversation.contact_id) {
      const { data: contact } = await supabase
        .from('contacts')
        .select('name')
        .eq('id', conversation.contact_id)
        .maybeSingle();
      contactName = sanitizeContactName(contact?.name);
    }

    let summary: string | null = null;
    let cached = false;
    let reason: string | undefined;
    if (needsOrder) {
      const cachedCtx = asCachedContext(conversation.ai_order_context);
      const latestId = await latestConversationMessageId(supabase, conversationId);
      const fresh =
        latestId !== null &&
        conversation.ai_order_context_message_id === latestId &&
        Number(conversation.ai_order_context_version ?? 0) === ORDER_CONTEXT_VERSION;
      if (fresh) {
        cached = true;
        summary = cachedCtx?.summary
          ? sanitizeOrderSummary(cachedCtx.summary) || null
          : null;
        if (!summary) reason = 'no_order_context';
      } else {
        const config = await loadAiConfig(supabase, accountId).catch(() => null);
        if (!config) {
          reason = 'ai_unavailable';
        } else {
          let accountCurrency: string | null = null;
          try {
            const { data: acct } = await supabase
              .from('accounts')
              .select('default_currency')
              .eq('id', accountId)
              .maybeSingle();
            if (acct && typeof acct.default_currency === 'string') {
              accountCurrency = acct.default_currency;
            }
          } catch {
            accountCurrency = null;
          }
          const { context, usage } = await extractOrderContextWithAi({
            db: supabase,
            conversationId,
            config,
            currency: accountCurrency,
          });
          if (usage) {
            try {
              void logAiUsage(supabaseAdmin(), {
                accountId,
                conversationId,
                mode: 'template_prefill',
                provider: usage.providerUsed ?? config.provider,
                model: usage.modelUsed ?? config.model,
                usage: usage.usage ?? null,
                source: usage.sourceUsed ?? config.source ?? 'byok',
                providerUsed:
                  usage.providerNameUsed ?? config.providerName ?? config.provider,
                fallbackUsed: usage.fallbackUsed === true,
              });
            } catch (logErr) {
              console.error('[templates/suggest-values] usage log skipped:', logErr);
            }
          }
          if (latestId) {
            try {
              await supabaseAdmin()
                .from('conversations')
                .update({
                  ai_order_context: context,
                  ai_order_context_message_id: latestId,
                  ai_order_context_at: new Date().toISOString(),
                  ai_order_context_version: ORDER_CONTEXT_VERSION,
                })
                .eq('id', conversationId)
                .eq('account_id', accountId);
            } catch {
              // Best-effort cache: never fail the suggestion response.
            }
          }
          summary = context?.summary
            ? sanitizeOrderSummary(context.summary) || null
            : null;
          if (!summary) reason = 'no_order_context';
        }
      }
    }

    let hasSuggestions = false;
    slots.bodyVars.forEach((key, i) => {
      let value = '';
      if (isOrderReady) {
        if (key === '1') value = contactName;
        else if (key === '2') value = summary ?? '';
      } else {
        if (/^(customer_?name|name|nombre|cliente|contact_?name)$/i.test(key)) {
          value = contactName;
        } else if (/^(order_?summary|pedido|resumen_pedido)$/i.test(key)) {
          value = summary ?? '';
        }
      }
      if (value) {
        bodyValues[i] = value;
        hasSuggestions = true;
      }
    });

    return NextResponse.json({
      values: {
        body: bodyValues,
        headerText: '',
        buttonParams: {},
      },
      hasSuggestions,
      cached,
      ...(reason ? { reason } : {}),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
