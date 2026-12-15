import { describe, expect, it } from 'vitest';

import type { PinnedFetchInit } from '@/lib/webhooks/pinned-fetch';
import {
  WEB_CRAWL_DEFAULT_MAX_PAGES,
  crawlWebsite,
  extractHtmlText,
  normalizePageUrl,
  type WebCrawlFetchFn,
} from './web-crawl';

function htmlResponse(
  body: string,
  init: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: {
      'content-type': init.contentType ?? 'text/html; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}

function makeFetcher(
  routes: Record<
    string,
    (url: string, init: PinnedFetchInit) => Response | Promise<Response>
  >,
) {
  const calls: string[] = [];
  const fetchImpl: WebCrawlFetchFn = async (url, init) => {
    calls.push(url);
    const handler = routes[url];
    if (!handler) {
      return htmlResponse('not found', { status: 404 });
    }
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

function fastOptions(extra: Record<string, unknown> = {}) {
  return {
    isDeliverable: async () => true,
    pageTimeoutMs: 500,
    totalTimeoutMs: 2000,
    ...extra,
  };
}

function hangingFetch(
  url: string,
  init: PinnedFetchInit,
): Promise<Response> {
  void url;
  return new Promise<Response>((_resolve, reject) => {
    const abort = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (init.signal?.aborted) {
      abort();
      return;
    }
    init.signal?.addEventListener('abort', abort, { once: true });
  });
}

describe('extractHtmlText', () => {
  it('quita bloques ignorados, prefiere <main>, decodifica entidades y colapsa whitespace', () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>  Mi Negocio &amp; Caf&eacute;  </title>
          <style>.x{color:red}</style>
          <script>const secreto = "no debe aparecer";</script>
        </head>
        <body>
          <header>Cabecera fuera del main</header>
          <noscript>Sin JS</noscript>
          <svg><text>grafico</text></svg>
          <template><p>plantilla</p></template>
          <main>
            <h1>Bienvenidos</h1>
            <p>Hola&nbsp;&nbsp;  mundo &aacute; &#233; &#x21;</p>
          </main>
          <footer>Pie fuera del main</footer>
        </body>
      </html>`;
    expect(extractHtmlText(html)).toEqual({
      title: 'Mi Negocio & Café',
      text: 'Bienvenidos Hola mundo á é !',
    });
  });

  it('cae a <h1>, <article> o <body> cuando faltan title/main', () => {
    expect(
      extractHtmlText('<body><article><h1>T&iacute;tulo</h1><p>Texto</p></article></body>'),
    ).toEqual({ title: 'Título', text: 'Título Texto' });
    expect(extractHtmlText('<body><p>Solo body</p></body>')).toEqual({
      title: '',
      text: 'Solo body',
    });
    expect(
      extractHtmlText('<p>Sin body ni title &lt;ok&gt;</p>'),
    ).toEqual({ title: '', text: 'Sin body ni title <ok>' });
  });

  it('limita el texto a 12000 caracteres por defecto', () => {
    const { text } = extractHtmlText(`<body>${'a'.repeat(13_000)}</body>`);
    expect(text).toHaveLength(12_000);
    const custom = extractHtmlText('<body>abcdef</body>', 3);
    expect(custom.text).toBe('abc');
  });
});

describe('normalizePageUrl', () => {
  it('acepta mismo host normalizado sin www y quita hash', () => {
    expect(
      normalizePageUrl('https://www.example.com/about#team', 'example.com'),
    ).toBe('https://www.example.com/about');
    expect(
      normalizePageUrl('https://example.com/about/', 'www.example.com'),
    ).toBe('https://example.com/about/');
    expect(normalizePageUrl('https://example.com', 'example.com')).toBe(
      'https://example.com/',
    );
  });

  it('rechaza otro host, esquemas no http, credenciales, hash y assets', () => {
    for (const raw of [
      'https://shop.example.com/x',
      'https://other.example/x',
      'https://user:pass@example.com/x',
      'mailto:hola@example.com',
      'tel:+573001112233',
      'javascript:alert(1)',
      '#arriba',
      'https://example.com/logo.png',
      'https://example.com/app.js?v=1',
      'https://example.com/menu.pdf',
      'https://example.com/estilos.css',
      '/relative-path',
      'not a url',
    ]) {
      expect(normalizePageUrl(raw, 'example.com'), raw).toBeNull();
    }
  });
});

describe('crawlWebsite', () => {
  it('crawlea raíz + links same-origin de la raíz (depth 1) con dedupe', async () => {
    const { fetchImpl, calls } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse(`
          <html><head><title>Inicio</title></head>
          <body><main>
            Bienvenidos
            <a href="/about">Nosotros</a>
            <a href="/about#equipo">Dup con hash</a>
            <a href="https://www.example.com/contact#form">Contacto</a>
            <a href="https://other.example/externo">Externo</a>
            <a href="mailto:hola@example.com">Mail</a>
            <a href="tel:+571234">Tel</a>
            <a href="#top">Top</a>
            <a href="/logo.png">Logo</a>
            <a href="/menu.pdf">PDF</a>
          </main></body></html>`),
      'https://example.com/about': () =>
        htmlResponse(
          '<html><head><title>Nosotros</title></head><body><main>Sobre nosotros <a href="/deep">Deep</a></main></body></html>',
        ),
      'https://www.example.com/contact': () =>
        htmlResponse(
          '<html><body><article><h1>Contacto</h1><p>Escr&iacute;benos</p></article></body></html>',
        ),
    });

    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl,
    });

    expect(result.errors).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.pages).toEqual([
      {
        url: 'https://example.com/',
        title: 'Inicio',
        text: 'Bienvenidos Nosotros Dup con hash Contacto Externo Mail Tel Top Logo PDF',
      },
      {
        url: 'https://example.com/about',
        title: 'Nosotros',
        text: 'Sobre nosotros Deep',
      },
      {
        url: 'https://www.example.com/contact',
        title: 'Contacto',
        text: 'Contacto Escríbenos',
      },
    ]);
    // Depth 1: los links dentro de /about no se siguen.
    expect(calls).not.toContain('https://example.com/deep');
    expect(calls).toEqual([
      'https://example.com/',
      'https://example.com/about',
      'https://www.example.com/contact',
    ]);
    // /contact#form se normalizó sin hash.
    expect(calls.some((c) => c.includes('#'))).toBe(false);
  });

  it('limita a 8 páginas TOTALES (incluida la raíz) y marca truncated', async () => {
    const links = Array.from(
      { length: 9 },
      (_, i) => `<a href="/p${i + 1}">P${i + 1}</a>`,
    ).join('');
    const routes: Record<string, () => Response> = {
      'https://example.com/': () =>
        htmlResponse(`<html><body><main>${links}</main></body></html>`),
    };
    for (let i = 1; i <= 9; i++) {
      routes[`https://example.com/p${i}`] = () =>
        htmlResponse(`<html><body><main>Pagina ${i}</main></body></html>`);
    }
    const { fetchImpl, calls } = makeFetcher(routes);

    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl,
    });

    expect(WEB_CRAWL_DEFAULT_MAX_PAGES).toBe(8);
    expect(result.pages).toHaveLength(8);
    expect(result.pages[0].url).toBe('https://example.com/');
    expect(result.pages[7].url).toBe('https://example.com/p7');
    expect(result.truncated).toBe(true);
    expect(result.errors).toEqual([]);
    expect(calls).toHaveLength(8);
  });

  it('respeta un maxPages personalizado sin marcar truncated si no sobran links', async () => {
    const { fetchImpl } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('<html><body><main><a href="/a">A</a></main></body></html>'),
      'https://example.com/a': () =>
        htmlResponse('<html><body><main>A</main></body></html>'),
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      maxPages: 2,
      fetchImpl,
    });
    expect(result.pages).toHaveLength(2);
    expect(result.truncated).toBe(false);
  });

  it('sigue redirects same-origin revalidando isDeliverable en cada hop', async () => {
    const checked: string[] = [];
    const { fetchImpl, calls } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('', { status: 301, headers: { location: '/home' } }),
      'https://example.com/home': () =>
        htmlResponse(
          '<html><head><title>Home</title></head><body><main>Inicio</main></body></html>',
        ),
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl,
      isDeliverable: async (url) => {
        checked.push(url);
        return true;
      },
    });
    expect(result.errors).toEqual([]);
    expect(result.pages).toEqual([
      { url: 'https://example.com/home', title: 'Home', text: 'Inicio' },
    ]);
    expect(calls).toEqual(['https://example.com/', 'https://example.com/home']);
    expect(checked).toEqual([
      'https://example.com/',
      'https://example.com/home',
    ]);
  });

  it('corta redirects después de 3 hops', async () => {
    const { fetchImpl, calls } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('', { status: 302, headers: { location: '/r1' } }),
      'https://example.com/r1': () =>
        htmlResponse('', { status: 302, headers: { location: '/r2' } }),
      'https://example.com/r2': () =>
        htmlResponse('', { status: 302, headers: { location: '/r3' } }),
      'https://example.com/r3': () =>
        htmlResponse('', { status: 302, headers: { location: '/r4' } }),
      'https://example.com/r4': () =>
        htmlResponse('<html><body><main>No llega</main></body></html>'),
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl,
    });
    expect(result.pages).toEqual([]);
    expect(result.errors).toEqual([
      'https://example.com/: too many redirects',
    ]);
    expect(calls).toEqual([
      'https://example.com/',
      'https://example.com/r1',
      'https://example.com/r2',
      'https://example.com/r3',
    ]);
  });

  it('rechaza redirects fuera de origen sin fetchear el destino', async () => {
    const { fetchImpl, calls } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('', {
          status: 302,
          headers: { location: 'https://evil.example/phish' },
        }),
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl,
    });
    expect(result.pages).toEqual([]);
    expect(result.errors).toEqual([
      'https://example.com/: redirect outside origin',
    ]);
    expect(calls).toEqual(['https://example.com/']);
  });

  it('rechaza destinos no deliverable (raíz, redirect y links) antes de fetchear', async () => {
    // Raíz privada.
    const root = makeFetcher({
      'http://127.0.0.1/': () =>
        htmlResponse('<html><body>interno</body></html>'),
    });
    const rootDeliverable: string[] = [];
    const rootResult = await crawlWebsite('http://127.0.0.1/', {
      ...fastOptions(),
      fetchImpl: root.fetchImpl,
      isDeliverable: async (url) => {
        rootDeliverable.push(url);
        return false;
      },
    });
    expect(rootResult.pages).toEqual([]);
    expect(rootResult.errors).toEqual([
      'http://127.0.0.1/: destination not allowed',
    ]);
    expect(root.calls).toEqual([]);
    expect(rootDeliverable).toEqual(['http://127.0.0.1/']);

    // Redirect a host no deliverable.
    const redirect = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('', { status: 302, headers: { location: '/private' } }),
      'https://example.com/private': () =>
        htmlResponse('<html><body>privado</body></html>'),
    });
    const redirectResult = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl: redirect.fetchImpl,
      isDeliverable: async (url) => url !== 'https://example.com/private',
    });
    expect(redirectResult.pages).toEqual([]);
    expect(redirectResult.errors).toEqual([
      'https://example.com/: destination not allowed',
    ]);
    expect(redirect.calls).toEqual(['https://example.com/']);

    // Link a destino no deliverable.
    const link = makeFetcher({
      'https://example.com/': () =>
        htmlResponse(
          '<html><body><main>Raiz <a href="/interno">Interno</a></main></body></html>',
        ),
      'https://example.com/interno': () =>
        htmlResponse('<html><body>secreto</body></html>'),
    });
    const linkResult = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl: link.fetchImpl,
      isDeliverable: async (url) => url === 'https://example.com/',
    });
    expect(linkResult.pages.map((p) => p.url)).toEqual([
      'https://example.com/',
    ]);
    expect(linkResult.errors).toEqual([
      'https://example.com/interno: destination not allowed',
    ]);
    expect(link.calls).toEqual(['https://example.com/']);
  });

  it('solo acepta Content-Type HTML/XHTML y corta páginas > maxBytes', async () => {
    const wrongType = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('%PDF-1.4', { contentType: 'application/pdf' }),
    });
    const wrongTypeResult = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl: wrongType.fetchImpl,
    });
    expect(wrongTypeResult.pages).toEqual([]);
    expect(wrongTypeResult.errors[0]).toContain(
      'unsupported content type (application/pdf)',
    );

    const xhtml = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('<html><body><main>XHTML ok</main></body></html>', {
          contentType: 'application/xhtml+xml; charset=utf-8',
        }),
    });
    const xhtmlResult = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl: xhtml.fetchImpl,
    });
    expect(xhtmlResult.pages[0].text).toBe('XHTML ok');

    const declaredLarge = makeFetcher({
      'https://example.com/': () =>
        htmlResponse('<html><body>chico</body></html>', {
          headers: { 'content-length': '9999999' },
        }),
    });
    const declaredResult = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl: declaredLarge.fetchImpl,
    });
    expect(declaredResult.pages).toEqual([]);
    expect(declaredResult.errors).toEqual([
      'https://example.com/: page too large',
    ]);

    const bodyLarge = makeFetcher({
      'https://example.com/': () =>
        htmlResponse(`<html><body>${'x'.repeat(200)}</body></html>`),
    });
    const bodyResult = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      maxBytes: 32,
      fetchImpl: bodyLarge.fetchImpl,
    });
    expect(bodyResult.pages).toEqual([]);
    expect(bodyResult.errors).toEqual([
      'https://example.com/: page too large',
    ]);
  });

  it('rechaza esquemas no http/https y URLs inválidas', async () => {
    const { fetchImpl, calls } = makeFetcher({});
    for (const url of ['ftp://example.com/file', 'not-a-url', 'file:///etc/passwd']) {
      const result = await crawlWebsite(url, { ...fastOptions(), fetchImpl });
      expect(result.pages).toEqual([]);
      expect(result.errors.length).toBeGreaterThan(0);
    }
    expect(calls).toEqual([]);
  });

  it('timeout por página reporta error y sigue con la siguiente', async () => {
    const { fetchImpl } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse(
          '<html><body><main>Raiz <a href="/slow">Slow</a> <a href="/ok">Ok</a></main></body></html>',
        ),
      'https://example.com/slow': hangingFetch,
      'https://example.com/ok': () =>
        htmlResponse(
          '<html><head><title>Ok</title></head><body><main>Listo</main></body></html>',
        ),
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions({ pageTimeoutMs: 30, totalTimeoutMs: 1000 }),
      fetchImpl,
    });
    expect(result.pages.map((p) => p.url)).toEqual([
      'https://example.com/',
      'https://example.com/ok',
    ]);
    expect(result.errors).toEqual(['https://example.com/slow: timeout']);
    expect(result.truncated).toBe(false);
  });

  it('deadline total corta el crawl best-effort y marca truncated', async () => {
    const { fetchImpl } = makeFetcher({
      'https://example.com/': () =>
        htmlResponse(
          '<html><body><main>Raiz <a href="/slow">Slow</a></main></body></html>',
        ),
      'https://example.com/slow': hangingFetch,
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions({ pageTimeoutMs: 1000, totalTimeoutMs: 30 }),
      fetchImpl,
    });
    expect(result.pages.map((p) => p.url)).toEqual([
      'https://example.com/',
    ]);
    expect(result.errors).toEqual(['https://example.com/slow: timeout']);
    expect(result.truncated).toBe(true);
  });

  it('timeout de la raíz devuelve errors sin lanzar', async () => {
    const { fetchImpl, calls } = makeFetcher({
      'https://example.com/': hangingFetch,
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions({ pageTimeoutMs: 25, totalTimeoutMs: 500 }),
      fetchImpl,
    });
    expect(result.pages).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.errors).toEqual(['https://example.com/: timeout']);
    expect(calls).toEqual(['https://example.com/']);
  });

  it('sanitiza errores de fetch y no propaga excepciones', async () => {
    const { fetchImpl } = makeFetcher({
      'https://example.com/': () => {
        throw new Error('boom\ncon control');
      },
    });
    const result = await crawlWebsite('https://example.com/', {
      ...fastOptions(),
      fetchImpl,
    });
    expect(result.pages).toEqual([]);
    expect(result.errors).toEqual([
      'https://example.com/: boom con control',
    ]);
  });
});
