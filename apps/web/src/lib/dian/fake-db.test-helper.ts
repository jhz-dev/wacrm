// Test-only in-memory Supabase adapter for DIAN domain tests.
// Supports the subset of PostgREST calls used by config, contact
// profiles, invoices and outbox helpers. Not imported by production.

import type { SupabaseClient } from "@supabase/supabase-js";

import type {
  DianConfigRow,
  DianContactProfileRow,
  DianInvoiceItemRow,
  DianInvoiceRow,
} from "./types";

type Row = Record<string, unknown>;

interface Filter {
  kind: "eq" | "neq" | "in" | "is" | "lt" | "lte" | "gte" | "or";
  column: string;
  value: unknown;
  values?: unknown[];
  raw?: string;
}

interface OrderSpec {
  column: string;
  ascending: boolean;
}

export interface FakeDianDbOptions {
  contacts?: readonly unknown[];
  deals?: readonly unknown[];
  conversations?: readonly unknown[];
  payment_links?: readonly unknown[];
  accounts?: readonly unknown[];
  profiles?: readonly unknown[];
  dian_configs?: readonly unknown[];
  dian_contact_profiles?: readonly unknown[];
  dian_invoices?: readonly unknown[];
  dian_invoice_items?: readonly unknown[];
  dian_events?: readonly unknown[];
  dian_outbox?: readonly unknown[];
  notifications?: readonly unknown[];
  insertError?: { code?: string; message: string } | null;
  itemsInsertError?: { code?: string; message: string } | null;
  updateError?: { message: string } | null;
  rpcResult?: { data: unknown; error: unknown };
  rpcHandler?: (name: string, args: Record<string, unknown>) => unknown;
}

const TABLE_DEFAULTS: Record<string, () => Row> = {
  dian_configs: () => ({
    provider: "matias",
    environment: "test",
    status: "draft",
    legal_name: null,
    trade_name: null,
    organization_type: null,
    document_type_issuer: "31",
    nit: null,
    dv: null,
    tax_level_code: null,
    tax_responsibilities: [],
    municipality_code: null,
    municipality_name: null,
    department_name: null,
    address: null,
    email: null,
    phone: null,
    prefix: null,
    range_from: null,
    range_to: null,
    resolution_number: null,
    resolution_date: null,
    provider_account_ref: null,
    software_id: null,
    provider_token_enc: null,
    provider_webhook_secret_enc: null,
    software_pin_enc: null,
    certificate_enc: null,
    certificate_password_enc: null,
    certificate_subject: null,
    certificate_expires_at: null,
    validated_at: null,
    provider_verified_at: null,
    test_set_completed_at: null,
    ready_at: null,
    suspended_at: null,
    suspended_reason: null,
    last_error_code: null,
    last_error_at: null,
    created_by: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
  }),
  dian_contact_profiles: () => ({
    doc_type: "31",
    dv: null,
    organization_type: null,
    tax_level_code: null,
    tax_responsibilities: [],
    municipality_code: null,
    municipality_name: null,
    department_name: null,
    address: null,
    email: null,
    phone: null,
    country_code: "CO",
    created_by: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
  }),
  dian_invoices: () => ({
    document_type: "invoice",
    status: "draft",
    contact_id: null,
    deal_id: null,
    conversation_id: null,
    payment_link_id: null,
    referred_invoice_id: null,
    referred_cufe: null,
    credit_note_reason: null,
    prefix: null,
    number: null,
    issue_date: "2026-12-15",
    currency: "COP",
    subtotal_cents: 0,
    discounts_cents: 0,
    iva_cents: 0,
    inc_cents: 0,
    ica_cents: 0,
    tax_total_cents: 0,
    withholding_income_cents: 0,
    withholding_iva_cents: 0,
    withholding_ica_cents: 0,
    withholding_total_cents: 0,
    total_cents: 0,
    withholding_rates: {},
    notes: null,
    source: "manual",
    idempotency_key: "default-key",
    created_by: null,
    confirmed_by: null,
    confirmed_at: null,
    provider: null,
    provider_environment: null,
    provider_document_id: null,
    cufe: null,
    qr_url: null,
    provider_response: {},
    error_code: null,
    error_message: null,
    attempts: 0,
    submitted_at: null,
    accepted_at: null,
    rejected_at: null,
    cancelled_at: null,
    next_attempt_at: null,
    xml_path: null,
    pdf_path: null,
    xml_sha256: null,
    pdf_sha256: null,
    documents_stored_at: null,
    retention_until: "2031-12-15T00:00:00.000Z",
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
  }),
  dian_invoice_items: () => ({
    item_code: null,
    unit_code: "94",
    discount_cents: 0,
    tax_type: "iva",
    tax_rate_bp: 1900,
    tax_cents: 0,
  }),
  dian_events: () => ({
    invoice_id: null,
    provider_event_id: null,
    payload: {},
    signature_verified: false,
    processed_at: null,
    processing_error: null,
    created_at: "2026-12-15T00:00:00.000Z",
  }),
  dian_outbox: () => ({
    invoice_id: null,
    dedupe_key: null,
    payload: {},
    status: "pending",
    attempts: 0,
    max_attempts: 5,
    next_attempt_at: "2026-12-15T00:00:00.000Z",
    locked_at: null,
    locked_by: null,
    lease_until: null,
    last_error_code: null,
    last_error_message: null,
    completed_at: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
  }),
};

