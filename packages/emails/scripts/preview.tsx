import { createServer } from 'node:http';

import { renderAuthEmail } from '../src/index';
import type { AuthEmailType } from '../src/index';

const TYPES: AuthEmailType[] = [
  'signup',
  'recovery',
  'invite',
  'magiclink',
  'email_change',
  'email_change_current',
  'reauthentication',
];

const PORT = Number(process.env.PORT || 3100);
const DEMO_URL = (type: string) =>
  `https://app.chatteo.co/auth/callback?token_hash=demo&type=${type}`;

async function renderFor(type: AuthEmailType, locale: string) {
  return renderAuthEmail({
    type,
    locale,
    url: DEMO_URL(type),
    code: '482913',
    name: 'María',
  });
}

function page(type: AuthEmailType, mobile: boolean, locale: string) {
  const link = (t: AuthEmailType) =>
    `/?t=${t}${mobile ? '&mobile=1' : ''}${locale !== 'es' ? `&locale=${locale}` : ''}`;
  const tabs = TYPES.map(
    (t) =>
      `<a href="${link(t)}" style="padding:6px 10px;border-radius:8px;text-decoration:none;font-size:13px;color:#fff;background:${
        t === type ? '#065F46' : '#1a1a1a'
      }">${t}</a>`,
  ).join('');
  const toggle = `/?t=${type}${mobile ? '' : '&mobile=1'}${locale !== 'es' ? `&locale=${locale}` : ''}`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>chatteo · emails · ${type}</title></head>
<body style="margin:0;font-family:system-ui,sans-serif;background:#0b0b0b;color:#eee">
<header style="display:flex;gap:8px;padding:12px 16px;align-items:center;flex-wrap:wrap;border-bottom:1px solid #222">
  <strong style="margin-right:8px">Chatteo emails</strong>${tabs}
  <span style="margin-left:auto;display:flex;gap:8px">
    <a href="${toggle}" style="color:#9ca3af;font-size:12px">ver en ${mobile ? 'desktop' : 'mobile 390'}</a>
    <a href="/raw?t=${type}&locale=${locale}" target="_blank" style="color:#9ca3af;font-size:12px">abrir HTML</a>
  </span>
</header>
<main style="padding:24px;display:flex;justify-content:center">
  <iframe title="${type}" src="/raw?t=${type}&locale=${locale}" style="width:${
    mobile ? 390 : 660
  }px;height:calc(100vh - 118px);border:1px solid #222;border-radius:12px;background:#fff"></iframe>
</main></body></html>`;
}

createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const requested = url.searchParams.get('t') as AuthEmailType | null;
  const type = requested && TYPES.includes(requested) ? requested : 'signup';
  const locale = url.searchParams.get('locale') || 'es';
  const mobile = url.searchParams.get('mobile') === '1';

  try {
    if (url.pathname === '/raw') {
      const { html, subject } = await renderFor(type, locale);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-email-subject': encodeURIComponent(subject),
      });
      res.end(html);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(type, mobile, locale));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(String(err));
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[emails preview] http://localhost:${PORT}`);
});
