// ============================================================
// Crawl acotado de un sitio web para el onboarding (server-only).
//
// Reglas (change ai-web-ingest):
//  - Solo http/https; isDeliverableUrl antes del fetch raíz y en
//    CADA hop de redirect (≤3, mismo host normalizado sin `www.`).
//  - Fetch con pinnedFetch + redirect:'manual' + AbortSignal: nunca
//    se bypassea el DNS pinned del guard SSRF.
//  - Raíz siempre; links `<a href>` SOLO de la raíz (depth 1), hasta
//    maxPages totales (default 8, incluida la raíz).
//  - Solo Content-Type text/html o application/xhtml+xml; cap 1.5 MB
//    por página (content-length + chequeo post-lectura).
//  - Timeout 8s por página y deadline total 25s (best-effort: lo ya
//    crawleado se devuelve y `truncated` queda en true).
//  - Sin JS rendering, sin dependencias nuevas, sin loguear contenido.
//
// Este módulo importa `node:dns` (vía ssrf/pinned-fetch): solo puede
// importarse desde código server-side (route handlers / libs server).
// ============================================================

import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import {
  pinnedFetch,
  type PinnedFetchInit,
} from '@/lib/webhooks/pinned-fetch';

export const WEB_CRAWL_DEFAULT_MAX_PAGES = 8;
export const WEB_CRAWL_DEFAULT_MAX_BYTES = 1_572_864; // 1.5 MB
export const WEB_CRAWL_DEFAULT_PAGE_TIMEOUT_MS = 8_000;
export const WEB_CRAWL_DEFAULT_TOTAL_TIMEOUT_MS = 25_000;
export const WEB_CRAWL_DEFAULT_MAX_REDIRECTS = 3;
export const WEB_CRAWL_DEFAULT_MAX_CHARS = 12_000;

export interface CrawledPage {
  url: string;
  title: string;
  text: string;
}

export interface WebCrawlResult {
  pages: CrawledPage[];
  errors: string[];
  truncated: boolean;
}

export type WebCrawlFetchFn = (
  url: string,
  init: PinnedFetchInit,
) => Promise<Response>;

export type WebCrawlDeliverableFn = (url: string) => Promise<boolean>;

export interface WebCrawlOptions {
  fetchImpl?: WebCrawlFetchFn;
  isDeliverable?: WebCrawlDeliverableFn;
  /** Total de páginas, incluida la raíz. */
  maxPages?: number;
  maxBytes?: number;
  pageTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxRedirects?: number;
  maxChars?: number;
}

// ------------------------------------------------------------
// HTML → texto plano (puro, regex, sin parser externo)
// ------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  middot: '·',
  bull: '•',
  deg: '°',
  iexcl: '¡',
  iquest: '¿',
  ordf: 'ª',
  ordm: 'º',
  aacute: 'á',
  eacute: 'é',
  iacute: 'í',
  oacute: 'ó',
  uacute: 'ú',
  ntilde: 'ñ',
  uuml: 'ü',
  ccedil: 'ç',
  Aacute: 'Á',
  Eacute: 'É',
  Iacute: 'Í',
  Oacute: 'Ó',
  Uacute: 'Ú',
  Ntilde: 'Ñ',
  Uuml: 'Ü',
  Ccedil: 'Ç',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g,
    (match, entity: string) => {
      if (entity[0] === '#') {
        const hex = entity[1] === 'x' || entity[1] === 'X';
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
          return match;
        }
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      const named = NAMED_ENTITIES[entity];
      return named ?? match;
    },
  );
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function stripIgnoredBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(
      /<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      ' ',
    )
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*$/gi, ' ');
}

function extractTitle(html: string): string {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch) {
    const title = collapseWhitespace(
      decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')),
    );
    if (title) return title.slice(0, 200);
  }
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1Match) {
    const heading = collapseWhitespace(
      decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ' ')),
    );
    if (heading) return heading.slice(0, 200);
  }
  return '';
}

function extractMainSection(html: string): string {
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  if (main && collapseWhitespace(main[1])) return main[1];
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
  if (article && collapseWhitespace(article[1])) return article[1];
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (body) return body[1];
  return html;
}