const TABLE_PREFIX: Record<string, string> = {
  dian_configs: "config",
  dian_contact_profiles: "profile",
  dian_invoices: "invoice",
  dian_invoice_items: "item",
  dian_events: "event",
  dian_outbox: "job",
};

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

export class FakeQuery implements PromiseLike<{
  data: unknown;
  error: unknown;
}> {
  private operation: "select" | "insert" | "update" | "delete" | "upsert" =
    "select";
  private filters: Filter[] = [];
  private orderSpec: OrderSpec | null = null;
  private limitCount: number | null = null;
  private rangeSpec: { from: number; to: number } | null = null;
  private mode: "many" | "maybeSingle" | "single" = "many";
  private payload: unknown = undefined;
  private conflictColumn = "account_id";

  constructor(
    private readonly helper: FakeDianDbHelper,
    private readonly table: string,
  ) {}

  select(columns?: string, options?: unknown): this {
    void columns;
    void options;
    return this;
  }

  insert(payload: unknown): this {
    this.operation = "insert";
    this.payload = payload;
    return this;
  }

  update(payload: unknown): this {
    this.operation = "update";
    this.payload = payload;
    return this;
  }

  delete(): this {
    this.operation = "delete";
    return this;
  }

  upsert(payload: unknown, options?: { onConflict?: string }): this {
    this.operation = "upsert";
    this.payload = payload;
    if (options?.onConflict) this.conflictColumn = options.onConflict;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ kind: "eq", column, value });
    return this;
  }

  neq(column: string, value: unknown): this {
    this.filters.push({ kind: "neq", column, value });
    return this;
  }

  in(column: string, values: unknown[]): this {
    this.filters.push({ kind: "in", column, value: null, values });
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push({ kind: "is", column, value });
    return this;
  }

  lt(column: string, value: unknown): this {
    this.filters.push({ kind: "lt", column, value });
    return this;
  }

  lte(column: string, value: unknown): this {
    this.filters.push({ kind: "lte", column, value });
    return this;
  }

  gte(column: string, value: unknown): this {
    this.filters.push({ kind: "gte", column, value });
    return this;
  }

  or(expression: string): this {
    this.filters.push({
      kind: "or",
      column: "",
      value: null,
      raw: expression,
    });
    return this;
  }

  range(from: number, to: number): this {
    this.rangeSpec = { from, to };
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orderSpec = { column, ascending: options?.ascending !== false };
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    this.mode = "maybeSingle";
    return this.execute();
  }

  single(): Promise<{ data: unknown; error: unknown }> {
    this.mode = "single";
    return this.execute();
  }

  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    for (const filter of this.filters) {
      const current = row[filter.column];
      if (filter.kind === "eq") {
        if (current !== filter.value) return false;
      } else if (filter.kind === "neq") {
        if (current === filter.value) return false;
      } else if (filter.kind === "in") {
        if (!(filter.values ?? []).includes(current)) return false;
      } else if (filter.kind === "is") {
        if ((current ?? null) !== (filter.value ?? null)) return false;
      } else if (filter.kind === "lt") {
        if (!(String(current ?? "") < String(filter.value ?? ""))) return false;
      } else if (filter.kind === "lte") {
        if (!(String(current ?? "") <= String(filter.value ?? ""))) return false;
      } else if (filter.kind === "gte") {
        if (!(String(current ?? "") >= String(filter.value ?? ""))) return false;
      } else if (filter.kind === "or") {
        const raw = filter.raw ?? "";
        const clauses = raw.split(",").map((clause) => clause.trim());
        const matched = clauses.some((clause) => {
          const match = /^([A-Za-z0-9_]+)\.ilike\.%?(.*?)%?$/.exec(clause);
          if (!match) return false;
          const value = String(row[match[1]] ?? "").toLowerCase();
          return value.includes(match[2].toLowerCase());
        });
        if (!matched) return false;
      }
    }
    return true;
  }

  private buildRow(input: unknown): Row {
    const defaults = TABLE_DEFAULTS[this.table]?.() ?? {};
    const row: Row = { ...defaults, ...(input as Row) };
    if (typeof row.id !== "string") {
      row.id = this.helper.nextId(this.table);
    }
    if (this.table === "dian_invoices" && row.invoice_id === undefined) {
      // no-op: keep explicit fields
    }
    return row;
  }

  private async execute(): Promise<{ data: unknown; error: unknown }> {
    if (this.operation === "select") {
      const rows = this.helper
        .tableRows(this.table)
        .filter((row) => this.matches(row));
      if (this.orderSpec) {
        const { column, ascending } = this.orderSpec;
        rows.sort((a, b) => {
          const cmp = compareValues(a[column], b[column]);
          return ascending ? cmp : -cmp;
        });
      }
      let limited =
        this.limitCount !== null ? rows.slice(0, this.limitCount) : rows;
      if (this.rangeSpec) {
        limited = limited.slice(
          this.rangeSpec.from,
          this.rangeSpec.to + 1,
        );
      }
      if (this.mode === "single") {
        if (limited.length === 0) {
          return { data: null, error: { code: "PGRST116", message: "0 rows" } };
        }
        return { data: limited[0], error: null };
      }
      if (this.mode === "maybeSingle") {
        return { data: limited[0] ?? null, error: null };
      }
      return { data: limited, error: null };
    }

    if (this.operation === "insert") {
      const error =
        this.table === "dian_invoice_items"
          ? this.helper.options.itemsInsertError ??
            this.helper.options.insertError ??
            null
          : this.helper.options.insertError ?? null;
      if (error) return { data: null, error };
      const inputs = Array.isArray(this.payload) ? this.payload : [this.payload];
      const inserted = inputs.map((input) => {
        const row = this.buildRow(input);
        this.helper.tableRows(this.table).push(row);
        return row;
      });
      if (this.mode === "single") {
        return { data: inserted[0] ?? null, error: null };
      }
      if (this.mode === "maybeSingle") {
        return { data: inserted[0] ?? null, error: null };
      }
      return { data: inserted, error: null };
    }

    if (this.operation === "update") {
      if (this.helper.options.updateError) {
        return { data: null, error: this.helper.options.updateError };
      }
      const matched = this.helper
        .tableRows(this.table)
        .filter((row) => this.matches(row));
      const patch = (this.payload as Row) ?? {};
      for (const row of matched) Object.assign(row, patch);
      if (this.mode === "single") {
        if (matched.length === 0) {
          return { data: null, error: { code: "PGRST116", message: "0 rows" } };
        }
        return { data: matched[0], error: null };
      }
      if (this.mode === "maybeSingle") {
        return { data: matched[0] ?? null, error: null };
      }
      return { data: matched, error: null };
    }

    if (this.operation === "delete") {
      const rows = this.helper.tableRows(this.table);
      const kept: Row[] = [];
      const removed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) removed.push(row);
        else kept.push(row);
      }
      this.helper.setTableRows(this.table, kept);
      return { data: removed, error: null };
    }

    // upsert
    if (this.helper.options.updateError) {
      return { data: null, error: this.helper.options.updateError };
    }
    const inputs = Array.isArray(this.payload) ? this.payload : [this.payload];
    const results: Row[] = [];
    for (const input of inputs) {
      const patch = input as Row;
      const conflictValue = patch[this.conflictColumn];
      const existing = this.helper
        .tableRows(this.table)
        .find((row) => row[this.conflictColumn] === conflictValue);
      if (existing) {
        Object.assign(existing, patch);
        results.push(existing);
      } else {
        const row = this.buildRow(patch);
        this.helper.tableRows(this.table).push(row);
        results.push(row);
      }
    }
    if (this.mode === "single") {
      return { data: results[0] ?? null, error: null };
    }
    if (this.mode === "maybeSingle") {
      return { data: results[0] ?? null, error: null };
    }
    return { data: results, error: null };
  }
}

