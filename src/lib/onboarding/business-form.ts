// ============================================================
// Onboarding "tu negocio" — lógica de formulario y submit (S4b).
//
// Client-safe y sin React: el formulario del wizard la usa para
// armar/validar el payload y hablar con POST /api/onboarding/business.
// Tests en node con `fetchImpl` inyectado.
// ============================================================

import {
  AI_MAX_PER_CONVERSATION_MAX,
  AI_MAX_PER_CONVERSATION_MIN,
  BUSINESS_ANSWER_MAX,
  BUSINESS_DESCRIPTION_MAX,
  BUSINESS_FAQ_MAX_ITEMS,
  BUSINESS_PROFILE_STRING_KEYS,
  isValidBusinessWebsiteUrl,
  type BusinessInput,
  type BusinessProfile,
} from './business';
import {
  normalizeOnboardingState,
  type OnboardingState,
} from './state';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface BusinessFormState {
  description: string;
  websiteUrl: string;
  whatYouSell: string;
  prices: string;
  hours: string;
  shipping: string;
  policies: string;
  faq: string[];
  /** Override Business (input como texto; vacío = no se envía). */
  aiMaxPerConversation: string;
}

export function emptyBusinessForm(): BusinessFormState {
  return {
    description: '',
    websiteUrl: '',
    whatYouSell: '',
    prices: '',
    hours: '',
    shipping: '',
    policies: '',
    faq: [],
    aiMaxPerConversation: '',
  };
}

/** Prellena el formulario desde el estado persistido (si existe). */
export function businessFormFromState(
  description?: string,
  profile?: BusinessProfile,
  websiteUrl?: string,
): BusinessFormState {
  const base = emptyBusinessForm();
  return {
    ...base,
    description: description ?? '',
    websiteUrl: websiteUrl ?? '',
    whatYouSell: profile?.whatYouSell ?? '',
    prices: profile?.prices ?? '',
    hours: profile?.hours ?? '',
    shipping: profile?.shipping ?? '',
    policies: profile?.policies ?? '',
    faq: profile?.faq ? [...profile.faq] : [],
  };
}

export type BusinessFormErrorCode =
  | 'empty'
  | 'description_too_long'
  | 'answer_too_long'
  | 'faq_too_many'
  | 'invalid_website_url'
  | 'invalid_ai_max_per_conversation';

export type BuildBusinessPayloadResult =
  | { ok: true; payload: BusinessInput }
  | { ok: false; code: BusinessFormErrorCode; max?: number };

/**
 * Valida y normaliza el formulario (trim, vacíos omitidos) al body de
 * POST /api/onboarding/business. Mismas reglas que lib/onboarding/
 * business.ts: descripción ≤4000, respuestas/FAQs ≤500, ≤6 FAQs.
 */
export function buildBusinessPayload(
  form: BusinessFormState,
  knowledgeDocIds: string[] = [],
): BuildBusinessPayloadResult {
  const description = form.description.trim();
  if (description.length > BUSINESS_DESCRIPTION_MAX) {
    return {
      ok: false,
      code: 'description_too_long',
      max: BUSINESS_DESCRIPTION_MAX,
    };
  }

  const websiteUrl = form.websiteUrl.trim();
  if (websiteUrl && !isValidBusinessWebsiteUrl(websiteUrl)) {
    return { ok: false, code: 'invalid_website_url' };
  }

  const profile: BusinessProfile = {};
  for (const key of BUSINESS_PROFILE_STRING_KEYS) {
    const answer = form[key].trim();
    if (answer.length > BUSINESS_ANSWER_MAX) {
      return { ok: false, code: 'answer_too_long', max: BUSINESS_ANSWER_MAX };
    }
    if (answer) profile[key] = answer;
  }

  const faq: string[] = [];
  for (const item of form.faq) {
    const answer = item.trim();
    if (!answer) continue;
    if (answer.length > BUSINESS_ANSWER_MAX) {
      return { ok: false, code: 'answer_too_long', max: BUSINESS_ANSWER_MAX };
    }
    faq.push(answer);
  }
  if (faq.length > BUSINESS_FAQ_MAX_ITEMS) {
    return { ok: false, code: 'faq_too_many', max: BUSINESS_FAQ_MAX_ITEMS };
  }
  if (faq.length > 0) profile.faq = faq;

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of knowledgeDocIds) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  const rawAiMax = form.aiMaxPerConversation.trim();
  let aiMaxPerConversation: number | undefined;
  if (rawAiMax) {
    if (!/^\d+$/.test(rawAiMax)) {
      return { ok: false, code: 'invalid_ai_max_per_conversation' };
    }
    const parsed = Number(rawAiMax);
    if (
      !Number.isInteger(parsed) ||
      parsed < AI_MAX_PER_CONVERSATION_MIN ||
      parsed > AI_MAX_PER_CONVERSATION_MAX
    ) {
      return { ok: false, code: 'invalid_ai_max_per_conversation' };
    }
    aiMaxPerConversation = parsed;
  }

  if (
    !description &&
    !websiteUrl &&
    Object.keys(profile).length === 0 &&
    ids.length === 0
  ) {
    return { ok: false, code: 'empty' };
  }

  const payload: BusinessInput = {};
  if (description) payload.businessDescription = description;
  if (Object.keys(profile).length > 0) payload.businessProfile = profile;
  if (websiteUrl) payload.websiteUrl = websiteUrl;
  if (ids.length > 0) payload.knowledgeDocIds = ids;
  if (aiMaxPerConversation !== undefined) {
    payload.aiMaxPerConversation = aiMaxPerConversation;
  }
  return { ok: true, payload };
}

export interface BusinessSubmitDocument {
  id: string;
  title?: string;
  source?: string;
  status?: string;
}

export type BusinessSubmitResult =
  | {
      ok: true;
      state?: OnboardingState;
      documents: BusinessSubmitDocument[];
      attachedDocumentIds: string[];
      keywordOnly: boolean;
      errors: string[];
    }
  | { ok: false; error?: string; errors: string[] };

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function parseDocuments(value: unknown): BusinessSubmitDocument[] {
  if (!Array.isArray(value)) return [];
  const docs: BusinessSubmitDocument[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== 'string') continue;
    docs.push({
      id: item.id,
      title: typeof item.title === 'string' ? item.title : undefined,
      source: typeof item.source === 'string' ? item.source : undefined,
      status: typeof item.status === 'string' ? item.status : undefined,
    });
  }
  return docs;
}

/** POST /api/onboarding/business — nunca lanza; errores en el resultado. */
export async function submitBusinessKnowledge(
  payload: BusinessInput,
  fetchImpl: typeof fetch = fetch,
): Promise<BusinessSubmitResult> {
  let res: Response;
  try {
    res = await fetchImpl('/api/onboarding/business', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, errors: [] };
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const rec = isRecord(body) ? body : {};

  if (!res.ok) {
    return {
      ok: false,
      error: typeof rec.error === 'string' ? rec.error : undefined,
      errors: stringArray(rec.errors),
    };
  }

  return {
    ok: true,
    state:
      rec.state !== undefined
        ? normalizeOnboardingState(rec.state)
        : undefined,
    documents: parseDocuments(rec.documents),
    attachedDocumentIds: stringArray(rec.attached_document_ids),
    keywordOnly: rec.keyword_only === true,
    errors: stringArray(rec.errors),
  };
}
