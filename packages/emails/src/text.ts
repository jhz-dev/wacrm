import type { EmailCopy } from './copy';
import type { AuthEmailType } from './types';

const FOOTER = 'chatteo · app.chatteo.co · chatteo.co';

export function buildEmailText(
  type: AuthEmailType,
  copy: EmailCopy,
  url?: string,
  code?: string
): string {
  const lines = [copy.heading, '', copy.greeting, '', copy.body, ''];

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
