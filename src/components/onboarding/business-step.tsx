'use client';

// ============================================================
// Paso "Tu negocio" del wizard de onboarding (S4b).
//
// Captura descripción libre (≤4000), Q&A guiada (≤500 c/u), hasta 6
// FAQs y archivos (PDF/TXT/MD ≤2 MB, máx 6) vía /api/ai/knowledge/
// upload. Al guardar hace POST /api/onboarding/business; el servidor
// crea los documentos (precios/archivos quedan needs_review) y
// persiste onboarding_state. El paso es opcional: el wizard expone
// "Omitir por ahora".
// ============================================================

import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { KnowledgeUploader } from '@/components/ai/knowledge-uploader';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  AI_MAX_PER_CONVERSATION_DEFAULT,
  AI_MAX_PER_CONVERSATION_MAX,
  AI_MAX_PER_CONVERSATION_MIN,
  BUSINESS_ANSWER_MAX,
  BUSINESS_DESCRIPTION_MAX,
  BUSINESS_FAQ_MAX_ITEMS,
  BUSINESS_PROFILE_STRING_KEYS,
  BUSINESS_WEBSITE_URL_MAX,
  KNOWLEDGE_UPLOAD_MAX_FILES,
  type BusinessProfile,
  type BusinessProfileStringKey,
} from '@/lib/onboarding/business';
import {
  buildBusinessPayload,
  businessFormFromState,
  submitBusinessKnowledge,
  type BusinessFormErrorCode,
} from '@/lib/onboarding/business-form';
import type { OnboardingState } from '@/lib/onboarding/state';

const FORM_ERROR_KEY: Record<BusinessFormErrorCode, string> = {
  empty: 'formErrors.empty',
  description_too_long: 'formErrors.descriptionTooLong',
  answer_too_long: 'formErrors.answerTooLong',
  faq_too_many: 'formErrors.faqTooMany',
  invalid_website_url: 'formErrors.invalidWebsiteUrl',
  invalid_ai_max_per_conversation: 'formErrors.invalidAiMaxPerConversation',
};

export interface BusinessStepProps {
  initialDescription?: string;
  initialProfile?: BusinessProfile;
  initialWebsiteUrl?: string;
  /** Business + enforcement ON: muestra el campo 1..50 de respuestas por conversación. */
  showPerConversation?: boolean;
  planMaxPerConversation?: number;
  initialMaxPerConversation?: number;
  onCompleted?: (state: OnboardingState | undefined) => void;
}

