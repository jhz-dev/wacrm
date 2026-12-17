'use client';

import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export interface AiPerConversationFieldProps {
  /** ai_quota_enforcement expuesto por GET /api/ai/config. */
  enforcementEnabled: boolean;
  /** Plan Business: único que puede editar el tope por cuenta. */
  isBusiness: boolean;
  planName: string | null;
  /** Límite efectivo del plan/override para el texto read-only. */
  effectiveLimit: number | null;
  planMax: number;
  businessValue: number;
  onBusinessChange: (value: number) => void;
  legacyValue: number;
  onLegacyChange: (value: number) => void;
  disabled: boolean;
  autoReplyEnabled: boolean;
}

/**
 * Opción A de Configuración:
 *  - enforcement OFF → input legacy 1..20 (comportamiento actual).
 *  - enforcement ON + Starter/Pro → texto read-only con límite y renovación.
 *  - enforcement ON + Business → input editable 1..50 (override por cuenta).
 */
export function AiPerConversationField({
  enforcementEnabled,
  isBusiness,
  planName,
  effectiveLimit,
  planMax,
  businessValue,
  onBusinessChange,
  legacyValue,
  onLegacyChange,
  disabled,
  autoReplyEnabled,
}: AiPerConversationFieldProps) {
  const t = useTranslations('Settings.aiConfig');

  if (enforcementEnabled && !isBusiness) {
    return (
      <div className="space-y-1">
        <Label>{t('maxAutoReplies')}</Label>
        <p className="text-sm text-foreground">
          {t('planPerConversationLimit', {
            plan: planName ?? '—',
            limit: effectiveLimit ?? planMax,
          })}
        </p>
        <p className="text-xs text-muted-foreground">
          {t('planPerConversationLimitDesc')}
        </p>
      </div>
    );
  }

  if (enforcementEnabled && isBusiness) {
    return (
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label htmlFor="ai-max">{t('businessPerConversationLabel')}</Label>
          <p className="text-xs text-muted-foreground">
            {t('businessPerConversationHint')}
          </p>
        </div>
        <Input
          id="ai-max"
          type="number"
          min={1}
          max={50}
          value={businessValue}
          onChange={(e) =>
            onBusinessChange(
              Math.min(50, Math.max(1, Number(e.target.value) || 1)),
            )
          }
          disabled={disabled || !autoReplyEnabled}
          className="w-20"
        />
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <Label htmlFor="ai-max">{t('maxAutoReplies')}</Label>
        <p className="text-xs text-muted-foreground">
          {t('maxAutoRepliesDesc')}
        </p>
      </div>
      <Input
        id="ai-max"
        type="number"
        min={1}
        max={20}
        value={legacyValue}
        onChange={(e) =>
          onLegacyChange(
            Math.min(20, Math.max(1, Number(e.target.value) || 1)),
          )
        }
        disabled={disabled || !autoReplyEnabled}
        className="w-20"
      />
    </div>
  );
}
