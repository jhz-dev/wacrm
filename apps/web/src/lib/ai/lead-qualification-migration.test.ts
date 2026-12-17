/**
 * Verificación estática de 082_lead_qualification_unique (molde:
 * reminder-idempotency-migration.test.ts — la suite corre sin DB viva,
 * la migración se parsea como texto). Fija el cinturón DB-level de
 * idempotencia de los efectos de calificación de leads (K1b FIX 2):
 *
 *  - UNIQUE partial index en tags (account_id, lower(name)) acotado a
 *    las tres tags de temperatura: dos dispatches concurrentes no pueden
 *    duplicar lead_caliente/tibio/frio; el segundo insert muere con
 *    23505 y ensureTemperatureTags hace re-SELECT del ganador.
 *  - UNIQUE partial index en deals (account_id, contact_id, title)
 *    acotado a title='Lead WhatsApp': un contacto no puede tener dos
 *    deals de lead; createOrUpdateLeadDeal traduce el 23505 a update.
 *  - lower(name) en el índice (no name a secas): el get-or-create del
 *    código matchea case-insensitive, así que la unicidad DB debe serlo
 *    también o «Lead_Caliente» y «lead_caliente» coexistirían.
 *  - IF NOT EXISTS: migración idempotente (re-run safe).
 *
 * Mutación: quitar cualquiera de los dos índices (o el lower(), o el
 * WHERE partial) pone estos tests en ROJO.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const sql = readFileSync(
  join(
    repoRoot(),
    "supabase",
    "migrations",
    "082_lead_qualification_unique.sql",
  ),
  "utf8",
);

describe("082_lead_qualification_unique — tags", () => {
  it("CREATE UNIQUE INDEX IF NOT EXISTS uq_tags_lead_temperature sobre tags", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_tags_lead_temperature\s+ON tags/,
    );
  });

  it("unicidad case-insensitive por (account_id, lower(name))", () => {
    expect(sql).toMatch(/ON tags \(account_id, lower\(name\)\)/);
  });

  it("parcial: solo las tres tags de temperatura", () => {
    expect(sql).toMatch(
      /WHERE lower\(name\) IN \('lead_caliente', 'lead_tibio', 'lead_frio'\)/,
    );
  });
});

describe("082_lead_qualification_unique — deals", () => {
  it("CREATE UNIQUE INDEX IF NOT EXISTS uq_deals_lead_whatsapp sobre deals", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_deals_lead_whatsapp\s+ON deals/,
    );
  });

  it("unicidad por (account_id, contact_id, title)", () => {
    expect(sql).toMatch(/ON deals \(account_id, contact_id, title\)/);
  });

  it("parcial: solo el deal de lead (title='Lead WhatsApp')", () => {
    expect(sql).toMatch(/WHERE title = 'Lead WhatsApp'/);
  });
});
