import { resolveGreeting } from './copy';
import type { EmailCopy } from './copy';
import type { AuthEmailType } from './types';

const FOOTER = 'Chatteo · app.chatteo.co · chatteo.co';

export function buildEmailText(
  type: AuthEmailType,
  copy: EmailCopy,
  url?: string,
  code?: string,
  name?: string
): string {
  const lines = [
    copy.heading,
    '',
    resolveGreeting(copy.greeting, name),
    '',
    copy.body,
    '',
  ];

  if (type === 'reauthentication') {
    lines.push(code ?? '', '');
  } else {
    lines.push(
      `${copy.cta ?? ''}: ${url ?? ''}`,
      '',
      copy.fallback ?? '',
      url ?? '',
      ''
    );
  }

  lines.push(copy.footerNote, '', FOOTER);
  return lines.join('\n');
}
