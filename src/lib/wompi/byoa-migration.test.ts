/**
 * Static verification of migration 065 (Wompi BYOA — M4 cobranza).
 *
 * Follows the mold of `src/lib/billing/billing-migration.test.ts`:
 * migrations are parsed as text because the test suite runs without a
 * live database. These assertions lock the decisions of task T3B.1
 * (cadena H, Fase 1):
 *
 *  - BYOA: the CLIENT connects their OWN Wompi merchant; partrio
 *    orchestrates and never holds funds. Credentials live in
 *    `wompi_configs`, one row per account (UNIQUE), mirroring
 *    `ai_configs` (029).
 *  - Hard rule: secrets are encrypted at rest and NEVER returned to
 *    the client. RLS cannot hide columns per policy, so the migration
 *    must document that the invariant is enforced by the API layer
 *    (`src/lib/wompi/byoa-config.ts`).
 *  - `payment_links`: local ledger of gateway links; positive integer
 *    cents; COP default (Wompi Colombia only supports COP); nullable
 *    contact/deal FKs with ON DELETE SET NULL (the 004 lesson —
 *    payment history outlives the contact).
 *  - RLS: member (viewer+) read, admin-only writes on both tables.
 *  - Both tables are account-scoped domain data, so `redeem_invitation`
 *    is redeclared with the two added guard checks (enforced globally
 *    by `src/lib/auth/redeem-invitation-migration.test.ts`).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrationsDir = join(process.cwd(), "supabase", "migrations");

const MIGRATION_NAME = "065_wompi_byoa.sql";

const BYOA_TABLES = ["wompi_configs", "payment_links"] as const;

function readMigration(): string {
  return readFileSync(join(migrationsDir, MIGRATION_NAME), "utf8");
}

/** Whitespace-collapsed, lowercased SQL for robust regex matching. */
function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