class FakeDianDbHelper {
  readonly options: FakeDianDbOptions;
  readonly rpcCalls: Array<{ name: string; args: unknown }> = [];
  private readonly ids = new Map<string, number>();
  private readonly tables: Record<string, Row[]>;

  constructor(options: FakeDianDbOptions = {}) {
    this.options = options;
    const toRows = (input: readonly unknown[] | undefined): Row[] =>
      (input ?? []).map((row) => ({ ...(row as Row) }));
    this.tables = {
      contacts: toRows(options.contacts),
      deals: toRows(options.deals),
      conversations: toRows(options.conversations),
      payment_links: toRows(options.payment_links),
      accounts: toRows(options.accounts),
      profiles: toRows(options.profiles),
      dian_configs: toRows(options.dian_configs),
      dian_contact_profiles: toRows(options.dian_contact_profiles),
      dian_invoices: toRows(options.dian_invoices),
      dian_invoice_items: toRows(options.dian_invoice_items),
      dian_events: toRows(options.dian_events),
      dian_outbox: toRows(options.dian_outbox),
      notifications: toRows(options.notifications),
    };
  }

  tableRows(table: string): Row[] {
    if (!this.tables[table]) this.tables[table] = [];
    return this.tables[table];
  }

  setTableRows(table: string, rows: Row[]): void {
    this.tables[table] = rows;
  }

