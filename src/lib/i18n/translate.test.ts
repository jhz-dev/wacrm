import { describe, expect, it } from 'vitest';
import { getT } from './translate';

describe('getT', () => {
  it('reads the catalogue pinned by NEXT_PUBLIC_APP_LOCALE', () => {
    // La suite pinea el override inglés (vitest.config.ts) y el alias
    // @app-messages apunta a en.json — ambos deben ir de la mano. El
    // default español (sin env) lo cubren src/i18n/locale.test.ts y
    // src/i18n/request.test.ts.
    const t = getT('Sidebar');
    expect(t('pipelines')).toBe('Pipelines');
  });
});
