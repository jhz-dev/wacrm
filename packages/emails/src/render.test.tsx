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
  'email_change_current',
];

const SUBJECTS: Record<AuthEmailType, Record<'es' | 'en', string>> = {
  signup: {
    es: 'Confirma tu correo en Chatteo',
    en: 'Confirm your email on Chatteo',
  },
  recovery: {
    es: 'Restablece tu contraseña de Chatteo',
    en: 'Reset your Chatteo password',
  },
  invite: {
    es: 'Te invitaron a Chatteo',
    en: 'You have been invited to Chatteo',
  },
  magiclink: {
    es: 'Tu enlace para entrar a Chatteo',
    en: 'Your link to sign in to Chatteo',
  },
  email_change: {
    es: 'Confirma tu nuevo correo en Chatteo',
    en: 'Confirm your new email on Chatteo',
  },
  email_change_current: {
    es: 'Se pidió cambiar el correo de tu cuenta en Chatteo',
    en: 'Someone requested to change your Chatteo account email',
  },
  reauthentication: {
    es: 'Tu código de verificación de Chatteo',
    en: 'Your Chatteo verification code',
  },
};

const PLACEHOLDER_PATTERNS = [/\{\{/, /\}\}/, /<!--__/, /__[A-Z_]+__/, /\$\{/];

function expectNoPlaceholders(value: string) {
  for (const pattern of PLACEHOLDER_PATTERNS) {
    expect(value).not.toMatch(pattern);
  }
}

describe.each(LINK_TYPES)('%s template', (type) => {
  it.each(['es', 'en'] as const)('renders %s', async (locale) => {
    const result = await renderAuthEmail({ type, locale, url: URL });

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
    async (locale) => {
      const result = await renderAuthEmail({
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

describe('email_change_current template', () => {
  it.each([
    ['es', 'nuevo correo'],
    ['en', 'new email'],
  ] as const)(
    'renders the current-address variant in %s without %s wording',
    async (locale, oldWording) => {
      const result = await renderAuthEmail({
        type: 'email_change_current',
        locale,
        url: URL,
      });

      expect(result.subject).toBe(SUBJECTS.email_change_current[locale]);
      expect(result.html).toContain(`href="${URL}"`);
      expect(result.html).toContain(URL);
      expect(result.text).toContain(URL);
      expect(result.subject.toLowerCase()).not.toContain(oldWording);
      expect(result.html.toLowerCase()).not.toContain(oldWording);
      expect(result.text.toLowerCase()).not.toContain(oldWording);
    }
  );
});

describe('personalized greeting', () => {
  it.each([
    ['es', 'Hola, María:'],
    ['en', 'Hi, María:'],
  ] as const)(
    'greets by name in html and text in %s',
    async (locale, expected) => {
      const result = await renderAuthEmail({
        type: 'signup',
        locale,
        url: URL,
        name: 'María',
      });

      expect(result.html).toContain(expected);
      expect(result.text).toContain(expected);
    }
  );

  it('greets by name for reauthentication too', async () => {
    const es = await renderAuthEmail({
      type: 'reauthentication',
      locale: 'es',
      code: CODE,
      name: 'María',
    });
    const en = await renderAuthEmail({
      type: 'reauthentication',
      locale: 'en',
      code: CODE,
      name: 'María',
    });

    expect(es.html).toContain('Hola, María:');
    expect(es.text).toContain('Hola, María:');
    expect(en.html).toContain('Hi, María:');
    expect(en.text).toContain('Hi, María:');
  });

  it('trims the name before greeting', async () => {
    const result = await renderAuthEmail({
      type: 'signup',
      locale: 'es',
      url: URL,
      name: '  María  ',
    });

    expect(result.html).toContain('Hola, María:');
    expect(result.text).toContain('Hola, María:');
  });

  it.each([
    ['es', 'Hola:', 'Hi,'],
    ['en', 'Hi:', 'Hola,'],
  ] as const)(
    'falls back to the default greeting in %s when name is missing or blank',
    async (locale, defaultGreeting, otherGreeting) => {
      for (const name of [undefined, '', '   ']) {
        const result = await renderAuthEmail({
          type: 'signup',
          locale,
          url: URL,
          name,
        });

        expect(result.html).toContain(`>${defaultGreeting}<`);
        expect(result.text).toContain(`\n${defaultGreeting}\n`);
        expect(result.html).not.toContain(otherGreeting);
        expect(result.text).not.toContain(otherGreeting);
      }
    }
  );
});

describe('brand shell', () => {
  it('uses the Chatteo palette, wordmark and footer', async () => {
    const { html } = await renderAuthEmail({
      type: 'signup',
      locale: 'es',
      url: URL,
    });

    for (const color of ['#065F46', '#FFFBEB', '#92400E', '#D97706']) {
      expect(html).toContain(color);
    }
    expect(html).toContain('Chatteo');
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
  ] as const)('locale %s resolves to %s', async (locale, expected) => {
    const result = await renderAuthEmail({ type: 'signup', locale, url: URL });
    const expectedLocale = locale === 'es' ? 'es' : expected;
    expect(result.subject).toBe(SUBJECTS.signup[expectedLocale]);
  });
});

describe('input validation', () => {
  it('throws when a link template has no url', async () => {
    await expect(renderAuthEmail({ type: 'signup' })).rejects.toThrow(
      /requires a url/
    );
  });

  it('throws when reauthentication has no code', async () => {
    await expect(renderAuthEmail({ type: 'reauthentication' })).rejects.toThrow(
      /requires a code/
    );
  });
});