  nextId(table: string): string {
    const next = (this.ids.get(table) ?? 0) + 1;
    this.ids.set(table, next);
    return `${TABLE_PREFIX[table] ?? table}-${next}`;
  }

  readonly db = {
    from: (table: string) => new FakeQuery(this, table),
    rpc: async (name: string, args?: unknown) => {
      this.rpcCalls.push({ name, args });
      if (this.options.rpcHandler) {
        const result = this.options.rpcHandler(
          name,
          (args ?? {}) as Record<string, unknown>,
        );
        if (
          result &&
          typeof result === "object" &&
          "data" in result &&
          "error" in result
        ) {
          return result;
        }
        return { data: result, error: null };
      }
      return this.options.rpcResult ?? { data: null, error: null };
    },
  } as unknown as SupabaseClient;

  rows(table: string): unknown[] {
    return this.tableRows(table);
  }
}

export function createFakeDianDb(options: FakeDianDbOptions = {}) {
  const helper = new FakeDianDbHelper(options);
  return {
    db: helper.db,
    rpcCalls: helper.rpcCalls,
    rows: (table: string) => helper.rows(table),
    tableRows: (table: string) => helper.tableRows(table),
  };
}

export function makeConfigRow(
  overrides: Partial<DianConfigRow> = {},
): DianConfigRow {
  return {
    id: "cfg-1",
    account_id: "acc-1",
    provider: "matias",
    environment: "test",
    status: "draft",
    legal_name: null,
    trade_name: null,
    organization_type: null,
    document_type_issuer: "31",
    nit: null,
    dv: null,
    tax_level_code: null,
    tax_responsibilities: [],
    municipality_code: null,
    municipality_name: null,
    department_name: null,
    address: null,
    email: null,
    phone: null,
    prefix: null,
    range_from: null,
    range_to: null,
    resolution_number: null,
    resolution_date: null,
    provider_account_ref: null,
    software_id: null,
    provider_token_enc: null,
    provider_webhook_secret_enc: null,
    software_pin_enc: null,
    certificate_enc: null,
    certificate_password_enc: null,
    certificate_subject: null,
    certificate_expires_at: null,
    validated_at: null,
    provider_verified_at: null,
    test_set_completed_at: null,
    ready_at: null,
    suspended_at: null,
    suspended_reason: null,
    last_error_code: null,
    last_error_at: null,
    created_by: "user-1",
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

export function makeProfileRow(
  overrides: Partial<DianContactProfileRow> = {},
): DianContactProfileRow {
  return {
    id: "profile-1",
    account_id: "acc-1",
    contact_id: "contact-1",
    doc_type: "31",
    doc_number: "900123456",
    dv: "8",
    organization_type: "1",
    tax_level_code: "48",
    tax_responsibilities: ["O-13"],
    municipality_code: "11001",
    municipality_name: "Bogotá",
    department_name: "Cundinamarca",
    address: "Calle 1 # 2-3",
    email: "cliente@example.test",
    phone: "+573000000001",
    country_code: "CO",
    created_by: "user-1",
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

export function makeInvoiceRow(
  overrides: Partial<DianInvoiceRow> = {},
): DianInvoiceRow {
  return {
    id: "inv-1",
    account_id: "acc-1",
    document_type: "invoice",
    status: "draft",
    contact_id: null,
    deal_id: null,
    conversation_id: null,
    payment_link_id: null,
    referred_invoice_id: null,
    referred_cufe: null,
    credit_note_reason: null,
    prefix: null,
    number: null,
    issue_date: "2026-12-15",
    currency: "COP",
    subtotal_cents: 0,
    discounts_cents: 0,
    iva_cents: 0,
    inc_cents: 0,
    ica_cents: 0,
    tax_total_cents: 0,
    withholding_income_cents: 0,
    withholding_iva_cents: 0,
    withholding_ica_cents: 0,
    withholding_total_cents: 0,
    total_cents: 0,
    withholding_rates: {},
    notes: null,
    source: "manual",
    idempotency_key: "idem-1",
    created_by: "user-1",
    confirmed_by: null,
    confirmed_at: null,
    provider: null,
    provider_environment: null,
    provider_document_id: null,
    cufe: null,
    qr_url: null,
    provider_response: {},
    error_code: null,
    error_message: null,
    attempts: 0,
    submitted_at: null,
    accepted_at: null,
    rejected_at: null,
    cancelled_at: null,
    next_attempt_at: null,
    xml_path: null,
    pdf_path: null,
    xml_sha256: null,
    pdf_sha256: null,
    documents_stored_at: null,
    retention_until: "2031-12-15T00:00:00.000Z",
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

export function makeInvoiceItemRow(
  overrides: Partial<DianInvoiceItemRow> = {},
): DianInvoiceItemRow {
  return {
    id: "item-1",
    account_id: "acc-1",
    invoice_id: "inv-1",
    line_number: 1,
    description: "Servicio",
    item_code: null,
    unit_code: "94",
    quantity_micros: 1_000_000,
    unit_price_cents: 10_000,
    gross_cents: 10_000,
    discount_cents: 0,
    tax_base_cents: 10_000,
    tax_type: "iva",
    tax_rate_bp: 1900,
    tax_cents: 1900,
    line_total_cents: 11_900,
    ...overrides,
  };
}
