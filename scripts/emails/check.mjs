import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'emails', 'dist');

const TEMPLATES = [
  'invite',
  'confirm-signup',
  'magic-link',
  'recovery',
  'change-email',
  'reauthentication',
];

const FORBIDDEN = [
  [/<style\b/i, 'contains <style>'],
  [/<link\b/i, 'contains <link> / external CSS'],
  [/<script\b/i, 'contains <script>'],
  [/<img\b/i, 'contains <img>'],
  [/<svg\b/i, 'contains <svg>'],
  [/display\s*:\s*flex\b/i, 'uses display:flex'],
  [/display\s*:\s*grid\b/i, 'uses display:grid'],
  [/position\s*:/i, 'uses position'],
  [/@import\b/i, 'uses @import'],
  [/\brel\s*=\s*["'][^"']*stylesheet/i, 'external CSS'],
];

const REQUIRED_HEX = ['#065F46', '#FFFBEB', '#92400E', '#D97706'];
const ALLOWED_VAR = /^\.(ConfirmationURL|TokenHash|Token|SiteURL|Email|NewEmail|RedirectTo)$/;
const BUILD_PLACEHOLDER = /<!--__[A-Z_]+__-->/;

const errors = [];

let files;
try {
  files = await readdir(DIST);
} catch {
  console.error('FAIL: emails/dist not found. Run: node scripts/emails/build.mjs');
  process.exit(1);
}

for (const name of TEMPLATES) {
  const filename = `${name}.html`;
  const filepath = path.join(DIST, filename);
  if (!files.includes(filename)) {
    errors.push(`${filename}: missing generated file`);
    continue;
  }
  const html = await readFile(filepath, 'utf8');
  const fail = (msg) => errors.push(`${filename}: ${msg}`);

  if (html.length > 102 * 1024) fail(`exceeds Gmail clipping limit (${html.length} bytes)`);
  if (!html.includes('<!DOCTYPE html')) fail('missing doctype');
  if (!html.includes('lang="es"')) fail('missing lang="es"');
  if (!/width="600"/.test(html)) fail('missing width="600"');
  if (!html.includes('max-width:600px')) fail('missing max-width:600px');

  for (const [pattern, message] of FORBIDDEN) {
    if (pattern.test(html)) fail(message);
  }
  for (const hex of REQUIRED_HEX) {
    if (!html.includes(hex)) fail(`missing brand color ${hex}`);
  }
  if (!html.includes('app.chatteo.co')) fail('missing footer app.chatteo.co');
  if (!html.includes('chatteo.co')) fail('missing footer chatteo.co');
  if (!html.includes('Recibiste este correo porque')) fail('missing footer note');
  if (BUILD_PLACEHOLDER.test(html)) fail('unresolved build placeholder');
  if (/\b__[A-Z_]+__\b/.test(html)) fail('unresolved double-underscore placeholder');

  const opens = (html.match(/\{\{/g) ?? []).length;
  const closes = (html.match(/\}\}/g) ?? []).length;
  if (opens !== closes) fail(`unbalanced Go template tokens ({{=${opens}, }}=${closes})`);
  for (const match of html.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    if (!ALLOWED_VAR.test(`.${match[1].replace(/^\./, '')}`)) {
      fail(`unresolved placeholder {{ ${match[1]} }}`);
    }
  }
  const stripped = html.replace(/\{\{[\s\S]*?\}\}/g, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    fail('unbalanced Go template tokens');
  }
}

let subjects;
try {
  subjects = JSON.parse(await readFile(path.join(DIST, 'subjects.json'), 'utf8'));
} catch {
  errors.push('subjects.json: missing or invalid JSON');
}
if (subjects) {
  for (const name of TEMPLATES) {
    if (typeof subjects[name] !== 'string' || !subjects[name].trim()) {
      errors.push(`subjects.json: missing subject for ${name}`);
    }
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`FAIL ${error}`);
  console.error(`\n${errors.length} validation error(s).`);
  process.exit(1);
}

console.log(`OK: ${TEMPLATES.length} templates and subjects.json validated.`);
