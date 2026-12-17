/**
 * Verificación estática de la migración 062 (trial en signup + grants).
 *
 * Misma técnica que `billing-migration.test.ts` y los tests de
 * migraciones de auth: la suite corre sin DB viva, así que el SQL se
 * parsea como texto. Estas aserciones fijan las decisiones de T2.6:
 *
 *  - El trial nace de un SEGUNDO trigger sobre auth.users (017 intacto)
 *    cuyo nombre ordena DESPUÉS de `on_auth_user_created` — el orden
 *    alfabético de PostgreSQL garantiza que la cuenta ya existe.
 *  - Solo hay trial cuando el signup mandó `plan` en la metadata: los
 *    signups por invitación no lo mandan, y un trial en la cuenta
 *    personal transitoria bloquearía `redeem_invitation` (061 agregó
 *    `subscriptions` a su data-guard).
 *  - Cualquier falla del trial degrada a WARNING (bloque anidado):
 *    el bootstrap de cuenta/perfil jamás se revierte por billing.
 *  - Las RPCs de billing quedan restringidas a `service_role`: con el
 *    grant default a PUBLIC, la clave anon (pública por diseño)
 *    permitía inflar contadores o abrir trials cross-tenant vía
 *    PostgREST /rpc.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");
const MIGRATION_NAME = "074_billing_trial_grants.sql";

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

/** Whitespace-collapsed, lowercased SQL for robust regex matching. */
function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

function functionBody(name: string): string {
  const sql = readMigration();
  const header = new RegExp(
    `CREATE OR REPLACE FUNCTION (?:public\\.)?${name}\\s*\\(`,
    "i",
  );
  const start = sql.search(header);
  expect(start, `${name} must be defined`).toBeGreaterThanOrEqual(0);
  const bodyStart = sql.indexOf("$$", start);
  const bodyEnd = sql.indexOf("$$", bodyStart + 2);
  return norm(sql.slice(bodyStart + 2, bodyEnd));
}

describe("074_billing_trial_grants migration", () => {
  it("exists and is the next migration after 061", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    expect(names[idx - 1]).toMatch(/^073_/);
  });

  describe("trigger de trial en signup", () => {
    it("no toca handle_new_user (017) — define su propia función", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create or replace function public\.handle_new_user_trial\(\)/,
      );
      expect(sql).not.toMatch(
        /create or replace function public\.handle_new_user\(\)/,
      );
    });

    it("el trigger AFTER INSERT ordena alfabéticamente después del de 017", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create trigger on_auth_user_created_trial after insert on auth\.users for each row execute function public\.handle_new_user_trial\(\)/,
      );
      // 'on_auth_user_created' < 'on_auth_user_created_trial' ⇒ la cuenta
      // y el perfil ya existen cuando el trial intenta abrirse.
      expect("on_auth_user_created" < "on_auth_user_created_trial").toBe(true);
    });

    it("lee el tier elegido de la metadata del signup", () => {
      const body = functionBody("handle_new_user_trial");
      expect(body).toMatch(/new\.raw_user_meta_data->>'plan'/);
    });

    it("sin plan en la metadata (p.ej. invitación) NO abre trial", () => {
      const body = functionBody("handle_new_user_trial");
      expect(body).toMatch(/if v_plan is null or not exists/);
      expect(body).toMatch(/from plans where id = v_plan and is_active/);
      expect(body).toMatch(/return new;/);
    });

    it("resuelve la cuenta por owner y delega en start_trial (061)", () => {
      const body = functionBody("handle_new_user_trial");
      expect(body).toMatch(
        /select id into v_account_id from accounts where owner_user_id = new\.id/,
      );
      expect(body).toMatch(/perform public\.start_trial\(v_account_id, v_plan\)/);
    });

    it("contiene la falla del trial en un bloque anidado — el signup nunca se rompe", () => {
      const body = functionBody("handle_new_user_trial");
      // Bloque externo + bloque anidado del PERFORM.
      const handlers = body.match(/exception when others/g) ?? [];
      expect(handlers.length).toBeGreaterThanOrEqual(2);
      expect(body).toMatch(/raise warning/);
    });
  });

  describe("grants de las RPCs de billing (service-role only)", () => {
    const signatures = [
      "public.start_trial(uuid, text)",
      "public.increment_usage(uuid, billing_metric, integer)",
      "public.account_has_module(uuid, text)",
    ];

    it.each(signatures)("revoca %s de PUBLIC, anon y authenticated", (sig) => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        new RegExp(
          `revoke all on function ${sig.replace(/[.()]/g, "\\$&")} from public, anon, authenticated`,
        ),
      );
    });

    it.each(signatures)("otorga EXECUTE de %s solo a service_role", (sig) => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        new RegExp(
          `grant execute on function ${sig.replace(/[.()]/g, "\\$&")} to service_role`,
        ),
      );
    });
  });

  it("no crea tablas — el data-guard de redeem_invitation no cambia", () => {
    expect(norm(readMigration())).not.toMatch(/create table/);
  });
});
