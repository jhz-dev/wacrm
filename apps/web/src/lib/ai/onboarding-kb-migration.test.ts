import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "088_ai_onboarding_kb.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

function norm(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

function stripLineComments(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

describe("migración 088 — onboarding business + revisión de KB", () => {
  it("agrega source/source_ref/status/reviewed_at a ai_knowledge_documents", () => {
    const sql = norm(readMigration());
    expect(sql).toMatch(
      /ALTER TABLE ai_knowledge_documents ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE ai_knowledge_documents ADD COLUMN IF NOT EXISTS source_ref text;/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE ai_knowledge_documents ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE ai_knowledge_documents ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;/i,
    );
  });

  it("restringe source y status con CHECK idempotente (drop + add)", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /CHECK \(source IN \(\s*'manual', 'onboarding_description', 'onboarding_qa', 'upload', 'vertical_seed'\s*\)\)/i,
    );
    expect(sql).toMatch(
      /CHECK \(status IN \('active', 'needs_review', 'archived'\)\)/i,
    );
    expect(sql).toMatch(
      /DROP CONSTRAINT IF EXISTS ai_knowledge_documents_source_check;/i,
    );
    expect(sql).toMatch(
      /DROP CONSTRAINT IF EXISTS ai_knowledge_documents_status_check;/i,
    );
  });

  it("backfillea filas existentes a status active / source manual", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /UPDATE ai_knowledge_documents SET status = 'active' WHERE status IS NULL OR status = '';/i,
    );
    expect(sql).toMatch(
      /UPDATE ai_knowledge_documents SET source = 'manual' WHERE source IS NULL OR source = '';/i,
    );
  });

  it("RPCs de retrieval filtran solo documentos active (join con account scope)", () => {
    const sql = norm(readMigration());
    const fts = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.match_ai_knowledge_fts"),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.match_ai_knowledge_semantic"),
    );
    expect(fts).toMatch(
      /JOIN ai_knowledge_documents d ON d\.id = c\.document_id AND d\.account_id = p_account_id/i,
    );
    expect(fts).toMatch(/d\.status = 'active'/i);
    expect(fts).toMatch(/SECURITY INVOKER/i);
    expect(fts).not.toMatch(/SECURITY DEFINER/i);
    expect(fts).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.match_ai_knowledge_fts\(uuid, text, integer\) TO authenticated, service_role;/i,
    );

    const semantic = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.match_ai_knowledge_semantic"),
      sql.indexOf("INSERT INTO storage.buckets"),
    );
    expect(semantic).toMatch(
      /JOIN ai_knowledge_documents d ON d\.id = c\.document_id AND d\.account_id = p_account_id/i,
    );
    expect(semantic).toMatch(/d\.status = 'active'/i);
    expect(semantic).toMatch(/vector\(4096\)/i);
    expect(semantic).toMatch(/SECURITY INVOKER/i);
    expect(semantic).not.toMatch(/SECURITY DEFINER/i);
    expect(semantic).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.match_ai_knowledge_semantic\(uuid, text, integer\) TO authenticated, service_role;/i,
    );
  });

  it("crea bucket privado ai-knowledge con límite 2 MB y mimes permitidos", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /INSERT INTO storage\.buckets \(id, name, public, file_size_limit, allowed_mime_types\)/i,
    );
    expect(sql).toMatch(
      /VALUES \( 'ai-knowledge', 'ai-knowledge', FALSE, 2097152,/i,
    );
    expect(sql).toMatch(/'application\/pdf'/i);
    expect(sql).toMatch(/'text\/plain'/i);
    expect(sql).toMatch(/'text\/markdown'/i);
    // Sin policies de storage para clientes: la API route usa service role.
    expect(sql).not.toMatch(/CREATE POLICY[^;]*storage\.objects/i);
  });

  it("amplía CHECK de auto_reply_max_per_conversation a 1..200", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /DROP CONSTRAINT IF EXISTS ai_configs_auto_reply_max_per_conversation_check;/i,
    );
    expect(sql).toMatch(
      /ADD CONSTRAINT ai_configs_auto_reply_max_per_conversation_check CHECK \(auto_reply_max_per_conversation BETWEEN 1 AND 200\);/i,
    );
  });

  it("agrega conversations.ai_disable_reason con CHECK quota/handoff/manual", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ai_disable_reason text;/i,
    );
    expect(sql).toMatch(
      /CHECK \(ai_disable_reason IS NULL OR ai_disable_reason IN \('quota', 'handoff', 'manual'\)\);/i,
    );
  });

  it("es expand-only: no dropea tablas/columnas ni cambia tipos ni toca RLS", () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase();
    expect(sql).not.toMatch(/drop table/);
    expect(sql).not.toMatch(/drop column/);
    expect(sql).not.toMatch(/alter column/);
    expect(sql).not.toMatch(/create table/);
    expect(sql).not.toMatch(/enable row level security/);
    expect(sql).not.toMatch(/create policy/);
    expect(sql).not.toMatch(/drop policy/);
  });
});
