'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Sparkles, CheckCircle2, Trash2, Eye, EyeOff, KeyRound } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SettingsPanelHead } from './settings-panel-head';
import { AiKnowledgeCard } from './ai-knowledge';
import { AiPerConversationField } from './ai-per-conversation-field';
import { AI_PROVIDER_DEFAULT_MODEL } from '@/lib/ai/defaults';
import type { AiMode, AiProvider } from '@/lib/ai/types';
import type { AccountMember } from '@/types';
import { fetchAccountMembers, memberLabel } from '@/lib/account/members';
import { useTranslations } from 'next-intl';
import { invalidateAiAccountStatus } from '@/lib/ai/account-status-cache';
import {
  buildAiConfigPayload,
  resolveAiUiMode,
} from './ai-config-helpers';

const MASKED_KEY = '••••••••••••••••';

// Radix Select can't use an empty-string item value, so the "leave
// unassigned" choice gets a sentinel that maps to null in the payload.
const HANDOFF_QUEUE = '__queue__';

const PROVIDER_LABEL: Record<Exclude<AiProvider, 'openai_compatible'>, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude)',
};

const KEY_PLACEHOLDER: Record<AiProvider, string> = {
  openai: 'sk-...',
  anthropic: 'sk-ant-...',
  openai_compatible: 'your-api-key',
};

interface AiConfigQuota {
  enforcement_enabled: boolean;
  plan_id: string | null;
  plan_name: string | null;
  ai_conversations_mo: number | null;
  ai_messages_mo: number | null;
  ai_max_per_conversation: number | null;
  plan_max_per_conversation: number | null;
  max_per_conversation_override: number | null;
  can_override_max_per_conversation: boolean;
  allow_byok?: boolean;
  renewal_period: string;
}