describe("065_wompi_byoa migration", () => {
  it("exists and sorts right after the billing chain (063/064)", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    // 064 (checkout_sessions) is built on a parallel branch; on that
    // branch the predecessor is 064, here it is still 063.
    expect(names[idx - 1]).toMatch(/^06[34]_/);
  });

  describe("wompi_configs", () => {
    it("is created idempotently", () => {
      expect(norm(readMigration())).toContain(
        "create table if not exists wompi_configs ",
      );
    });

    it("is one row per account with cascade delete", () => {
      expect(norm(readMigration())).toMatch(
        /account_id uuid not null unique references accounts\(id\) on delete cascade/,
      );
    });

    it("stores the private key encrypted, NOT NULL, with the _enc naming", () => {
      expect(norm(readMigration())).toMatch(/private_key_enc text not null/);
    });

    it("keeps public_key plaintext (not a gateway secret) and NOT NULL", () => {
      expect(norm(readMigration())).toMatch(/public_key text not null/);
    });

    it("stores the webhook secret encrypted and nullable (optional)", () => {
      expect(norm(readMigration())).toMatch(/webhook_secret_enc text\s*,/);
      expect(norm(readMigration())).not.toMatch(
        /webhook_secret_enc text not null/,
      );
    });

    it("defaults status to disconnected", () => {
      expect(norm(readMigration())).toMatch(
        /status text not null default 'disconnected'/,
      );
    });

    it("keeps updated_at fresh via the shared trigger helper", () => {
      expect(norm(readMigration())).toMatch(
        /create trigger set_updated_at before update on wompi_configs for each row execute function update_updated_at_column\(\)/,
      );
    });

    it("documents that RLS cannot hide columns and *_enc never reach the client", () => {
      const sql = readMigration();
      expect(sql).toMatch(/RLS operates on rows, not columns/i);
      expect(sql).toMatch(/never returned to the client/i);
      expect(sql).toMatch(/byoa-config\.ts/);
    });
  });

  describe("payment_links", () => {
    it("is created idempotently", () => {
      expect(norm(readMigration())).toContain(
        "create table if not exists payment_links ",
      );
    });

    it("carries the gateway reconciliation key NOT NULL", () => {
      expect(norm(readMigration())).toMatch(/gateway_link_id text not null/);
    });

    it("enforces positive integer cents (the classic Wompi 422)", () => {
      expect(norm(readMigration())).toMatch(
        /amount_cents integer not null check \(amount_cents > 0\)/,
      );
    });

    it("defaults currency to COP", () => {
      expect(norm(readMigration())).toMatch(
        /currency text not null default 'cop'/,
      );
    });

    it("defaults status to open and tracks paid_at", () => {
      expect(norm(readMigration())).toMatch(
        /status text not null default 'open'/,
      );
      expect(norm(readMigration())).toMatch(/paid_at timestamptz/);
    });

    it("links contact/deal with ON DELETE SET NULL so history outlives them", () => {
      expect(norm(readMigration())).toMatch(
        /contact_id uuid references contacts\(id\) on delete set null/,
      );
      expect(norm(readMigration())).toMatch(
        /deal_id uuid references deals\(id\) on delete set null/,
      );
    });

    it("indexes by account and by gateway_link_id", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create index if not exists idx_payment_links_account on payment_links\s*\(account_id/,
      );
      expect(sql).toMatch(
        /create index if not exists idx_payment_links_gateway_link on payment_links\s*\(gateway_link_id\)/,
      );
    });
  });

  describe("row level security", () => {
    it.each([...BYOA_TABLES])("enables RLS on %s", (table) => {
      expect(norm(readMigration())).toContain(
        `alter table ${table} enable row level security`,
      );
    });

    it.each([...BYOA_TABLES])("%s: member read, admin-only writes", (table) => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        new RegExp(
          `create policy ${table}_select on ${table} for select using \\(is_account_member\\(account_id, 'viewer'\\)\\)`,
        ),
      );
      expect(sql).toMatch(
        new RegExp(
          `create policy ${table}_insert on ${table} for insert with check \\(is_account_member\\(account_id, 'admin'\\)\\)`,
        ),
      );
      expect(sql).toMatch(
        new RegExp(
          `create policy ${table}_update on ${table} for update using \\(is_account_member\\(account_id, 'admin'\\)\\)`,
        ),
      );
      expect(sql).toMatch(
        new RegExp(
          `create policy ${table}_delete on ${table} for delete using \\(is_account_member\\(account_id, 'admin'\\)\\)`,
        ),
      );
    });

    it("never grants writes below admin on the BYOA tables", () => {
      const sql = readMigration();
      const policies = [
        ...sql.matchAll(/CREATE POLICY\s+(\w+)\s+ON\s+(\w+)([\s\S]*?);/gi),
      ];
      expect(policies.length).toBeGreaterThan(0);
      for (const [, , table, rest] of policies) {
        if (!BYOA_TABLES.includes(table.toLowerCase() as never)) continue;
        if (!/FOR\s+(INSERT|UPDATE|DELETE|ALL)/i.test(rest)) continue;
        expect(rest).toMatch(/'admin'/);
        expect(rest).not.toMatch(/'viewer'|'agent'/);
      }
    });

    it("drops every policy before recreating it (idempotent re-run)", () => {
      const sql = readMigration();
      const drops = [...sql.matchAll(/DROP POLICY IF EXISTS (\w+)/gi)].map(
        (m) => m[1],
      );
      const creates = [...sql.matchAll(/CREATE POLICY (\w+)/gi)].map(
        (m) => m[1],
      );
      expect(creates.length).toBeGreaterThan(0);
      expect([...creates].sort()).toEqual([...drops].sort());
    });
  });

  describe("redeem_invitation data guard", () => {
    it("redeclares redeem_invitation covering the two new account-scoped tables", () => {
      const sql = norm(readMigration());
      expect(sql).toMatch(
        /create or replace function public\.redeem_invitation/,
      );
      expect(sql).toMatch(
        /from wompi_configs where account_id = v_old_account_id/,
      );
      expect(sql).toMatch(
        /from payment_links where account_id = v_old_account_id/,
      );
    });

    it("keeps every guard the previous redeclarations carried", () => {
      const sql = norm(readMigration());
      for (const table of [
        "contacts",
        "conversations",
        "whatsapp_config",
        "ai_configs",
        "subscriptions",
        "usage_counters",
        "billing_invoices",
      ]) {
        expect(sql).toMatch(
          new RegExp(`from ${table} where account_id = v_old_account_id`),
        );
      }
    });
  });
});
