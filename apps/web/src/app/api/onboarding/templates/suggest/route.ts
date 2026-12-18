import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadPlatformAiConfig } from '@/lib/ai/platform';
import {
  buildTemplateSuggestionContext,
  generateTemplateSuggestions,
  hasTemplateSuggestionContext,
  templateSuggestionSourceHash,
} from '@/lib/ai/template-suggestions';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getT } from '@/lib/i18n/translate';
import {
  normalizeOnboardingState,
  withTemplateSuggestions,
} from '@/lib/onboarding/state';
import {
  checkRateLimit,
  RATE_LIMITS,
  rateLimitResponse,
} from '@/lib/rate-limit';
import {
  localeToTemplateLanguage,
  type TemplateSuggestionItem,
  type TemplateSuggestionsResponse,
} from '@/lib/whatsapp/template-catalog';

const t = getT('Api');

async function loadReservedNames(
  admin: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  language: string,
): Promise<Set<string>> {
  const names = new Set<string>();
  try {
    const [catalogRes, templatesRes] = await Promise.all([
      admin
        .from('template_catalog')
        .select('name')
        .eq('language', language)
        .eq('is_active', true),
      admin
        .from('message_templates')
        .select('name')
        .eq('account_id', accountId)
        .eq('language', language),
    ]);
    if (catalogRes.error || templatesRes.error) {
      console.warn('[onboarding/templates/suggest] collision lookup failed');
      return names;
    }
    for (const row of catalogRes.data ?? []) {
      const name = (row as { name?: unknown }).name;
      if (typeof name === 'string') names.add(name);
    }
    for (const row of templatesRes.data ?? []) {
      const name = (row as { name?: unknown }).name;
      if (typeof name === 'string') names.add(name);
    }
  } catch {
    console.warn('[onboarding/templates/suggest] collision lookup threw');
  }
  return names;
}

/**
 * POST /api/onboarding/templates/suggest
 *
 * Generates (or returns cached) AI template suggestions grounded in the
 * account's onboarding business information. Always fails open to the
 * static starter catalog: missing AI config, no business context or
 * provider failures return 200 `{ source: 'fallback', suggestions: [] }`.
 */
export async function POST(request: Request) {
  try {
    const { userId, accountId } = await requireRole('agent');

    const limit = checkRateLimit(
      `onboarding-template-suggest:${userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const raw = (await request.json().catch(() => null)) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json(
        { error: t('common.invalidJson') },
        { status: 400 },
      );
    }
    const body = raw as { locale?: unknown; regenerate?: unknown };
    if (body.locale !== undefined && typeof body.locale !== 'string') {
      return NextResponse.json(
        { error: t('common.invalidJson') },
        { status: 400 },
      );
    }
    const locale =
      typeof body.locale === 'string' && body.locale.trim().length > 0
        ? body.locale.trim()
        : 'es';
    const language = localeToTemplateLanguage(locale);
    const regenerate = body.regenerate === true;

    const admin = supabaseAdmin();
    const { data: accountRow, error: accountErr } = await admin
      .from('accounts')
      .select('name, onboarding_state')
      .eq('id', accountId)
      .maybeSingle();
    if (accountErr) {
      console.error('[onboarding/templates/suggest] account read failed');
      return NextResponse.json(
        { error: t('common.internalServerError') },
        { status: 500 },
      );
    }
    const accountName =
      typeof (accountRow as { name?: unknown } | null)?.name === 'string'
        ? ((accountRow as { name: string }).name)
        : '';
    const state = normalizeOnboardingState(
      (accountRow as { onboarding_state?: unknown } | null)?.onboarding_state,
    );
    const context = buildTemplateSuggestionContext(accountName, state);
    if (!hasTemplateSuggestionContext(context)) {
      const response: TemplateSuggestionsResponse = {
        source: 'fallback',
        suggestions: [],
        reason: 'no_context',
      };
      return NextResponse.json(response);
    }

    const sourceHash = templateSuggestionSourceHash(context, language);
    const reserved = await loadReservedNames(admin, accountId, language);
    const filterReserved = (items: TemplateSuggestionItem[]) =>
      items.filter((item) => !reserved.has(item.name));

    const cached = state.templateSuggestions;
    if (
      !regenerate &&
      cached &&
      cached.language === language &&
      cached.sourceHash === sourceHash
    ) {
      const filtered = filterReserved(cached.items);
      if (filtered.length !== cached.items.length) {
        await admin
          .from('accounts')
          .update({
            onboarding_state: withTemplateSuggestions(state, {
              ...cached,
              items: filtered,
            }),
          })
          .eq('id', accountId);
      }
      const response: TemplateSuggestionsResponse = {
        source: 'cached',
        suggestions: filtered,
      };
      return NextResponse.json(response);
    }

    const config = loadPlatformAiConfig();
    if (!config) {
      const response: TemplateSuggestionsResponse = {
        source: 'fallback',
        suggestions: [],
        reason: 'ai_unavailable',
      };
      return NextResponse.json(response);
    }

    const generated = await generateTemplateSuggestions({
      config,
      language,
      context,
    });
    if (!generated.ok) {
      const response: TemplateSuggestionsResponse = {
        source: 'fallback',
        suggestions: [],
        reason: generated.reason,
      };
      return NextResponse.json(response);
    }

    const items = filterReserved(generated.items);
    if (items.length === 0) {
      const response: TemplateSuggestionsResponse = {
        source: 'fallback',
        suggestions: [],
        reason: 'generation_failed',
      };
      return NextResponse.json(response);
    }

    const nextState = withTemplateSuggestions(state, {
      generatedAt: new Date().toISOString(),
      language,
      sourceHash,
      items,
    });
    const { error: updateErr } = await admin
      .from('accounts')
      .update({ onboarding_state: nextState })
      .eq('id', accountId);
    if (updateErr) {
      console.warn('[onboarding/templates/suggest] state persist failed');
    }

    const response: TemplateSuggestionsResponse = {
      source: 'ai',
      suggestions: items,
    };
    return NextResponse.json(response);
  } catch (err) {
    return toErrorResponse(err);
  }
}
