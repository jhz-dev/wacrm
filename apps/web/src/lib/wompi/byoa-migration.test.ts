/**
 * Static verification of the Wompi BYOA migration chain (065 + 066).
 *
 * Follows the mold of `src/lib/billing/billing-migration.test.ts`:
 * migrations are parsed as text because the test suite runs without a
 * live database. These assertions lock the decisions of task T3B.1
 * (cadena H, Fase 1) plus the H2 hardening round:
 *
 *  - BYOA: the CLIENT connects their OWN Wompi merchant; Chatteo
 *    orchestrates and never holds funds. Credentials live in
 *    `wompi_configs`, one row per account (UNIQUE).
 *  - Hard rule: secrets are encrypted at rest and NEVER returned to
 *    the client. RLS cannot hide columns per policy, so 066 tightens
 *    `wompi_configs` SELECT to admin+ — the app reads/writes that
 *    table through the service-role client and returns only the safe
 *    view (`src/lib/wompi/byoa-config.ts`).
 *  - `payment_links`: local ledger of gateway links; positive integer
 *    cents; COP default (Wompi Colombia only supports COP); nullable
 *    contact/deal FKs with ON DELETE SET NULL (the 004 lesson —
 *    payment history outlives the contact); member (viewer+) read,
 *    admin-only writes; `(account_id, gateway_link_id)` UNIQUE for
 *    webhook reconciliation; `updated_at` kept fresh by the shared
 *    trigger helper.
 *  - Both tables are account-scoped domain data, so `redeem_invitation`
 *    is redeclared with the two added guard checks (enforced globally
 *    by `src/lib/auth/redeem-invitation-migration.test.ts`).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "@/test/repo-root";

const migrationsDir = join(repoRoot(), "supabase", "migrations");

const MIGRATION_NAME = "077_wompi_byoa.sql";
const HARDENING_NAME = "078_wompi_byoa_hardening.sql";

const BYOA_TABLES = ["wompi_configs", "payment_links"] as const;

const WRITE_POLICIES = [
  ["insert", "with check"],
  ["update", "using"],
  ["delete", "using"],
] as const;

function readMigrationFile(name: string): string {
  return readFileSync(join(migrationsDir, name), "utf8");
}

function readMigration(): string {
  return readMigrationFile(MIGRATION_NAME);
}

function readHardening(): string {
  return readMigrationFile(HARDENING_NAME);
}

/** The BYOA chain in apply order — 065 creates, 066 hardens. */
function readByoaChain(): string {
  return [readMigration(), readHardening()].join("\n");
}

/** Whitespace-collapsed, lowercased SQL for robust regex matching. */
function norm(sql: string): string {
  return sql.replace(/\s+/g, " ").toLowerCase();
}

/**
 * Final state of a policy after the whole chain: the LAST
 * CREATE POLICY with that name wins (later migrations drop+recreate).
 */
function latestPolicy(policyName: string): string {
  const policies = [
    ...readByoaChain().matchAll(
      /CREATE POLICY\s+(\w+)\s+ON\s+(\w+)([\s\S]*?);/gi,
    ),
  ];
  const latest = policies
    .filter((m) => m[1].toLowerCase() === policyName.toLowerCase())
    .at(-1);
  if (!latest) {
    throw new Error(
      `Policy ${policyName} is not defined in the BYOA migration chain`,
    );
  }
  return norm(latest[0]);
}

function expectDroppedBeforeRecreated(sql: string): void {
  const drops = [...sql.matchAll(/DROP POLICY IF EXISTS (\w+)/gi)].map(
    (m) => m[1],
  );
  const creates = [...sql.matchAll(/CREATE POLICY (\w+)/gi)].map((m) => m[1]);
  expect(creates.length).toBeGreaterThan(0);
  expect([...creates].sort()).toEqual([...drops].sort());
}

/**
 * Column-definition block of a 065 CREATE TABLE (normalized), so the
 * per-column assertions below cannot leak across tables (both declare
 * `id UUID PRIMARY KEY DEFAULT gen_random_uuid()` and `created_at`).
 */
function columnsOf(table: string): string {
  const match = norm(readMigration()).match(
    new RegExp(`create table if not exists ${table} \\(([\\s\\S]*?)\\);`),
  );
  if (!match) {
    throw new Error(`CREATE TABLE ${table} not found in ${MIGRATION_NAME}`);
  }
  return match[1];
}

