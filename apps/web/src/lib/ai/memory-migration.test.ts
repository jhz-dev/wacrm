import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), 'supabase', 'migrations')
const MIGRATION_NAME = '087_ai_memory.sql'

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

describe('migración 087 — memoria del agente', () => {
  it('agrega las columnas del rolling summary a conversations', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /ALTER TABLE (public\.)?conversations ADD COLUMN IF NOT EXISTS ai_summary text;/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE (public\.)?conversations ADD COLUMN IF NOT EXISTS ai_summary_message_id uuid;/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE (public\.)?conversations ADD COLUMN IF NOT EXISTS ai_summary_at timestamptz;/i,
    )
  })

  it('crea ai_contact_memory con columnas, checks, unique de dedupe e índice', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS ai_contact_memory \(/i)
    for (const col of [
      'id uuid PRIMARY KEY DEFAULT gen_random_uuid()',
      'account_id uuid NOT NULL',
      'contact_id uuid NOT NULL',
      'fact text NOT NULL',
      'fact_hash text NOT NULL',
      'source text',
      'confidence real',
      'conversation_id uuid',
      'created_at timestamptz NOT NULL DEFAULT now()',
      'updated_at timestamptz NOT NULL DEFAULT now()',
    ]) {
      expect(sql).toContain(col)
    }
    expect(sql).toMatch(/CHECK \(source IN \('conversation', 'manual'\)\)/i)
    expect(sql).toMatch(
      /CHECK \(confidence IS NULL OR \(confidence >= 0 AND confidence <= 1\)\)/i,
    )
    expect(sql).toMatch(/UNIQUE \(account_id, contact_id, fact_hash\)/i)
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_ai_contact_memory_account_contact_updated ON ai_contact_memory \(account_id, contact_id, updated_at DESC\);/i,
    )
  })

  it('cascadea al borrar cuenta/contacto (purga de memoria por contacto)', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /account_id uuid NOT NULL REFERENCES accounts\(id\) ON DELETE CASCADE/i,
    )
    expect(sql).toMatch(
      /contact_id uuid NOT NULL REFERENCES contacts\(id\) ON DELETE CASCADE/i,
    )
  })

  it('RLS: SELECT para miembros, escritura solo service_role sin policies cliente', () => {
    const sql = norm(stripLineComments(readMigration()))
    expect(sql).toMatch(
      /ALTER TABLE ai_contact_memory ENABLE ROW LEVEL SECURITY;/i,
    )
    expect(sql).toMatch(
      /CREATE POLICY ai_contact_memory_select ON ai_contact_memory FOR SELECT USING \(is_account_member\(account_id\)\);/i,
    )
    // Sin policies de escritura para clientes (solo service_role escribe).
    expect(sql).not.toMatch(
      /CREATE POLICY [^;]* ON ai_contact_memory FOR (INSERT|UPDATE|DELETE|ALL)/i,
    )
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE ai_contact_memory FROM anon, authenticated;/i,
    )
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE ai_contact_memory TO authenticated;/i,
    )
    expect(sql).toMatch(/GRANT ALL ON TABLE ai_contact_memory TO service_role;/i)
  })

  it('es expand-only: no dropea tablas/columnas ni cambia tipos', () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase()
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/alter column/)
  })
})