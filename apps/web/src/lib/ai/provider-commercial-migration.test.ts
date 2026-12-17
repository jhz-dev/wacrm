import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), 'supabase', 'migrations')
const MIGRATION_NAME = '095_ai_provider_commercial.sql'

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), 'utf8')
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ')
}

function stripLineComments(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
}

describe('migración 095 — atribución/costo IA + KB legacy stale', () => {
  it('existe y va después de 094', () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()
    expect(names).toContain(MIGRATION_NAME)
    const idx = names.indexOf(MIGRATION_NAME)
    expect(idx).toBeGreaterThan(names.findIndex((n) => /^094_/.test(n)))
    expect(names.indexOf('096_business_price_249k.sql')).toBeGreaterThan(idx)
  })

  it('agrega columnas expand-only idempotentes a ai_usage_log', () => {
    const sql = norm(stripLineComments(readMigration()))
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log ADD COLUMN IF NOT EXISTS source text;/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log ADD COLUMN IF NOT EXISTS provider_used text;/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log ADD COLUMN IF NOT EXISTS fallback_used boolean NOT NULL DEFAULT false;/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log ADD COLUMN IF NOT EXISTS cost_usd numeric\(14,8\);/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log ADD COLUMN IF NOT EXISTS cost_cop numeric\(16,4\);/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log ADD COLUMN IF NOT EXISTS usd_cop_rate numeric\(12,4\);/i,
    )
  })

  it('define el CHECK de source de forma idempotente (NULL legacy permitido)', () => {
    const sql = norm(stripLineComments(readMigration()))
    expect(sql).toMatch(
      /ALTER TABLE ai_usage_log DROP CONSTRAINT IF EXISTS ai_usage_log_source_check;/i,
    )
    expect(sql).toMatch(
      /ADD CONSTRAINT ai_usage_log_source_check CHECK \(source IS NULL OR source IN \('platform', 'byok'\)\);/i,
    )
    // El CHECK de provider existente (046) no se toca.
    expect(sql).not.toMatch(/ai_usage_log_provider_check/i)
  })

  it('invalida chunks y metadata de docs qwen3-embedding/4096 sin tocar los 1536 válidos', () => {
    const sql = norm(stripLineComments(readMigration()))
    const chunksUpdate = sql.search(/UPDATE ai_knowledge_chunks c SET embedding = NULL/i)
    const docsUpdate = sql.search(
      /UPDATE ai_knowledge_documents SET embedding_model = NULL, embedding_dims = NULL/i,
    )
    expect(chunksUpdate).toBeGreaterThanOrEqual(0)
    expect(docsUpdate).toBeGreaterThan(chunksUpdate)
    expect(sql).toMatch(/d\.embedding_model = 'qwen3-embedding'/i)
    expect(sql).toMatch(/d\.embedding_dims = 4096/i)
    expect(sql).toMatch(/d\.embedding_model IS DISTINCT FROM 'text-embedding-3-small'/i)
    expect(sql).toMatch(/embedding_model = 'qwen3-embedding'/i)
    expect(sql).toMatch(/embedding_dims = 4096/i)
    expect(sql).toMatch(/embedding_model IS DISTINCT FROM 'text-embedding-3-small'/i)
  })

  it('es expand-only: no dropea tablas/columnas ni toca RLS', () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase()
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/create policy/)
    expect(sql).not.toMatch(/drop policy/)
  })

  it('verify-schema.sql asserta columnas/constraint 095 dentro del único DO block', () => {
    const verify = norm(
      readFileSync(join(repoRoot(), 'supabase', 'ci', 'verify-schema.sql'), 'utf8'),
    )
    expect(verify).toMatch(
      /column_name IN \( 'source', 'provider_used', 'fallback_used', 'cost_usd', 'cost_cop', 'usd_cop_rate' \)/i,
    )
    expect(verify).toMatch(/ai_usage_log_source_check/i)
    expect(verify).toMatch(/migration 095 did not apply/i)
    // Exactly one top-level DO block remains (multi-statement files break
    // `supabase db query --file` in CI).
    const doBlocks = verify.match(/\bDO \$\$/gi) ?? []
    expect(doBlocks).toHaveLength(1)
  })
})
