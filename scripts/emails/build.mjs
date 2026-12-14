import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EMAILS = path.join(ROOT, 'emails');
const DIST = path.join(EMAILS, 'dist');

const TEMPLATES = [
  'invite',
  'confirm-signup',
  'magic-link',
  'recovery',
  'change-email',
  'reauthentication',
];

const FOOTER_NOTES = {
  invite: 'Recibiste este correo porque te invitaron a chatteo.',
};
const DEFAULT_FOOTER_NOTE = 'Recibiste este correo porque tienes una cuenta en chatteo.';

function fill(template, map) {
  return template.replace(/<!--__[A-Z_]+__-->/g, (placeholder) => {
    if (!(placeholder in map)) {
      throw new Error(`Unresolved build placeholder: ${placeholder}`);
    }
    return map[placeholder];
  });
}

const [base, copyRaw] = await Promise.all([
  readFile(path.join(EMAILS, '_base.html'), 'utf8'),
  readFile(path.join(EMAILS, 'copy.json'), 'utf8'),
]);
const copy = JSON.parse(copyRaw);

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

const subjects = {};
for (const name of TEMPLATES) {
  const entry = copy[name];
  if (!entry?.subject_es || !entry?.preheader_es) {
    throw new Error(`Missing es copy for template: ${name}`);
  }
  const body = (await readFile(path.join(EMAILS, 'bodies', `${name}.html`), 'utf8')).trim();
  const html = fill(base, {
    '<!--__PREHEADER__-->': `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${entry.preheader_es}</div>`,
    '<!--__BODY__-->': body,
    '<!--__FOOTER_NOTE__-->': FOOTER_NOTES[name] ?? DEFAULT_FOOTER_NOTE,
  });
  await writeFile(path.join(DIST, `${name}.html`), html, 'utf8');
  subjects[name] = entry.subject_es;
}

await writeFile(
  path.join(DIST, 'subjects.json'),
  `${JSON.stringify(subjects, null, 2)}\n`,
  'utf8'
);

console.log(`Built ${TEMPLATES.length} templates + subjects.json in emails/dist`);