describe("migration ordering", () => {
  it("places 065 after the billing chain and 066 right after it", () => {
    const names = readdirSync(migrationsDir)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(names).toContain(MIGRATION_NAME);
    expect(names).toContain(HARDENING_NAME);
    const idx = names.indexOf(MIGRATION_NAME);
    // 064 (checkout_sessions) is built on a parallel branch; on that
    // branch the predecessor is 064, here it is still 063.
    expect(names[idx - 1]).toMatch(/^076_/);
    expect(names.indexOf(HARDENING_NAME)).toBe(idx + 1);
  });
});

describe("077_wompi_byoa migration", () => {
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

    it("carries a surrogate UUID primary key", () => {
      expect(columnsOf("wompi_configs")).toMatch(
        /id uuid primary key default gen_random_uuid\(\)/,
      );
    });

    it("timestamps creation with created_at default now()", () => {
      expect(columnsOf("wompi_configs")).toMatch(
        /created_at timestamptz not null default now\(\)/,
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

    it("carries a surrogate UUID primary key", () => {
      expect(columnsOf("payment_links")).toMatch(
        /id uuid primary key default gen_random_uuid\(\)/,
      );
    });

    it("is account-scoped with cascade delete", () => {
      expect(columnsOf("payment_links")).toMatch(
        /account_id uuid not null references accounts\(id\) on delete cascade/,
      );
    });

    it("requires a human-readable name", () => {
      expect(columnsOf("payment_links")).toMatch(/name text not null/);
    });

    it("timestamps creation with created_at default now()", () => {
      expect(columnsOf("payment_links")).toMatch(
        /created_at timestamptz not null default now\(\)/,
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

describe("078_wompi_byoa_hardening migration", () => {
  it("documents the pre-existing ai_configs (029) SELECT debt without touching it", () => {
    const sql = readHardening();
    expect(sql).toMatch(/ai_configs/i);
    expect(sql).toMatch(/029/);
    expect(sql).not.toMatch(/ALTER TABLE ai_configs/i);
    expect(sql).not.toMatch(/POLICY\s+ai_configs/i);
  });

  it("makes the gateway reconciliation key unique per account", () => {
    expect(norm(readHardening())).toMatch(
      /create unique index if not exists uq_payment_links_account_gateway on payment_links\s*\(account_id, gateway_link_id\)/,
    );
  });

  it("adds payment_links.updated_at and keeps it fresh via the shared trigger helper", () => {
    const sql = norm(readHardening());
    expect(sql).toMatch(
      /alter table payment_links add column if not exists updated_at timestamptz not null default now\(\)/,
    );
    expect(sql).toMatch(/drop trigger if exists set_updated_at on payment_links/);
    expect(sql).toMatch(
      /create trigger set_updated_at before update on payment_links for each row execute function update_updated_at_column\(\)/,
    );
  });
});

describe("row level security — final state after the chain", () => {
  it.each([...BYOA_TABLES])("enables RLS on %s", (table) => {
    expect(norm(readMigration())).toContain(
      `alter table ${table} enable row level security`,
    );
  });

  it("restricts wompi_configs SELECT to admin+ (row policies cannot hide *_enc columns)", () => {
    const policy = latestPolicy("wompi_configs_select");
    expect(policy).toMatch(
      /create policy wompi_configs_select on wompi_configs for select using \(is_account_member\(account_id, 'admin'\)\)/,
    );
    expect(policy).not.toMatch(/'viewer'|'agent'/);
  });

  it("keeps payment_links SELECT member-readable (viewer+)", () => {
    const policy = latestPolicy("payment_links_select");
    expect(policy).toMatch(
      /create policy payment_links_select on payment_links for select using \(is_account_member\(account_id, 'viewer'\)\)/,
    );
  });

  it.each([...BYOA_TABLES])("%s: admin-only writes", (table) => {
    for (const [operation, keyword] of WRITE_POLICIES) {
      const policy = latestPolicy(`${table}_${operation}`);
      expect(policy).toMatch(
        new RegExp(
          `create policy ${table}_${operation} on ${table} for ${operation} ${keyword} \\(is_account_member\\(account_id, 'admin'\\)\\)`,
        ),
      );
      expect(policy).not.toMatch(/'viewer'|'agent'/);
    }
  });

  it("never grants writes below admin on the BYOA tables", () => {
    const sql = readByoaChain();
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

  it("drops every policy before recreating it (idempotent re-run, per migration)", () => {
    expectDroppedBeforeRecreated(readMigration());
    expectDroppedBeforeRecreated(readHardening());
  });
});
