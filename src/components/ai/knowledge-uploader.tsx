'use client';

// ============================================================
// Uploader de la base de conocimiento (S4b) — compartido por el paso
// "Tu negocio" del onboarding y la tarjeta de KB en Configuración.
//
// Usa POST /api/ai/knowledge/upload vía lib/ai/knowledge-ui (client-
// safe). Muestra estado por archivo (subiendo/listo/error), avisos de
// keyword_only/warning y errores mapeados a i18n.
// ============================================================

import { useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Loader2, Upload, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { KNOWLEDGE_UPLOAD_MAX_FILES } from '@/lib/onboarding/business';
import {
  uploadKnowledgeFile,
  type KnowledgeUploadErrorCode,
  type KnowledgeUploadFailure,
  type KnowledgeUploadedDoc,
} from '@/lib/ai/knowledge-ui';

interface UploadEntry {
  key: string;
  name: string;
  state: 'uploading' | 'uploaded' | 'error';
  doc?: KnowledgeUploadedDoc;
  error?: KnowledgeUploadFailure;
}

export interface KnowledgeUploaderProps {
  maxFiles?: number;
  disabled?: boolean;
  onUploaded?: (doc: KnowledgeUploadedDoc) => void;
  onRemoved?: (id: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

const ERROR_KEY: Record<KnowledgeUploadErrorCode, string> = {
  unsupported_type: 'errors.unsupportedType',
  too_large: 'errors.tooLarge',
  empty_file: 'errors.emptyFile',
  limit_reached: 'errors.limitReached',
  unreadable: 'errors.unreadable',
  invalid_file: 'errors.invalidFile',
  failed: 'errors.failed',
};

export function KnowledgeUploader({
  maxFiles = KNOWLEDGE_UPLOAD_MAX_FILES,
  disabled = false,
  onUploaded,
  onRemoved,
  onBusyChange,
}: KnowledgeUploaderProps) {
  const t = useTranslations('KnowledgeUpload');
  const inputId = useId();
  const counterRef = useRef(0);
  const busyRef = useRef(0);
  const [entries, setEntries] = useState<UploadEntry[]>([]);
  const [limitMessage, setLimitMessage] = useState(false);
  const [uploading, setUploading] = useState(false);

  const updateEntry = (key: string, patch: Partial<UploadEntry>) => {
    setEntries((prev) =>
      prev.map((entry) =>
        entry.key === key ? { ...entry, ...patch } : entry,
      ),
    );
  };

  const handleFiles = async (fileList: FileList | null) => {
    const selected = Array.from(fileList ?? []);
    if (selected.length === 0) return;

    const remaining = Math.max(0, maxFiles - entries.length);
    const accepted = selected.slice(0, remaining);
    const overflow = selected.length - accepted.length;
    setLimitMessage(overflow > 0);
    if (accepted.length === 0) return;

    const queued: UploadEntry[] = accepted.map((file) => {
      counterRef.current += 1;
      return {
        key: `upload-${counterRef.current}`,
        name: file.name,
        state: 'uploading',
      };
    });
    setEntries((prev) => [...prev, ...queued]);
    if (busyRef.current === 0) onBusyChange?.(true);
    busyRef.current += 1;
    setUploading(true);

    try {
      for (let i = 0; i < accepted.length; i += 1) {
        const file = accepted[i];
        const entry = queued[i];
        const result = await uploadKnowledgeFile(file);
        if (result.ok) {
          updateEntry(entry.key, {
            state: 'uploaded',
            doc: result,
            error: undefined,
          });
          onUploaded?.(result);
        } else {
          updateEntry(entry.key, { state: 'error', error: result });
        }
      }
    } finally {
      busyRef.current = Math.max(0, busyRef.current - 1);
      if (busyRef.current === 0) {
        setUploading(false);
        onBusyChange?.(false);
      }
    }
  };

  const removeEntry = (entry: UploadEntry) => {
    if (entry.state === 'uploading') return;
    setEntries((prev) => prev.filter((item) => item.key !== entry.key));
    if (entry.state === 'uploaded' && entry.doc) {
      onRemoved?.(entry.doc.id);
    }
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={inputId}>{t('inputLabel')}</Label>
      <Input
        id={inputId}
        type="file"
        multiple
        accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
        disabled={disabled || uploading}
        onChange={(event) => {
          const files = event.target.files;
          void handleFiles(files);
          event.target.value = '';
        }}
        className="cursor-pointer file:cursor-pointer"
      />
      <p className="text-xs text-muted-foreground">
        {t('hint', { max: maxFiles })}
      </p>
      {limitMessage ? (
        <p role="alert" className="text-xs text-destructive">
          {t('limitReached', { max: maxFiles })}
        </p>
      ) : null}
      {entries.length > 0 ? (
        <ul className="space-y-1.5">
          {entries.map((entry) => {
            const error = entry.error;
            const maxMb = error?.maxBytes
              ? Math.round(error.maxBytes / (1024 * 1024))
              : 2;
            return (
              <li
                key={entry.key}
                className="flex items-start justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    {entry.state === 'uploading' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : entry.state === 'uploaded' ? (
                      <Check className="h-3.5 w-3.5 text-status-good" />
                    ) : (
                      <Upload className="h-3.5 w-3.5 text-destructive" />
                    )}
                    <span className="truncate">{entry.name}</span>
                  </span>
                  {entry.state === 'uploading' ? (
                    <p className="text-muted-foreground">{t('uploading')}</p>
                  ) : null}
                  {entry.state === 'uploaded' && entry.doc ? (
                    <div className="space-y-0.5 text-muted-foreground">
                      <p>
                        {entry.doc.status === 'needs_review'
                          ? t('needsReview')
                          : t('uploaded')}
                      </p>
                      {entry.doc.warning ? (
                        <p className="text-amber-700 dark:text-amber-400">
                          {entry.doc.warning}
                        </p>
                      ) : null}
                      {entry.doc.keywordOnly && !entry.doc.warning ? (
                        <p className="text-amber-700 dark:text-amber-400">
                          {t('keywordOnly')}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {entry.state === 'error' && error ? (
                    <p role="alert" className="text-destructive">
                      {t(ERROR_KEY[error.code], { maxMb, max: maxFiles })}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 shrink-0 p-0"
                  onClick={() => removeEntry(entry)}
                  disabled={entry.state === 'uploading'}
                  title={t('remove')}
                  aria-label={t('remove')}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