export function BusinessStep({
  initialDescription,
  initialProfile,
  initialWebsiteUrl,
  showPerConversation = false,
  planMaxPerConversation = AI_MAX_PER_CONVERSATION_DEFAULT,
  initialMaxPerConversation,
  onCompleted,
}: BusinessStepProps) {
  const t = useTranslations('Onboarding.steps.business');
  const [form, setForm] = useState(() => {
    const base = businessFormFromState(
      initialDescription,
      initialProfile,
      initialWebsiteUrl,
    );
    if (!showPerConversation) return base;
    return {
      ...base,
      aiMaxPerConversation: String(
        initialMaxPerConversation ??
          planMaxPerConversation ??
          AI_MAX_PER_CONVERSATION_DEFAULT,
      ),
    };
  });
  const [uploadedIds, setUploadedIds] = useState<string[]>([]);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setField = (
    key:
      | 'description'
      | 'websiteUrl'
      | 'aiMaxPerConversation'
      | BusinessProfileStringKey,
    value: string,
  ) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const setFaq = (index: number, value: string) => {
    setForm((prev) => ({
      ...prev,
      faq: prev.faq.map((item, i) => (i === index ? value : item)),
    }));
  };

  const addFaq = () => {
    setForm((prev) =>
      prev.faq.length >= BUSINESS_FAQ_MAX_ITEMS
        ? prev
        : { ...prev, faq: [...prev.faq, ''] },
    );
  };

  const removeFaq = (index: number) => {
    setForm((prev) => ({
      ...prev,
      faq: prev.faq.filter((_, i) => i !== index),
    }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (showPerConversation && !form.aiMaxPerConversation.trim()) {
      setError(t('formErrors.invalidAiMaxPerConversation'));
      return;
    }
    const built = buildBusinessPayload(form, uploadedIds);
    if (!built.ok) {
      setError(
        t(
          FORM_ERROR_KEY[built.code],
          built.max !== undefined ? { max: built.max } : undefined,
        ),
      );
      return;
    }

    setSubmitting(true);
    const result = await submitBusinessKnowledge(built.payload);
    setSubmitting(false);

    if (!result.ok) {
      setError(result.error ?? t('saveFailed'));
      return;
    }
    if (result.errors.length > 0) {
      toast.warning(t('partialErrors', { count: result.errors.length }));
    }
    if (result.keywordOnly) {
      toast.warning(t('keywordOnlyWarning'));
    }
    onCompleted?.(result.state);
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-5">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="business-description">{t('descriptionLabel')}</Label>
          <span className="text-xs text-muted-foreground">
            {t('descriptionCounter', {
              count: form.description.length,
              max: BUSINESS_DESCRIPTION_MAX,
            })}
          </span>
        </div>
        <Textarea
          id="business-description"
          value={form.description}
          onChange={(event) => setField('description', event.target.value)}
          placeholder={t('descriptionPlaceholder')}
          maxLength={BUSINESS_DESCRIPTION_MAX}
          rows={4}
          disabled={submitting}
        />
      </div>

      {showPerConversation ? (
        <div className="space-y-1.5">
          <Label htmlFor="business-ai-max-per-conversation">
            {t('aiMaxPerConversationLabel')}
          </Label>
          <Input
            id="business-ai-max-per-conversation"
            type="number"
            min={AI_MAX_PER_CONVERSATION_MIN}
            max={AI_MAX_PER_CONVERSATION_MAX}
            inputMode="numeric"
            value={form.aiMaxPerConversation}
            onChange={(event) =>
              setField('aiMaxPerConversation', event.target.value)
            }
            placeholder={t('aiMaxPerConversationPlaceholder')}
            disabled={submitting}
            className="w-32"
          />
          <p className="text-xs text-muted-foreground">
            {t('aiMaxPerConversationHint')}
          </p>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="business-website">{t('websiteLabel')}</Label>
        <Input
          id="business-website"
          type="url"
          inputMode="url"
          value={form.websiteUrl}
          onChange={(event) => setField('websiteUrl', event.target.value)}
          placeholder={t('websitePlaceholder')}
          maxLength={BUSINESS_WEBSITE_URL_MAX}
          disabled={submitting}
        />
        <p className="text-xs text-muted-foreground">{t('websiteHint')}</p>
      </div>

      <div className="space-y-3">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('qaTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('qaHint')}</p>
        </div>
        {BUSINESS_PROFILE_STRING_KEYS.map((key) => (
          <div key={key} className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`business-${key}`}>{t(`fields.${key}.label`)}</Label>
              <span className="text-xs text-muted-foreground">
                {t('answerCounter', {
                  count: form[key].length,
                  max: BUSINESS_ANSWER_MAX,
                })}
              </span>
            </div>
            <Textarea
              id={`business-${key}`}
              value={form[key]}
              onChange={(event) => setField(key, event.target.value)}
              placeholder={t(`fields.${key}.placeholder`)}
              maxLength={BUSINESS_ANSWER_MAX}
              rows={2}
              disabled={submitting}
            />
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">{t('faqTitle')}</h3>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={addFaq}
            disabled={
              submitting || form.faq.length >= BUSINESS_FAQ_MAX_ITEMS
            }
          >
            <Plus className="h-3.5 w-3.5" />
            {t('addFaq')}
          </Button>
        </div>
        {form.faq.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('faqEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {form.faq.map((item, index) => (
              <li key={index} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`business-faq-${index}`}>
                    {t('faqLabel', { index: index + 1 })}
                  </Label>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      {t('answerCounter', {
                        count: item.length,
                        max: BUSINESS_ANSWER_MAX,
                      })}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                      onClick={() => removeFaq(index)}
                      disabled={submitting}
                      title={t('removeFaq', { index: index + 1 })}
                      aria-label={t('removeFaq', { index: index + 1 })}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                <Textarea
                  id={`business-faq-${index}`}
                  value={item}
                  onChange={(event) => setFaq(index, event.target.value)}
                  placeholder={t('faqPlaceholder')}
                  maxLength={BUSINESS_ANSWER_MAX}
                  rows={2}
                  disabled={submitting}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-2 rounded-md border border-border p-3">
        <h3 className="text-sm font-medium text-foreground">
          {t('uploadTitle')}
        </h3>
        <KnowledgeUploader
          maxFiles={KNOWLEDGE_UPLOAD_MAX_FILES}
          disabled={submitting}
          onUploaded={(doc) =>
            setUploadedIds((prev) =>
              prev.includes(doc.id) ? prev : [...prev, doc.id],
            )
          }
          onRemoved={(id) =>
            setUploadedIds((prev) => prev.filter((item) => item !== id))
          }
          onBusyChange={setUploadBusy}
        />
      </div>

      <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
        {t('needsReviewNotice')}
      </p>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex justify-end">
        <Button type="submit" disabled={submitting || uploadBusy}>
          {submitting ? t('submitting') : t('submit')}
        </Button>
      </div>
    </form>
  );
}
