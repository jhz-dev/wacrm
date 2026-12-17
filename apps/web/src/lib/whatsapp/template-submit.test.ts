import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { TemplatePayload } from './template-validators';

type Write = {
  kind: 'insert' | 'update';
  row: Record<string, unknown>;
  filters: [string, string, unknown][];
};

const state = {
  writes: [] as Write[],
  existingTemplate: null as Record<string, unknown> | null,
  wabaConfig: { waba_id: 'waba-1', access_token: 'enc' } as Record<
    string,
    unknown
  > | null,
  lookupError: null as { message: string } | null,
  saveError: null as { message: string } | null,
};

function makeSupabaseMock() {
  function builder(table: string) {
    let write: Write | null = null;
    const result = () => {
      switch (table) {
        case 'whatsapp_config':
          return state.wabaConfig
            ? { data: state.wabaConfig, error: null }
            : { data: null, error: { message: 'no rows' } };
        case 'message_templates':
          if (write) {
            return {
              data: state.saveError
                ? null
                : { id: 'tpl-1', ...write.row },
              error: state.saveError,
            };
          }
          return {
            data: state.existingTemplate,
            error: state.lookupError,
          };
        default:
          return { data: null, error: null };
      }
    };
    const b: Record<string, unknown> = {};
    b.select = vi.fn(() => b);
    for (const op of ['eq', 'is']) {
      b[op] = vi.fn((column: string, value: unknown) => {
        write?.filters.push([op, column, value]);
        return b;
      });
    }
    for (const kind of ['insert', 'update'] as const) {
      b[kind] = vi.fn((row: Record<string, unknown>) => {
        write = { kind, row, filters: [] };
        state.writes.push(write);
        return b;
      });
    }
    b.single = vi.fn(async () => result());
    b.maybeSingle = vi.fn(async () => result());
    return b;
  }
  return { from: vi.fn((table: string) => builder(table)) };
}

const submitMessageTemplate = vi.fn();
const ensureMediaHeaderHandle = vi.fn();

vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: (...args: unknown[]) => submitMessageTemplate(...args),
}));

vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: (...args: unknown[]) => ensureMediaHeaderHandle(...args),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'token'),
}));

import { submitTemplatePayload } from './template-submit';

const payload: TemplatePayload = {
  name: 'order_ready',
  category: 'Utility',
  language: 'es_CO',
  body_text: 'Hola {{1}}, tu pedido está listo.',
  sample_values: { body: ['Ana'] },
};

function run(overrides: Partial<TemplatePayload> = {}) {
  return submitTemplatePayload({
    supabase: makeSupabaseMock() as unknown as SupabaseClient,
    accountId: 'acct-1',
    userId: 'user-1',
    payload: { ...payload, ...overrides },
  });
}

beforeEach(() => {
  state.writes = [];
  state.existingTemplate = null;
  state.wabaConfig = { waba_id: 'waba-1', access_token: 'enc' };
  state.lookupError = null;
  state.saveError = null;
  submitMessageTemplate.mockReset();
  ensureMediaHeaderHandle.mockReset();
  ensureMediaHeaderHandle.mockResolvedValue(undefined);
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('submitTemplatePayload', () => {
  it('rejects Authentication and invalid payloads before touching the DB', async () => {
    const auth = await run({ category: 'Authentication' });
    expect(auth.kind).toBe('validation_error');

    const invalid = await run({ body_text: 'Hola {{1}} {{3}}' });
    expect(invalid.kind).toBe('validation_error');
    expect(state.writes).toHaveLength(0);
  });

  it('reports already_exists for a linked/non-draft row without calling Meta', async () => {
    state.existingTemplate = {
      id: 'tpl-existing',
      status: 'APPROVED',
      meta_template_id: 'meta-1',
    };
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');

    const result = await run();

    expect(result).toEqual({
      kind: 'already_exists',
      template: state.existingTemplate,
    });
    expect(submitMessageTemplate).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(0);
  });

  it('dry-run inserts a synthetic PENDING row without Meta network calls', async () => {
    const result = await run();

    expect(result.kind).toBe('submitted');
    if (result.kind === 'submitted') {
      expect(result.dryRun).toBe(true);
      expect(String(result.template.meta_template_id)).toMatch(/^dry-run-/);
      expect(result.template.status).toBe('PENDING');
    }
    expect(submitMessageTemplate).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0].kind).toBe('insert');
  });

  it('re-submits an unsubmitted draft in place without rewriting its author', async () => {
    state.existingTemplate = {
      id: 'tpl-draft',
      status: 'DRAFT',
      meta_template_id: null,
    };

    const result = await run();

    expect(result.kind).toBe('submitted');
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0].kind).toBe('update');
    expect(state.writes[0].row).not.toHaveProperty('user_id');
  });

  it('returns credentials_error with the actionable reason when WABA is missing', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
    state.wabaConfig = null;

    const result = await run();

    expect(result.kind).toBe('credentials_error');
    if (result.kind === 'credentials_error') {
      expect(result.reason).toBe('not_configured');
      expect(result.response.status).toBe(400);
    }
    expect(state.writes).toHaveLength(0);
  });

  it('returns header_error when media header handling fails', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
    ensureMediaHeaderHandle.mockRejectedValue(new Error('bad media'));

    const result = await run();

    expect(result).toEqual({ kind: 'header_error', message: 'bad media' });
    expect(state.writes).toHaveLength(0);
  });

  it('persists submission_error on Meta failure and flags 429', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
    submitMessageTemplate.mockRejectedValue(new Error('Meta API error: 429'));

    const result = await run();

    expect(result.kind).toBe('meta_error');
    if (result.kind === 'meta_error') {
      expect(result.rateLimited).toBe(true);
      expect(result.rawMessage).toBe('Meta API error: 429');
    }
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0].row).toMatchObject({
      status: 'DRAFT',
      meta_template_id: null,
      submission_error: 'Meta API error: 429',
    });
  });

  it('returns save_error with the Meta template id when local persistence fails', async () => {
    state.saveError = { message: 'db down' };

    const result = await run();

    expect(result.kind).toBe('save_error');
    if (result.kind === 'save_error') {
      expect(result.message).toBe('db down');
      expect(result.metaTemplateId).toMatch(/^dry-run-/);
    }
  });

  it('returns lookup_error when the existing-template lookup fails', async () => {
    state.lookupError = { message: 'db down' };

    const result = await run();

    expect(result.kind).toBe('lookup_error');
  });
});
