import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), 'supabase', 'migrations')
const MIGRATION_NAME = '086_ai_embeddings_4096.sql'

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

describe('migración 086 — embeddings 4096', () => {
  it('dropea el índice HNSW viejo ANTES de alterar la columna', () => {
    const sql = norm(readMigration())
    const dropIdx = sql.search(
      /DROP INDEX IF EXISTS (public\.)?ai_knowledge_chunks_embedding_idx;/i,
    )
    const alter = sql.search(
      /ALTER TABLE (public\.)?ai_knowledge_chunks ALTER COLUMN embedding TYPE vector\(4096\)/i,
    )
    expect(dropIdx).toBeGreaterThanOrEqual(0)
    expect(alter).toBeGreaterThan(dropIdx)
  })

  it('cambia la columna a vector(4096) anulando embeddings existentes sin backfill', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /ALTER TABLE (public\.)?ai_knowledge_chunks ALTER COLUMN embedding TYPE vector\(4096\) USING CASE WHEN embedding IS NULL THEN NULL ELSE NULL::vector\(4096\) END;/i,
    )
    expect(sql).toMatch(
      /UPDATE (public\.)?ai_knowledge_chunks SET embedding = NULL/i,
    )
    // No cast directo ni backfill con el modelo viejo.
    expect(sql).not.toMatch(/ALTER COLUMN embedding TYPE vector\(4096\) USING embedding/i)
  })

  it('agrega embedding_model/embedding_dims en ai_knowledge_documents', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /ALTER TABLE (public\.)?ai_knowledge_documents ADD COLUMN IF NOT EXISTS embedding_model text;/i,
    )
    expect(sql).toMatch(
      /ALTER TABLE (public\.)?ai_knowledge_documents ADD COLUMN IF NOT EXISTS embedding_dims (int|integer);/i,
    )
  })

  it('no crea HNSW halfvec(4096): pgvector 0.8.2 lo rechaza (>4000 dims)', () => {
    const raw = readMigration()
    const sql = norm(raw)
    const executable = norm(stripLineComments(raw))
    expect(executable).not.toMatch(/CREATE INDEX[^;]*USING hnsw/i)
    expect(executable).not.toMatch(/halfvec\(4096\)[^;]*halfvec_cosine_ops/i)
    // La razón queda documentada en el archivo.
    expect(sql).toMatch(/0\.8\.2/)
    expect(sql).toMatch(/4000 dimensions/i)
  })

  it('redefine match_ai_knowledge_semantic con vector(4096), account scoping y SECURITY INVOKER', () => {
    const sql = norm(readMigration())
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.match_ai_knowledge_semantic\(\s*p_account_id uuid,\s*p_query_embedding text,\s*p_match_count integer\s*\)/i,
    )
    expect(sql).toMatch(/c\.embedding <=> p_query_embedding::vector\(4096\)/i)
    expect(sql).toMatch(/WHERE c\.account_id = p_account_id/i)
    expect(sql).toMatch(/SECURITY INVOKER/i)
    expect(sql).not.toMatch(/SECURITY DEFINER/i)
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.match_ai_knowledge_semantic\(uuid, text, integer\) TO authenticated, service_role;/i,
    )
  })

  it('no dropea tablas/columnas ni toca RLS', () => {
    const sql = norm(readMigration()).toLowerCase()
    expect(sql).not.toMatch(/drop table/)
    expect(sql).not.toMatch(/drop column/)
    expect(sql).not.toMatch(/create policy/)
    expect(sql).not.toMatch(/drop policy/)
  })
})