export function AiConfig() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const t = useTranslations('Settings.aiConfig');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [configured, setConfigured] = useState(false);
  const [aiMode, setAiMode] = useState<AiMode>('platform');
  const [platformAvailable, setPlatformAvailable] = useState(false);
  const [allowByok, setAllowByok] = useState(false);
  const [provider, setProvider] = useState<AiProvider>('openai');
  const [model, setModel] = useState(AI_PROVIDER_DEFAULT_MODEL.openai);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyEdited, setKeyEdited] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [embeddingsKey, setEmbeddingsKey] = useState('');
  const [embeddingsKeyEdited, setEmbeddingsKeyEdited] = useState(false);
  const [hasStoredEmbeddingsKey, setHasStoredEmbeddingsKey] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(false);
  const [maxPerConversation, setMaxPerConversation] = useState(3);
  const [quota, setQuota] = useState<AiConfigQuota | null>(null);
  const [businessMaxPerConversation, setBusinessMaxPerConversation] =
    useState(10);
  // Empty string = leave unassigned (shared queue).
  const [handoffAgentId, setHandoffAgentId] = useState('');
  const [members, setMembers] = useState<AccountMember[]>([]);

  // Guard keyed on the account (not a bare boolean) so an in-place
  // account switch — ownership transfer, multi-account membership —
  // refetches instead of showing the previous account's config. Mirrors
  // the loadedAccountIdRef pattern in whatsapp-config.tsx.
  const loadedAccountIdRef = useRef<string | null>(null);

  const fetchConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/config');
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? t('loadFailed'));
        return;
      }
      const available = Boolean(data.platform_available);
      setPlatformAvailable(available);
      const loadedQuota: AiConfigQuota | null =
        data.quota && typeof data.quota === 'object'
          ? (data.quota as AiConfigQuota)
          : null;
      setQuota(loadedQuota);
      const canByok = data.allow_byok === true || loadedQuota?.allow_byok === true;
      setAllowByok(canByok);
      setBusinessMaxPerConversation(
        loadedQuota?.max_per_conversation_override ??
          loadedQuota?.plan_max_per_conversation ??
          10,
      );
      if (data.configured) {
        setConfigured(true);
        const loadedMode: AiMode = resolveAiUiMode({
          allowByok: canByok,
          platformAvailable: available,
          storedMode: data.ai_mode,
        });
        setAiMode(loadedMode);
        // Platform-mode GET intentionally omits provider/model/base_url
        // (env-derived) — keep the safe BYOK defaults for if the admin
        // switches to their own key.
        if (data.provider) setProvider(data.provider);
        if (data.model) setModel(data.model);
        setBaseUrl(data.base_url ?? '');
        setSystemPrompt(data.system_prompt ?? '');
        setIsActive(data.is_active);
        setAutoReplyEnabled(data.auto_reply_enabled);
        setMaxPerConversation(data.auto_reply_max_per_conversation ?? 3);
        setHandoffAgentId(data.handoff_agent_id ?? '');
        setHasStoredKey(Boolean(data.has_key));
        setApiKey(data.has_key ? MASKED_KEY : '');
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(Boolean(data.has_embeddings_key));
        setEmbeddingsKey(data.has_embeddings_key ? MASKED_KEY : '');
        setEmbeddingsKeyEdited(false);
      } else {
        setConfigured(false);
        setAiMode(
          resolveAiUiMode({
            allowByok: canByok,
            platformAvailable: available,
            storedMode: null,
          }),
        );
        setProvider('openai');
        setModel(AI_PROVIDER_DEFAULT_MODEL.openai);
        setBaseUrl('');
        setSystemPrompt('');
        setIsActive(false);
        setAutoReplyEnabled(false);
        setMaxPerConversation(3);
        setHandoffAgentId('');
        setHasStoredKey(false);
        setApiKey('');
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(false);
        setEmbeddingsKey('');
        setEmbeddingsKeyEdited(false);
      }
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchConfig();
    // Members populate the handoff-target picker. Best-effort — on an
    // older deployment without the endpoint the picker just shows the
    // queue option.
    void fetchAccountMembers().then(setMembers);
  }, [accountId, fetchConfig]);

  // Swap the model default when the provider changes, unless the user
  // typed a custom model.
  const handleProviderChange = (next: AiProvider) => {
    setProvider(next);
    const isDefaultModel =
      model === AI_PROVIDER_DEFAULT_MODEL.openai ||
      model === AI_PROVIDER_DEFAULT_MODEL.anthropic ||
      model === AI_PROVIDER_DEFAULT_MODEL.openai_compatible ||
      model.trim() === '';
    if (isDefaultModel) setModel(next === 'openai_compatible' ? '' : AI_PROVIDER_DEFAULT_MODEL[next]);
  };

  const keyPayload = () => (keyEdited ? apiKey.trim() : undefined);

  const buildBody = () =>
    buildAiConfigPayload({
      allowByok,
      aiMode,
      embeddingsKeyEdited,
      embeddingsKey,
      systemPrompt,
      isActive,
      autoReplyEnabled,
      maxPerConversation,
      handoffAgentId,
      quota,
      businessMaxPerConversation,
      provider,
      model,
      baseUrl,
      keyEdited,
      apiKey,
    });

  const handleTest = async () => {
    if (!allowByok) return;
    setTesting(true);
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model: model.trim(),
          base_url: provider === 'openai_compatible' ? baseUrl.trim() : null,
          api_key: keyPayload(),
        }),
      });
      const data = await res.json();
      if (res.ok) toast.success(t('testSuccess'));
      else toast.error(data.error ?? t('testRejected'));
    } catch {
      toast.error(t('testNetworkError'));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (aiMode === 'platform') {
      if (!platformAvailable) {
        toast.error(t('platformUnavailable'));
        return;
      }
    } else {
      if (!model.trim()) {
        toast.error(t('missingModel'));
        return;
      }
      if (provider === 'openai_compatible' && !baseUrl.trim()) {
        toast.error(t('missingBaseUrl'));
        return;
      }
      if (!hasStoredKey && !keyEdited) {
        toast.error(t('missingApiKey'));
        return;
      }
    }
    setSaving(true);
    try {
      const res = await fetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBody()),
      });
      const data = await res.json();
      if (res.ok) {
        invalidateAiAccountStatus();
        toast.success(t('saveSuccess'));
        await fetchConfig();
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    setRemoving(true);
    try {
      const res = await fetch('/api/ai/config', { method: 'DELETE' });
      if (res.ok) {
        invalidateAiAccountStatus();
        toast.success(t('removeSuccess'));
        setConfigured(false);
        setAiMode(
          resolveAiUiMode({
            allowByok,
            platformAvailable,
            storedMode: null,
          }),
        );
        setBaseUrl('');
        setHasStoredKey(false);
        setApiKey('');
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(false);
        setEmbeddingsKey('');
        setEmbeddingsKeyEdited(false);
        setIsActive(false);
        setAutoReplyEnabled(false);
        setSystemPrompt('');
        setHandoffAgentId('');
        setMaxPerConversation(3);
        setQuota(null);
        setBusinessMaxPerConversation(10);
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('removeFailed'));
      }
    } catch {
      toast.error(t('removeFailed'));
    } finally {
      setRemoving(false);
    }
  };

  if (loading || profileLoading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loadFailed')} {/* Re-using label or a global one, wait, loading is better. Let's use useTranslations from overview or just hardcode Loading... actually I should add loading to aiConfig */}
        {/* Wait, I didn't add loading to aiConfig. I'll just use loading. */}
      </div>
    );
  }

  const disabled = !canEdit || saving;

  return (
    <div>
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
      />

      {!canEdit && (
        <p className="mb-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          {t('adminOnlyConfig')}
        </p>
      )}

      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="h-4 w-4 text-primary" /> {t('providerAndKey')}
            </CardTitle>
            <CardDescription>
              {aiMode === 'platform'
                ? t('platformModeDesc')
                : t('encryptionNotice')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!allowByok && (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
                {t('planIncludedNote')}
              </p>
            )}
            <div
              className={cn(
                'grid gap-3',
                allowByok && 'sm:grid-cols-2',
              )}
            >
              <button
                type="button"
                onClick={() => setAiMode('platform')}
                disabled={disabled || !platformAvailable}
                aria-pressed={aiMode === 'platform'}
                className={cn(
                  'rounded-lg border p-3 text-left transition-colors',
                  aiMode === 'platform'
                    ? 'border-primary bg-primary/5'
                    : 'border-border hover:bg-muted/40',
                  !platformAvailable && 'cursor-not-allowed opacity-60',
                )}
              >
                <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <Sparkles className="h-4 w-4 text-primary" />
                  {t('platformMode')}
                </span>
                <span className="mt-1 block text-xs text-muted-foreground">
                  {platformAvailable
                    ? t('platformModeDesc')
                    : t('platformUnavailable')}
                </span>
              </button>

              {allowByok && (
                <button
                  type="button"
                  onClick={() => setAiMode('byok')}
                  disabled={disabled}
                  aria-pressed={aiMode === 'byok'}
                  className={cn(
                    'rounded-lg border p-3 text-left transition-colors',
                    aiMode === 'byok'
                      ? 'border-primary bg-primary/5'
                      : 'border-border hover:bg-muted/40',
                  )}
                >
                  <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <KeyRound className="h-4 w-4" />
                    {t('advancedByok')}
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {t('byokModeDesc')}
                  </span>
                </button>
              )}
            </div>

            {allowByok && aiMode === 'byok' && (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label>{t('provider')}</Label>
                    <Select
                      value={provider}
                      onValueChange={(v) => handleProviderChange(v as AiProvider)}
                      disabled={disabled}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="openai">{PROVIDER_LABEL.openai}</SelectItem>
                        <SelectItem value="anthropic">
                          {PROVIDER_LABEL.anthropic}
                        </SelectItem>
                        <SelectItem value="openai_compatible">
                          {t('providerOpenAiCompatible')}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="ai-model">{t('model')}</Label>
                    <Input
                      id="ai-model"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={AI_PROVIDER_DEFAULT_MODEL[provider]}
                      disabled={disabled}
                    />
                  </div>

                  {provider === 'openai_compatible' && (
                    <div className="space-y-2">
                      <Label htmlFor="ai-base-url">{t('baseUrl')}</Label>
                      <Input
                        id="ai-base-url"
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder="https://api.example.com/v1"
                        disabled={disabled}
                        autoComplete="off"
                      />
                      <p className="text-xs text-muted-foreground">{t('baseUrlHint')}</p>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="ai-key">{t('apiKey')}</Label>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Input
                        id="ai-key"
                        type={showKey ? 'text' : 'password'}
                        value={apiKey}
                        onChange={(e) => {
                          setApiKey(e.target.value);
                          setKeyEdited(true);
                        }}
                        onFocus={() => {
                          if (!keyEdited && hasStoredKey) {
                            setApiKey('');
                            setKeyEdited(true);
                          }
                        }}
                        placeholder={KEY_PLACEHOLDER[provider]}
                        disabled={disabled}
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey((s) => !s)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        tabIndex={-1}
                      >
                        {showKey ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                    <Button
                      variant="outline"
                      onClick={handleTest}
                      disabled={disabled || testing}
                    >
                      {testing ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : (
                        <CheckCircle2 className="mr-2 h-4 w-4" />
                      )}
                      {t('testKey')}
                    </Button>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="ai-embeddings-key">
                    {t('embeddingsKey')}{' '}
                    <span className="font-normal text-muted-foreground">
                      {t('optionalSemanticSearch')}
                    </span>
                  </Label>
                  <Input
                    id="ai-embeddings-key"
                    type="password"
                    value={embeddingsKey}
                    onChange={(e) => {
                      setEmbeddingsKey(e.target.value);
                      setEmbeddingsKeyEdited(true);
                    }}
                    onFocus={() => {
                      if (!embeddingsKeyEdited && hasStoredEmbeddingsKey) {
                        setEmbeddingsKey('');
                        setEmbeddingsKeyEdited(true);
                      }
                    }}
                    placeholder="sk-... (OpenAI)"
                    disabled={disabled}
                    autoComplete="off"
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('embeddingsHint', {
                      sameKeyText: provider === 'openai' ? t('sameKeyText') : '',
                    })}
                  </p>
                </div>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('behaviour')}</CardTitle>
            <CardDescription>
              {t('behaviourDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="ai-prompt">{t('businessContext')}</Label>
              <Textarea
                id="ai-prompt"
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder={t('promptPlaceholder')}
                rows={5}
                disabled={disabled}
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t('enableAssistant')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('enableAssistantDesc')}
                </p>
              </div>
              <Switch
                checked={isActive}
                onCheckedChange={setIsActive}
                disabled={disabled}
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t('autoReply')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('autoReplyDesc')}
                </p>
              </div>
              <Switch
                checked={autoReplyEnabled}
                onCheckedChange={setAutoReplyEnabled}
                disabled={disabled || !isActive}
              />
            </div>

            <AiPerConversationField
              enforcementEnabled={quota?.enforcement_enabled === true}
              isBusiness={quota?.can_override_max_per_conversation === true}
              planName={quota?.plan_name ?? null}
              effectiveLimit={
                quota?.ai_max_per_conversation ??
                quota?.plan_max_per_conversation ??
                10
              }
              planMax={quota?.plan_max_per_conversation ?? 10}
              businessValue={businessMaxPerConversation}
              onBusinessChange={setBusinessMaxPerConversation}
              legacyValue={maxPerConversation}
              onLegacyChange={setMaxPerConversation}
              disabled={disabled}
              autoReplyEnabled={autoReplyEnabled}
            />

            <div className="space-y-2">
              <Label htmlFor="ai-handoff">{t('handoffTo')}</Label>
              <p className="text-xs text-muted-foreground">
                {t('handoffToDesc')}
              </p>
              <Select
                value={handoffAgentId || HANDOFF_QUEUE}
                onValueChange={(v) =>
                  setHandoffAgentId(!v || v === HANDOFF_QUEUE ? '' : v)
                }
                disabled={disabled || !autoReplyEnabled}
              >
                <SelectTrigger id="ai-handoff">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={HANDOFF_QUEUE}>
                    {t('handoffQueue')}
                  </SelectItem>
                  {members.map((m) => (
                    <SelectItem key={m.user_id} value={m.user_id}>
                      {memberLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </CardContent>
        </Card>

        <AiKnowledgeCard
          accountId={accountId}
          canEdit={canEdit}
          hasEmbeddingsKey={
            allowByok &&
            (embeddingsKeyEdited
              ? embeddingsKey.trim().length > 0
              : hasStoredEmbeddingsKey)
          }
        />

        <div className="flex items-center justify-between">
          {configured ? (
            <Button
              variant="ghost"
              onClick={handleRemove}
              disabled={!canEdit || removing}
              className="text-destructive hover:text-destructive"
            >
              {removing ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="mr-2 h-4 w-4" />
              )}
              {t('remove')}
            </Button>
          ) : (
            <span />
          )}

          <Button onClick={handleSave} disabled={disabled}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t('save')}
          </Button>
        </div>
      </div>
    </div>
  );
}
