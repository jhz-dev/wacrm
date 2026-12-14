import { renderToStaticMarkup } from 'react-dom/server';

import { EMAIL_COPY, resolveEmailLocale } from './copy';
import { AuthEmail } from './templates';
import { buildEmailText } from './text';
import type { RenderAuthEmailInput, RenderedAuthEmail } from './types';

export function renderAuthEmail(
  input: RenderAuthEmailInput
): RenderedAuthEmail {
  const locale = resolveEmailLocale(input.locale);
  const copy = EMAIL_COPY[locale][input.type];

  if (input.type === 'reauthentication') {
    if (!input.code) {
      throw new Error('reauthentication email requires a code');
    }
    const html = `<!DOCTYPE html>${renderToStaticMarkup(
      <AuthEmail
        type={input.type}
        locale={locale}
        copy={copy}
        code={input.code}
        name={input.name}
      />
    )}`;
    return {
      subject: copy.subject,
      html,
      text: buildEmailText(
        input.type,
        copy,
        undefined,
        input.code,
        input.name
      ),
    };
  }

  if (!input.url) {
    throw new Error(`${input.type} email requires a url`);
  }

  const html = `<!DOCTYPE html>${renderToStaticMarkup(
    <AuthEmail
      type={input.type}
      locale={locale}
      copy={copy}
      url={input.url}
      name={input.name}
    />
  )}`;
  return {
    subject: copy.subject,
    html,
    text: buildEmailText(input.type, copy, input.url, undefined, input.name),
  };
}
