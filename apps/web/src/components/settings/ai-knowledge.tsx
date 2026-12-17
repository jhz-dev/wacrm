'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertCircle,
  Archive,
  BookOpen,
  Check,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import { KnowledgeUploader } from '@/components/ai/knowledge-uploader';
import {
  isKnowledgeDocumentSource,
  isKnowledgeDocumentStatus,
  type KnowledgeDocumentSource,
  type KnowledgeDocumentStatus,
} from '@/lib/ai/knowledge-status';
import {
  buildReviewPatch,
  formatReviewedAt,
  updateKnowledgeDoc,
} from '@/lib/ai/knowledge-ui';

export interface DocSummary {
  id: string;
  title: string;
  updated_at: string;
  source?: string | null;
  source_ref?: string | null;
  status?: string | null;
  reviewed_at?: string | null;
}

/** Editor target: 'new' when creating, a doc id when editing, null when closed. */
type EditTarget = 'new' | string | null;

const STATUS_LABEL_KEY: Record<KnowledgeDocumentStatus, string> = {
  active: 'statusActive',
  needs_review: 'statusNeedsReview',
  archived: 'statusArchived',
};

const STATUS_CLASS: Record<KnowledgeDocumentStatus, string> = {
  active:
    'border-status-good/40 bg-status-good/10 text-status-good',
  needs_review:
    'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
  archived: 'border-border bg-muted text-muted-foreground',
};

function docStatus(status: string | null | undefined): KnowledgeDocumentStatus | null {
  return isKnowledgeDocumentStatus(status) ? status : null;
}

function docSource(source: string | null | undefined): KnowledgeDocumentSource | null {
  return isKnowledgeDocumentSource(source) ? source : null;
}

export function KnowledgeNeedsReviewNotice() {
  const t = useTranslations('Settings.aiKnowledge');
  return (
    <p className="flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{t('needsReviewNotice')}</span>
    </p>
  );
}

export interface KnowledgeDocRowProps {
  doc: DocSummary;
  canEdit: boolean;
  busy: boolean;
  locale: string;
  onReview: (id: string) => void;
  onEdit: (id: string) => void;
  onArchive: (id: string) => void;
  onReactivate: (id: string) => void;
  onDelete: (id: string) => void;
}

export function KnowledgeDocRow({
  doc,
  canEdit,
  busy,
  locale,
  onReview,
  onEdit,
  onArchive,
  onReactivate,
  onDelete,
}: KnowledgeDocRowProps) {
  const t = useTranslations('Settings.aiKnowledge');
  const status = docStatus(doc.status);
  const source = docSource(doc.source);
  return (
    <li className="flex items-start justify-between gap-2 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-1">
        <span className="block truncate text-sm text-foreground">
          {doc.title}
        </span>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {status ? (
            <Badge variant="outline" className={STATUS_CLASS[status]}>
              {t(STATUS_LABEL_KEY[status])}
            </Badge>
          ) : null}
          {source ? <span>{t(`sources.${source}`)}</span> : null}
          {doc.reviewed_at ? (
            <span>
              {t('reviewedAt', {
                date: formatReviewedAt(doc.reviewed_at, locale),
              })}
            </span>
          ) : null}
        </div>
      </div>
      {canEdit && (
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {status === 'needs_review' && (
            <Button
              size="sm"
              onClick={() => onReview(doc.id)}
              disabled={busy}
            >
              <Check className="h-3.5 w-3.5" />
              {t('reviewAndActivate')}
            </Button>
          )}
          {status === 'archived' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onReactivate(doc.id)}
              disabled={busy}
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {t('reactivate')}
            </Button>
          )}
          {status !== 'archived' && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={() => onArchive(doc.id)}
              disabled={busy}
              title={t('archive')}
              aria-label={t('archive')}
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Archive className="h-4 w-4" />
              )}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0"
            onClick={() => onEdit(doc.id)}
            title={t('editDoc')}
            aria-label={t('editDoc')}
          >
            <Pencil className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0 text-destructive hover:text-destructive"
            onClick={() => onDelete(doc.id)}
            title={t('deleteDoc')}
            aria-label={t('deleteDoc')}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </span>
      )}
    </li>
  );
}

