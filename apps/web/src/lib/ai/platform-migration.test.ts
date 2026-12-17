import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), 'supabase', 'migrations')
const MIGRATION_NAME = '085_ai_platform_config.sql'

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), 'utf8')
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ')
}

describe('migración 085 — ai_configs platform config', () => {
  it('agrega ai_mode con default platform y CHECK platform|byok', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /ALTER TABLE (IF EXISTS )?(public\.)?ai_configs ADD COLUMN IF NOT EXISTS ai_mode text( NOT NULL)? DEFAULT 'platform';/i,
    )
    expect(sql).toMatch(
      /CHECK \(\s*ai_mode IN \('platform', 'byok'\)\s*\)/i,
    )
  })

  it('hace api_key nullable y agrega embedding_model/embedding_dims', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /ALTER TABLE (IF EXISTS )?(public\.)?ai_configs ALTER COLUMN api_key DROP NOT NULL;/i,
    )
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS embedding_model text;/i,
    )
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS embedding_dims (int|integer);/i)
  })

  it('es expand-only: no dropea columnas/tablas ni toca RLS', () => {
    const sql = norm(readMigration()).toLowerCase()
    expect(sql).not.toMatch(/create table/)
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/create policy/)
    expect(sql).not.toMatch(/drop policy/)
    expect(sql).toMatch(/update ai_configs/)
  })
})
