/**
 * Static verification of migration 114 (admin app foundation) and its CI
 * checks/docs. Functional behavior is covered by
 * supabase/ci/admin-app-checks.sql against a live/local Postgres.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '@/test/repo-root';

const root = repoRoot();
const migrationsDir = join(root, 'supabase', 'migrations');
const MIGRATION_NAME = '114_admin_app.sql';
const migration = readFileSync(join(migrationsDir, MIGRATION_NAME), 'utf8');
const verifySchema = readFileSync(
  join(root, 'supabase', 'ci', 'verify-schema.sql'),
  'utf8'
);
const checksPath = join(root, 'supabase', 'ci', 'admin-app-checks.sql');
const checks = readFileSync(checksPath, 'utf8');
const docsPath = join(root, 'docs', 'admin-app.md');
const docs = readFileSync(docsPath, 'utf8');

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ').toLowerCase();
}

const n = norm(migration);

describe('114_admin_app migration', () => {
  it('is sequential after 113', () => {
    const names = readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^113_/);
  });

  it('creates platform_admins with the three-role check and cascade/set-null FKs', () => {
    expect(n).toContain('create table if not exists public.platform_admins');
    expect(n).toMatch(
      /user_id uuid primary key references auth\.users\(id\) on delete cascade/
    );
    expect(n).toMatch(/role text not null/);
    expect(n).toMatch(
      /check \(role in \('superadmin', 'support', 'viewer'\)\)/
    );
    expect(n).toMatch(
      /created_by uuid references auth\.users\(id\) on delete set null/
    );
    expect(n).toContain('created_at timestamptz not null default now()');
    expect(n).toContain('updated_at timestamptz not null default now()');
    expect(n).toMatch(
      /drop trigger if exists set_updated_at on public\.platform_admins; create trigger set_updated_at before update on public\.platform_admins/
    );
  });

  it('creates admin_audit_log with snapshots and created_at index', () => {
    expect(n).toContain('create table if not exists public.admin_audit_log');
    expect(n).toMatch(
      /actor_user_id uuid references auth\.users\(id\) on delete set null/
    );
    for (const column of [
      'action text not null',
      'entity text not null',
      'entity_key text',
      'before jsonb',
      'after jsonb',
      'created_at timestamptz not null default now()',
    ]) {
      expect(n).toContain(column);
    }
    expect(n).toContain(
      'create index if not exists idx_admin_audit_log_created_at on public.admin_audit_log (created_at desc)'
    );
  });

  it('enables RLS with zero policies and grants only service_role', () => {
    expect(n).toContain(
      'alter table public.platform_admins enable row level security'
    );
    expect(n).toContain(
      'alter table public.admin_audit_log enable row level security'
    );
    expect(n).not.toContain('create policy');
    expect(n).toMatch(
      /revoke all on table public\.platform_admins from public, anon, authenticated/
    );
    expect(n).toMatch(
      /revoke all on table public\.admin_audit_log from public, anon, authenticated/
    );
    for (const table of ['platform_admins', 'admin_audit_log']) {
      expect(n).toContain(
        `grant select, insert, update, delete on table public.${table} to service_role`
      );
    }
  });

  it('is expand-only/idempotent and has no hardcoded admin email seeds', () => {
    expect(n).not.toMatch(/drop\s+table/i);
    expect(n).not.toMatch(/drop\s+column/i);
    expect(n).not.toMatch(/delete\s+from/i);
    expect(n).not.toMatch(/insert\s+into\s+public\.platform_admins/i);
    expect(n).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  });

  it('does not add an account-scoped redeem_invitation guard', () => {
    expect(n).not.toMatch(/function\s+public\.redeem_invitation/);
    expect(n).not.toMatch(/alter\s+function\s+public\.redeem_invitation/);
  });
});

describe('admin app CI checks, docs and workspace wiring', () => {
  it('asserts migration 114 in verify-schema.sql', () => {
    expect(verifySchema).toContain('migration 114 did not apply');
    expect(verifySchema).toContain('platform_admins');
    expect(verifySchema).toContain('admin_audit_log');
    expect(verifySchema).toContain('platform_admins_role_check');
    expect(verifySchema).toContain('idx_admin_audit_log_created_at');
  });

  it('ships rollback-safe functional checks for schema/RLS/grants/service_role', () => {
    expect(checks).toMatch(/^BEGIN;/m);
    expect(checks).toMatch(/ROLLBACK;\s*$/);
    expect(checks).toContain('platform_admins');
    expect(checks).toContain('admin_audit_log');
    expect(checks).toContain('authenticated');
    expect(checks).toContain('service_role');
    expect(checks).toContain('insufficient_privilege');
    expect(checks).toContain('check_violation');
    expect(checks).toContain('updated_at trigger did not fire');
  });

  it('documents access model, roles, bootstrap SQL and future deploy', () => {
    expect(existsSync(docsPath)).toBe(true);
    expect(docs).toContain('platform_admins');
    expect(docs).toContain('superadmin');
    expect(docs).toContain('auth.users');
    expect(docs).toContain('Cloudflare Access');
    expect(docs).toContain('admin.chatteo.co');
    expect(docs).toContain('NEXT_PUBLIC_ADMIN_URL');
  });

  it('registers the admin workspace scripts and env template', () => {
    const pkg = JSON.parse(
      readFileSync(join(root, 'apps', 'admin', 'package.json'), 'utf8')
    ) as { name: string; scripts: Record<string, string> };
    expect(pkg.name).toBe('@chatteo/admin');
    expect(pkg.scripts.dev).toBe('next dev -p 3002');
    expect(pkg.scripts).toHaveProperty('typecheck');
    expect(pkg.scripts).toHaveProperty('test');
    expect(pkg.scripts).toHaveProperty('lint');
    const envExample = readFileSync(
      join(root, 'apps', 'admin', '.env.example'),
      'utf8'
    );
    expect(envExample).toContain('NEXT_PUBLIC_SUPABASE_URL=');
    expect(envExample).toContain('SUPABASE_SERVICE_ROLE_KEY=');
    expect(envExample).not.toMatch(/service_role\.[a-z0-9]/i);
  });
});