export function AiKnowledgeCard({
  accountId,
  canEdit,
  hasEmbeddingsKey,
}: {
  accountId: string | null;
  canEdit: boolean;
  hasEmbeddingsKey: boolean;
}) {
  const [docs, setDocs] = useState<DocSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<EditTarget>(null);
  const [reviewing, setReviewing] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [originalTitle, setOriginalTitle] = useState('');
  const [originalContent, setOriginalContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [embeddingsConfigured, setEmbeddingsConfigured] = useState(false);
  const [staleCount, setStaleCount] = useState(0);
  const loadedAccountIdRef = useRef<string | null>(null);
  const t = useTranslations('Settings.aiKnowledge');
  const locale = useLocale();

  const fetchDocs = useCallback(
    async (showLoading = true) => {
      if (showLoading) setLoading(true);
      try {
        const res = await fetch('/api/ai/knowledge');
        const data = await res.json();
        if (res.ok) {
          setDocs(data.documents ?? []);
          setEmbeddingsConfigured(Boolean(data.embeddings_configured));
          setStaleCount(
            Array.isArray(data.stale_document_ids)
              ? data.stale_document_ids.length
              : 0,
          );
        } else toast.error(data.error ?? t('loadFailed'));
      } catch {
        toast.error(t('loadFailed'));
      } finally {
        if (showLoading) setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchDocs();
  }, [accountId, fetchDocs]);

  const openNew = () => {
    setEditing('new');
    setReviewing(false);
    setTitle('');
    setContent('');
    setOriginalTitle('');
    setOriginalContent('');
  };

  const openEdit = async (id: string, review = false) => {
    try {
      const res = await fetch(`/api/ai/knowledge/${id}`);
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? t('openFailed'));
        return;
      }
      setEditing(id);
      setReviewing(review && docStatus(data.status) === 'needs_review');
      setTitle(data.title ?? '');
      setContent(data.content ?? '');
      setOriginalTitle(data.title ?? '');
      setOriginalContent(data.content ?? '');
    } catch {
      toast.error(t('openFailed'));
    }
  };

  const cancelEdit = () => {
    setEditing(null);
    setReviewing(false);
    setTitle('');
    setContent('');
    setOriginalTitle('');
    setOriginalContent('');
  };

  const save = async () => {
    if (!title.trim() || !content.trim()) {
      toast.error(t('titleContentRequired'));
      return;
    }
    setSaving(true);
    try {
      const isNew = editing === 'new';
      const res = await fetch(
        isNew ? '/api/ai/knowledge' : `/api/ai/knowledge/${editing}`,
        {
          method: isNew ? 'POST' : 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: title.trim(), content: content.trim() }),
        },
      );
      const data = await res.json();
      if (res.ok) {
        // A 200 with `warning` means saved but indexing degraded.
        if (data.warning) toast.warning(data.warning);
        else toast.success(isNew ? t('saveSuccessNew') : t('saveSuccessUpdate'));
        cancelEdit();
        await fetchDocs();
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const approve = async () => {
    if (!editing || editing === 'new') return;
    if (!title.trim() || !content.trim()) {
      toast.error(t('titleContentRequired'));
      return;
    }
    setSaving(true);
    try {
      const patch = buildReviewPatch(
        { title: originalTitle, content: originalContent },
        { title, content },
      );
      const result = await updateKnowledgeDoc(editing, patch);
      if (result.ok) {
        if (result.warning) toast.warning(result.warning);
        else toast.success(t('approveSuccess'));
        cancelEdit();
        await fetchDocs();
      } else {
        toast.error(result.error ?? t('approveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  const setStatus = async (
    id: string,
    status: KnowledgeDocumentStatus,
  ) => {
    setBusyId(id);
    try {
      const result = await updateKnowledgeDoc(id, { status });
      if (result.ok) {
        toast.success(
          status === 'archived'
            ? t('archiveSuccess')
            : t('approveSuccess'),
        );
        await fetchDocs(false);
      } else {
        toast.error(
          result.error ??
            (status === 'archived' ? t('archiveFailed') : t('approveFailed')),
        );
      }
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    try {
      const res = await fetch(`/api/ai/knowledge/${id}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('removeSuccess'));
        setDocs((d) => d.filter((x) => x.id !== id));
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('removeFailed'));
      }
    } catch {
      toast.error(t('removeFailed'));
    }
  };

  const reindex = async () => {
    setReindexing(true);
    try {
      const res = await fetch('/api/ai/knowledge/reindex', { method: 'POST' });
      const data = await res.json();
      const failed: string[] = Array.isArray(data.failed) ? data.failed : [];
      const keywordOnly: string[] = Array.isArray(data.keyword_only) ? data.keyword_only : [];
      if (res.ok && failed.length > 0) {
        const titleById = new Map(docs.map((d) => [d.id, d.title]));
        toast.error(
          t('reindexWithFailures', {
            reindexed: data.reindexed,
            total: data.total,
            failedCount: failed.length,
            titles: failed.map((id) => titleById.get(id) ?? id).join(', '),
          }),
        );
      } else if (res.ok && data.success && keywordOnly.length > 0) {
        toast.warning(
          t('reindexKeywordOnly', {
            count: data.reindexed,
            keywordOnlyCount: keywordOnly.length,
          }),
        );
      } else if (res.ok && data.success) {
        toast.success(t('reindexSuccess', { count: data.reindexed }));
      } else {
        toast.error(data.error ?? t('reindexFailed'));
      }
    } catch {
      toast.error(t('reindexFailed'));
    } finally {
      setReindexing(false);
    }
  };

  const needsReviewCount = docs.filter(
    (doc) => docStatus(doc.status) === 'needs_review',
  ).length;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <BookOpen className="h-4 w-4 text-primary" /> {t('title')}
        </CardTitle>
        <CardDescription>
          {t('description', {
            searchType:
              hasEmbeddingsKey || embeddingsConfigured
                ? t('semanticSearchOn')
                : t('keywordSearchOn')
          })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="flex items-center py-4 text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
          </div>
        ) : (
          <>
            {docs.length === 0 && editing === null && (
              <p className="text-sm text-muted-foreground">
                {t('noDocs')}
              </p>
            )}

            {staleCount > 0 && (
              <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
                {t('reindexNeeded', { count: staleCount })}
              </p>
            )}

            {needsReviewCount > 0 && <KnowledgeNeedsReviewNotice />}

            {docs.length > 0 && (
              <ul className="divide-y divide-border rounded-md border border-border">
                {docs.map((doc) => (
                  <KnowledgeDocRow
                    key={doc.id}
                    doc={doc}
                    canEdit={canEdit}
                    busy={busyId === doc.id}
                    locale={locale}
                    onReview={(id) => void openEdit(id, true)}
                    onEdit={(id) => void openEdit(id)}
                    onArchive={(id) => void setStatus(id, 'archived')}
                    onReactivate={(id) => void setStatus(id, 'active')}
                    onDelete={(id) => void remove(id)}
                  />
                ))}
              </ul>
            )}

            {editing !== null ? (
              <div className="space-y-3 rounded-md border border-border p-3">
                {reviewing ? <KnowledgeNeedsReviewNotice /> : null}
                <div className="space-y-2">
                  <Label htmlFor="kb-title">{t('editDocTitle')}</Label>
                  <Input
                    id="kb-title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={t('editDocTitlePlaceholder')}
                    disabled={saving}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="kb-content">{t('editDocContent')}</Label>
                  <Textarea
                    id="kb-content"
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                    placeholder={t('editDocContentPlaceholder')}
                    rows={8}
                    disabled={saving}
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={cancelEdit} disabled={saving}>
                    {t('cancel')}
                  </Button>
                  {reviewing ? (
                    <Button onClick={() => void approve()} disabled={saving}>
                      {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      {t('activateDoc')}
                    </Button>
                  ) : (
                    <Button onClick={() => void save()} disabled={saving}>
                      {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      {t('saveDoc')}
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              canEdit && (
                <div className="space-y-3">
                  <div className="space-y-2 rounded-md border border-border p-3">
                    <h3 className="text-sm font-medium text-foreground">
                      {t('uploadTitle')}
                    </h3>
                    <KnowledgeUploader
                      onUploaded={() => void fetchDocs(false)}
                    />
                  </div>
                  <div className="flex items-center justify-between">
                    <Button variant="outline" size="sm" onClick={openNew}>
                      <Plus className="mr-2 h-4 w-4" /> {t('addDoc')}
                    </Button>
                    {(hasEmbeddingsKey || embeddingsConfigured) && docs.length > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={reindex}
                        disabled={reindexing}
                        title={t('reindexTooltip')}
                      >
                        {reindexing ? (
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        ) : (
                          <RefreshCw className="mr-2 h-4 w-4" />
                        )}
                        {t('reindex')}
                      </Button>
                    )}
                  </div>
                </div>
              )
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
