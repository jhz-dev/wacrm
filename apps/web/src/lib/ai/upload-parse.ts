// ============================================================
// Extracción de texto de uploads de la KB (server-only).
//
// PDF: `unpdf` (build serverless de PDF.js, sin dependencias nativas,
// pensado para Node/Next server runtime). Texto/Markdown: TextDecoder.
// El texto se normaliza con `sanitizeKnowledgeText` antes de volver.
// Este módulo importa el parser: nunca debe entrar a un bundle client.
// ============================================================

import { extractText, getDocumentProxy } from 'unpdf';
import {
  sanitizeKnowledgeText,
  type KnowledgeUploadKind,
} from '@/lib/onboarding/business';

export class UploadTextExtractionError extends Error {
  constructor(message = 'Could not extract text from the uploaded file') {
    super(message);
    this.name = 'UploadTextExtractionError';
  }
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  // "%PDF-" en los primeros bytes.
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

async function extractPdfText(bytes: Uint8Array): Promise<string> {
  if (!hasPdfMagic(bytes)) {
    throw new UploadTextExtractionError('File is not a valid PDF');
  }
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
  try {
    pdf = await getDocumentProxy(bytes);
    const { text } = await extractText(pdf, { mergePages: true });
    const merged = Array.isArray(text) ? text.join('\n') : text;
    return sanitizeKnowledgeText(merged ?? '');
  } catch (err) {
    if (err instanceof UploadTextExtractionError) throw err;
    throw new UploadTextExtractionError();
  } finally {
    if (pdf) {
      try {
        await pdf.loadingTask.destroy();
      } catch {
        // best-effort cleanup
      }
    }
  }
}

/** Extrae y sanitiza el texto de un archivo .pdf/.txt/.md. */
export async function extractUploadText(args: {
  bytes: Uint8Array;
  kind: KnowledgeUploadKind;
}): Promise<string> {
  if (args.kind === 'pdf') return extractPdfText(args.bytes);
  try {
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(
      args.bytes,
    );
    return sanitizeKnowledgeText(decoded);
  } catch {
    throw new UploadTextExtractionError();
  }
}