/**
 * Extrae título y texto plano de un HTML. Puro y determinístico:
 * quita script/style/noscript/svg/template, prefiere `<main>`/`<article>`
 * (fallback `<body>`), decodifica entidades básicas, colapsa whitespace
 * y limita el texto a `maxChars` (default 12000).
 */
export function extractHtmlText(
  html: string,
  maxChars: number = WEB_CRAWL_DEFAULT_MAX_CHARS,
): { title: string; text: string } {
  const source = typeof html === 'string' ? html : '';
  const cleaned = stripIgnoredBlocks(source);
  const title = extractTitle(cleaned);
  const section = extractMainSection(cleaned);
  const withoutTags = section.replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(withoutTags);
  const collapsed = collapseWhitespace(decoded);
  const limit = Math.max(0, Math.floor(maxChars));
  return { title, text: collapsed.slice(0, limit) };
}

// ------------------------------------------------------------
// URL normalization / same-origin
// ------------------------------------------------------------

const SKIP_EXTENSIONS = new Set([
  // images
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'svg',
  'ico',
  'bmp',
  'avif',
  'tif',
  'tiff',
  'heic',
  // styles/scripts/data
  'css',
  'js',
  'mjs',
  'cjs',
  'map',
  'json',
  'xml',
  'rss',
  'atom',
  'wasm',
  // documents/archives
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'csv',
  'txt',
  'md',
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  // media
  'mp3',
  'mp4',
  'webm',
  'ogg',
  'wav',
  'avi',
  'mov',
  'mkv',
  // fonts
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
]);

const NON_HTTP_SCHEME_RE = /^(?:mailto|tel|javascript|data|blob|ftp|file):/i;

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

function hasAssetExtension(pathname: string): boolean {
  const segment = pathname.split('/').pop() ?? '';
  const dot = segment.lastIndexOf('.');
  if (dot <= 0 || dot === segment.length - 1) return false;
  return SKIP_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

/**
 * Normaliza una URL absoluta al mismo origen (host normalizado ignorando
 * `www.`), sin hash y descartando esquemas no http(s), credenciales y
 * assets por extensión. Devuelve null si no pasa las reglas.
 */
export function normalizePageUrl(
  raw: string,
  originHost: string,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (NON_HTTP_SCHEME_RE.test(trimmed)) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;

  const expectedHost = normalizeHost(originHost);
  if (!expectedHost || normalizeHost(url.hostname) !== expectedHost) {
    return null;
  }
  if (hasAssetExtension(url.pathname)) return null;

  url.hash = '';
  return url.toString();
}

function extractSameOriginLinks(
  html: string,
  baseUrl: string,
  originHost: string,
): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*>/gi;
  let anchor: RegExpExecArray | null;
  while ((anchor = anchorRe.exec(html)) !== null) {
    const hrefMatch =
      /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(anchor[0]);
    if (!hrefMatch) continue;
    const rawHref = decodeHtmlEntities(
      hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '',
    ).trim();
    if (!rawHref || rawHref.startsWith('#')) continue;
    if (NON_HTTP_SCHEME_RE.test(rawHref)) continue;
    let resolved: URL;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }
    const normalized = normalizePageUrl(resolved.toString(), originHost);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    links.push(normalized);
  }
  return links;
}

// ------------------------------------------------------------
// Fetch acotado (redirects manuales + body limitado + timeouts)
// ------------------------------------------------------------

interface PageFetchOk {
  ok: true;
  url: string;
  html: string;
}

interface PageFetchFail {
  ok: false;
  error: string;
  totalTimedOut?: boolean;
}

type PageFetchResult = PageFetchOk | PageFetchFail;

function sanitizeReason(reason: string): string {
  const cleaned = reason
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return cleaned || 'error';
}

function errorFromException(err: unknown): string {
  if (err instanceof Error) return sanitizeReason(err.message || err.name);
  return sanitizeReason(String(err));
}

