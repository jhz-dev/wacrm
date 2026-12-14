import { describe, expect, it } from 'vitest';

import { renderAuthEmail, type AuthEmailType } from './index';

const URL = 'https://app.chatteo.co/auth/callback?token=test-token-123';
const CODE = '482913';

const LINK_TYPES: AuthEmailType[] = [
  'signup',
  'recovery',
  'invite',
  'magiclink',
  'email_change',
];

const SUBJECTS: Record<AuthEmailType, Record<'es' | 'en', string>> = {
  signup: {
    es: 'Confirma tu correo en chatteo',
    en: 'Confirm your email on chatteo',
  },
  recovery: {
    es: 'Restablece tu contraseña de chatteo',
    en: 'Reset your chatteo password',
  },
  invite: {
    es: 'Te invitaron a chatteo',
    en: 'You have been invited to chatteo',
  },
  magiclink: {
    es: 'Tu enlace para entrar a chatteo',
    en: 'Your link to sign in to chatteo',
  },
  email_change: {
    es: 'Confirma tu nuevo correo en chatteo',
    en: 'Confirm your new email on chatteo',
  },
  reauthentication: {
    es: 'Tu código de verificación de chatteo',
    en: 'Your chatteo verification code',
  },
};

const PLACEHOLDER_PATTERNS = [/\{\{/, /\}\}/, /<!--__/, /__[A-Z_]+__/, /\$\{/];

function expectNoPlaceholders(value: string) {
  for (const pattern of PLACEHOLDER_PATTERNS) {
    expect(value).not.toMatch(pattern);
  }
}

describe.each(LINK_TYPES)('%s template', (type) => {
  it.each(['es', 'en'] as const)('renders %s', (locale) => {
    const result = renderAuthEmail({ type, locale, url: URL });

    expect(result.subject).toBe(SUBJECTS[type][locale]);
    expect(result.html).toContain(`lang="${locale}"`);
    expect(result.html).toContain(URL);
    expect(result.html).toContain(`href="${URL}"`);
    expect(result.text).toContain(URL);
    expect(result.html).toContain('<!DOCTYPE html>');
    expect(result.html).toContain('max-width:600px');
    expect(result.html.toLowerCase()).not.toContain('<img');
    expectNoPlaceholders(result.subject);
    expectNoPlaceholders(result.html);
    expectNoPlaceholders(result.text);
  });
});

describe('reauthentication template', () => {
  it.each(['es', 'en'] as const)(
    'renders code without links in %s',
    (locale) => {
      const result = renderAuthEmail({
        type: 'reauthentication',
        locale,
        code: CODE,
      });

      expect(result.subject).toBe(SUBJECTS.reauthentication[locale]);
      expect(result.html).toContain(CODE);
      expect(result.html).not.toMatch(/<a\b/i);
      expect(result.html).not.toMatch(/href=/i);
      expect(result.text).toContain(CODE);
      expect(result.text).not.toContain('https://');
      expectNoPlaceholders(result.subject);
      expectNoPlaceholders(result.html);
      expectNoPlaceholders(result.text);
    }
  );
});

describe('brand shell', () => {
  it('uses the chatteo palette, wordmark and footer', () => {
    const { html } = renderAuthEmail({
      type: 'signup',
      locale: 'es',
      url: URL,
    });

    for (const color of ['#065F46', '#FFFBEB', '#92400E', '#D97706']) {
      expect(html).toContain(color);
    }
    expect(html).toContain('chatteo');
    expect(html).toContain('app.chatteo.co');
    expect(html).toContain('chatteo.co');
    expect(html).toContain('<table');
    expect(html).toContain('Inter');
    expect(html).toContain('color-scheme');
  });
});

describe('locale resolution', () => {
  it.each([
    ['es', 'es'],
    ['en', 'en'],
    ['pt', 'en'],
    ['ko', 'en'],
    ['fr', 'es'],
    ['', 'es'],
    [undefined, 'es'],
  ] as const)('locale %s resolves to %s', (locale, expected) => {
    const result = renderAuthEmail({ type: 'signup', locale, url: URL });
    const expectedLocale = locale === 'es' ? 'es' : expected;
    expect(result.subject).toBe(SUBJECTS.signup[expectedLocale]);
  });
});

describe('input validation', () => {
  it('throws when a link template has no url', () => {
    expect(() => renderAuthEmail({ type: 'signup' })).toThrow(/requires a url/);
  });

  it('throws when reauthentication has no code', () => {
    expect(() => renderAuthEmail({ type: 'reauthentication' })).toThrow(
      /requires a code/
    );
  });
});
