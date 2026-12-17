import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

import { KNOWLEDGE_DOCUMENT_SOURCES } from "./knowledge-status";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "090_ai_web_ingest.sql";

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

describe("migración 090 — source 'web' en ai_knowledge_documents", () => {
  it("amplía el CHECK de source incluyendo 'web' con la lista exacta", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /CHECK \(source IN \(\s*'manual', 'onboarding_description', 'onboarding_qa', 'upload', 'vertical_seed', 'web'\s*\)\)/i,
    );
  });

  it("es idempotente: DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT", () => {
    const sql = norm(stripLineComments(readMigration()));
    expect(sql).toMatch(
      /ALTER TABLE ai_knowledge_documents DROP CONSTRAINT IF EXISTS ai_knowledge_documents_source_check;/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE ai_knowledge_documents ADD CONSTRAINT ai_knowledge_documents_source_check CHECK \(/i,
    );
  });

  it("es expand-only: no dropea tablas/columnas ni toca RLS/retrieval", () => {
    const sql = norm(stripLineComments(readMigration())).toLowerCase();
    expect(sql).not.toMatch(/drop table/);
    expect(sql).not.toMatch(/drop column/);
    expect(sql).not.toMatch(/alter column/);
    expect(sql).not.toMatch(/create table/);
    expect(sql).not.toMatch(/enable row level security/);
    expect(sql).not.toMatch(/create policy/);
    expect(sql).not.toMatch(/drop policy/);
    expect(sql).not.toMatch(/create or replace function/);
  });

  it("KNOWLEDGE_DOCUMENT_SOURCES incluye 'web'", () => {
    expect(KNOWLEDGE_DOCUMENT_SOURCES).toContain("web");
  });
});