function pageError(url: string, reason: string): string {
  let label = url;
  try {
    const parsed = new URL(url);
    label = `${parsed.origin}${parsed.pathname}`;
  } catch {
    // keep url
  }
  return sanitizeReason(`${label}: ${reason}`);
}

function isAbortLike(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

async function readLimitedBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declaredHeader = res.headers.get('content-length');
  if (declaredHeader) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }

  if (!res.body) {
    const buffer = new Uint8Array(await res.arrayBuffer());
    return buffer.byteLength > maxBytes ? null : buffer;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel failure
        }
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release failure
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const charsetMatch = /charset\s*=\s*"?([^\s;"']+)/i.exec(contentType ?? '');
  const charset = charsetMatch?.[1]?.toLowerCase() || 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// ------------------------------------------------------------
// Crawl
// ------------------------------------------------------------

export async function crawlWebsite(
  rootUrl: string,
  options: WebCrawlOptions = {},
): Promise<WebCrawlResult> {
  const fetchImpl: WebCrawlFetchFn =
    options.fetchImpl ?? ((url, init) => pinnedFetch(url, init));
  const deliverable: WebCrawlDeliverableFn =
    options.isDeliverable ?? isDeliverableUrl;
  const maxPages = Math.max(
    1,
    Math.floor(options.maxPages ?? WEB_CRAWL_DEFAULT_MAX_PAGES),
  );
  const maxBytes = Math.max(
    1,
    Math.floor(options.maxBytes ?? WEB_CRAWL_DEFAULT_MAX_BYTES),
  );
  const pageTimeoutMs = Math.max(
    1,
    Math.floor(options.pageTimeoutMs ?? WEB_CRAWL_DEFAULT_PAGE_TIMEOUT_MS),
  );
  const totalTimeoutMs = Math.max(
    1,
    Math.floor(options.totalTimeoutMs ?? WEB_CRAWL_DEFAULT_TOTAL_TIMEOUT_MS),
  );
  const maxRedirects = Math.max(
    0,
    Math.floor(options.maxRedirects ?? WEB_CRAWL_DEFAULT_MAX_REDIRECTS),
  );
  const maxChars = Math.max(
    0,
    Math.floor(options.maxChars ?? WEB_CRAWL_DEFAULT_MAX_CHARS),
  );

  const pages: CrawledPage[] = [];
  const errors: string[] = [];
  let truncated = false;

  const rawRoot = typeof rootUrl === 'string' ? rootUrl.trim() : '';
  let parsedRoot: URL;
  try {
    parsedRoot = new URL(rawRoot);
  } catch {
    return { pages, errors: ['invalid URL'], truncated };
  }
  if (parsedRoot.protocol !== 'http:' && parsedRoot.protocol !== 'https:') {
    return { pages, errors: ['invalid URL protocol'], truncated };
  }
  const originHost = parsedRoot.hostname;
  const initialRoot = normalizePageUrl(parsedRoot.toString(), originHost);
  if (!initialRoot) {
    return { pages, errors: ['invalid URL'], truncated };
  }

  const totalController = new AbortController();
  let totalTimedOut = false;
  const totalTimer = setTimeout(() => {
    totalTimedOut = true;
    totalController.abort();
  }, totalTimeoutMs);

  const checkDeliverable = async (url: string): Promise<boolean> => {
    try {
      return Boolean(await deliverable(url));
    } catch {
      return false;
    }
  };

  const fetchPage = async (startUrl: string): Promise<PageFetchResult> => {
    let currentUrl = startUrl;
    let redirects = 0;
    const pageController = new AbortController();
    let pageTimedOut = false;
    const onTotalAbort = () => pageController.abort();
    if (totalController.signal.aborted) {
      pageController.abort();
    } else {
      totalController.signal.addEventListener('abort', onTotalAbort, {
        once: true,
      });
    }
    const pageTimer = setTimeout(() => {
      pageTimedOut = true;
      pageController.abort();
    }, pageTimeoutMs);

    const timedOutTotal = () =>
      totalTimedOut || totalController.signal.aborted;

    try {
      for (;;) {
        if (timedOutTotal()) {
          return { ok: false, error: 'timeout', totalTimedOut: true };
        }
        if (pageTimedOut) return { ok: false, error: 'timeout' };

        const validCurrent = normalizePageUrl(currentUrl, originHost);
        if (!validCurrent) {
          return {
            ok: false,
            error: redirects > 0 ? 'redirect outside origin' : 'invalid URL',
          };
        }
        currentUrl = validCurrent;
        if (!(await checkDeliverable(currentUrl))) {
          return { ok: false, error: 'destination not allowed' };
        }

        let res: Response;
        try {
          res = await fetchImpl(currentUrl, {
            method: 'GET',
            headers: {
              accept: 'text/html,application/xhtml+xml',
              'user-agent': 'ChatteoBot/1.0 (+https://chatteo.co/bot)',
            },
            redirect: 'manual',
            signal: pageController.signal,
          });
        } catch (err) {
          if (timedOutTotal()) {
            return { ok: false, error: 'timeout', totalTimedOut: true };
          }
          if (pageTimedOut || isAbortLike(err)) {
            return { ok: false, error: 'timeout' };
          }
          return { ok: false, error: errorFromException(err) };
        }

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) return { ok: false, error: `HTTP ${res.status}` };
          if (redirects >= maxRedirects) {
            return { ok: false, error: 'too many redirects' };
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            return { ok: false, error: 'invalid redirect' };
          }
          const normalizedNext = normalizePageUrl(nextUrl.toString(), originHost);
          if (!normalizedNext) {
            return { ok: false, error: 'redirect outside origin' };
          }
          currentUrl = normalizedNext;
          redirects += 1;
          continue;
        }

        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };

        const contentType = res.headers.get('content-type');
        const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
        if (mime !== 'text/html' && mime !== 'application/xhtml+xml') {
          return {
            ok: false,
            error: `unsupported content type${mime ? ` (${mime})` : ''}`,
          };
        }

        let bytes: Uint8Array | null;
        try {
          bytes = await readLimitedBytes(res, maxBytes);
        } catch (err) {
          if (timedOutTotal()) {
            return { ok: false, error: 'timeout', totalTimedOut: true };
          }
          if (pageTimedOut || isAbortLike(err)) {
            return { ok: false, error: 'timeout' };
          }
          return { ok: false, error: errorFromException(err) };
        }
        if (!bytes) return { ok: false, error: 'page too large' };

        return { ok: true, url: currentUrl, html: decodeBody(bytes, contentType) };
      }
    } finally {
      clearTimeout(pageTimer);
      totalController.signal.removeEventListener('abort', onTotalAbort);
    }
  };

  try {
    const rootResult = await fetchPage(initialRoot);
    if (!rootResult.ok) {
      if (rootResult.totalTimedOut) truncated = true;
      errors.push(pageError(initialRoot, rootResult.error));
      return { pages, errors, truncated };
    }

    const visited = new Set<string>([initialRoot, rootResult.url]);
    const rootText = extractHtmlText(rootResult.html, maxChars);
    pages.push({
      url: rootResult.url,
      title: rootText.title,
      text: rootText.text,
    });

    const links = extractSameOriginLinks(
      rootResult.html,
      rootResult.url,
      originHost,
    );

    for (const candidate of links) {
      if (visited.has(candidate)) continue;
      if (pages.length >= maxPages) {
        truncated = true;
        break;
      }
      if (totalController.signal.aborted) {
        truncated = true;
        break;
      }

      const result = await fetchPage(candidate);
      if (!result.ok) {
        if (result.totalTimedOut) {
          truncated = true;
          errors.push(pageError(candidate, result.error));
          break;
        }
        errors.push(pageError(candidate, result.error));
        visited.add(candidate);
        continue;
      }
      if (visited.has(result.url)) {
        visited.add(candidate);
        continue;
      }
      visited.add(candidate);
      visited.add(result.url);
      const extracted = extractHtmlText(result.html, maxChars);
      pages.push({
        url: result.url,
        title: extracted.title,
        text: extracted.text,
      });
    }

    return { pages, errors, truncated };
  } finally {
    clearTimeout(totalTimer);
  }
}
