// Test-only in-memory Supabase adapter for parser domain tests.
// Supports the small subset of PostgREST query builder calls used by
// documents.ts / inbound.ts / export.ts. Not imported by production.

import type { SupabaseClient } from "@supabase/supabase-js";

import type {
  ParserDocumentLineRow,
  ParserDocumentRow,
  ParserExportRow,
} from "./types";

type Row = Record<string, unknown>;

interface Filter {
  kind: "eq" | "neq" | "in" | "gte" | "lte" | "or";
  column?: string;
  value?: unknown;
  values?: unknown[];
  raw?: string;
}

interface OrderSpec {
  column: string;
  ascending: boolean;
}

interface SelectOptions {
  count?: "exact";
  head?: boolean;
}

export interface FakeStorageUpload {
  bucket: string;
  path: string;
  bytes: Uint8Array;
  contentType?: string;
}

export interface FakeParserDbOptions {
  documents?: readonly unknown[];
  lines?: readonly unknown[];
  exports?: readonly unknown[];
  uploadError?: unknown;
  downloadError?: unknown;
  removeError?: unknown;
  insertError?: unknown;
  updateError?: unknown;
  deleteError?: unknown;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

class FakeQuery implements PromiseLike<{ data: unknown; error: unknown; count?: number | null }> {
  private operation: "select" | "insert" | "update" | "delete" = "select";
  private selectOptions: SelectOptions | null = null;
  private filters: Filter[] = [];
  private orderSpec: OrderSpec | null = null;
  private limitCount: number | null = null;
  private rangeBounds: [number, number] | null = null;
  private mode: "many" | "maybeSingle" | "single" = "many";
  private payload: unknown = undefined;

  constructor(
    private readonly helper: FakeParserDbHelper,
    private readonly table: string,
  ) {}

  select(_columns?: string, options?: SelectOptions): this {
    if (this.selectOptions === null) {
      this.selectOptions = options ?? {};
    }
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

  eq(column: string, value: unknown): this {
    this.filters.push({ kind: "eq", column, value });
    return this;
  }

  neq(column: string, value: unknown): this {
    this.filters.push({ kind: "neq", column, value });
    return this;
  }

  in(column: string, values: unknown[]): this {
    this.filters.push({ kind: "in", column, values });
    return this;
  }

  gte(column: string, value: unknown): this {
    this.filters.push({ kind: "gte", column, value });
    return this;
  }

  lte(column: string, value: unknown): this {
    this.filters.push({ kind: "lte", column, value });
    return this;
  }

  or(raw: string): this {
    this.filters.push({ kind: "or", raw });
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

  range(from: number, to: number): this {
    this.rangeBounds = [from, to];
    return this;
  }

  maybeSingle(): Promise<{ data: unknown; error: unknown; count?: number | null }> {
    this.mode = "maybeSingle";
    return this.execute();
  }

  single(): Promise<{ data: unknown; error: unknown; count?: number | null }> {
    this.mode = "single";
    return this.execute();
  }

  then<TResult1 = { data: unknown; error: unknown; count?: number | null }, TResult2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: unknown; count?: number | null }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private matches(row: Row): boolean {
    for (const filter of this.filters) {
      if (filter.kind === "eq") {
        if (row[filter.column!] !== filter.value) return false;
      } else if (filter.kind === "neq") {
        if (row[filter.column!] === filter.value) return false;
      } else if (filter.kind === "in") {
        if (!(filter.values ?? []).includes(row[filter.column!])) return false;
      } else if (filter.kind === "gte") {
        if (compareValues(row[filter.column!], filter.value) < 0) return false;
      } else if (filter.kind === "lte") {
        if (compareValues(row[filter.column!], filter.value) > 0) return false;
      } else if (filter.kind === "or") {
        const terms = (filter.raw ?? "").split(",");
        const matched = terms.some((term) => {
          const parts = term.split(".ilike.");
          if (parts.length !== 2) return false;
          const column = parts[0].trim();
          const pattern = parts[1].replace(/^%|%$/g, "").replace(/\*/g, "");
          const value = row[column];
          return (
            typeof value === "string" &&
            value.toLowerCase().includes(pattern.toLowerCase())
          );
        });
        if (!matched) return false;
      }
    }
    return true;
  }

  private filteredRows(): Row[] {
    const rows = this.helper.tableRows(this.table).filter((row) => this.matches(row));
    if (this.orderSpec) {
      const { column, ascending } = this.orderSpec;
      rows.sort((a, b) => {
        const cmp = compareValues(a[column], b[column]);
        return ascending ? cmp : -cmp;
      });
    }
    if (this.rangeBounds) {
      const [from, to] = this.rangeBounds;
      return rows.slice(from, to + 1);
    }
    if (this.limitCount !== null) return rows.slice(0, this.limitCount);
    return rows;
  }

  private async execute(): Promise<{ data: unknown; error: unknown; count?: number | null }> {
    if (this.operation === "insert") {
      if (this.helper.options.insertError) {
        return { data: null, error: this.helper.options.insertError };
      }
      const rows = Array.isArray(this.payload) ? this.payload : [this.payload];
      const inserted = rows.map((input) => {
        const row = { ...(input as Row) };
        if (typeof row.id !== "string") row.id = this.helper.nextId(this.table);
        if (this.table === "parser_documents") {
          if (!row.purpose) row.purpose = "parser";
          if (row.payment_request_id === undefined) row.payment_request_id = null;
          if (!row.created_at) row.created_at = new Date().toISOString();
          if (!row.updated_at) row.updated_at = row.created_at;
        }
        if (this.table === "parser_document_lines") {
          if (!row.id) row.id = this.helper.nextId(this.table);
        }
        if (this.table === "parser_exports") {
          if (!row.created_at) row.created_at = new Date().toISOString();
        }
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
      const matched = this.helper.tableRows(this.table).filter((row) => this.matches(row));
      const patch = this.payload as Row;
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
      if (this.helper.options.deleteError) {
        return { data: null, error: this.helper.options.deleteError };
      }
      const rows = this.helper.tableRows(this.table);
      const kept: Row[] = [];
      const removed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) removed.push(row);
        else kept.push(row);
      }
      this.helper.setTableRows(this.table, kept);
      if (this.table === "parser_documents") {
        const removedIds = new Set(removed.map((row) => row.id));
        this.helper.setTableRows(
          "parser_document_lines",
          this.helper
            .tableRows("parser_document_lines")
            .filter((line) => !removedIds.has(line.document_id)),
        );
      }
      return { data: removed, error: null };
    }

    const rows = this.filteredRows();
    if (this.selectOptions?.head) {
      return {
        data: null,
        error: null,
        count: this.selectOptions.count === "exact" ? rows.length : null,
      };
    }
    if (this.mode === "single") {
      if (rows.length === 0) {
        return { data: null, error: { code: "PGRST116", message: "0 rows" } };
      }
      return { data: rows[0], error: null };
    }
    if (this.mode === "maybeSingle") {
      return { data: rows[0] ?? null, error: null };
    }
    return { data: rows, error: null };
  }
}

class FakeParserDbHelper {
  readonly options: FakeParserDbOptions;
  readonly uploads: FakeStorageUpload[] = [];
  readonly removes: string[][] = [];
  readonly storageMap = new Map<string, Uint8Array>();
  private readonly ids = new Map<string, number>();
  private readonly tables: Record<string, Row[]>;

  constructor(options: FakeParserDbOptions = {}) {
    this.options = options;
    const toRow = (row: unknown): Row => {
      const copy = { ...(row as Row) };
      if (!copy.purpose) copy.purpose = "parser";
      if (copy.payment_request_id === undefined) copy.payment_request_id = null;
      return copy;
    };
    this.tables = {
      parser_documents: (options.documents ?? []).map(toRow),
      parser_document_lines: (options.lines ?? []).map(toRow),
      parser_exports: (options.exports ?? []).map(toRow),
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
    return `${table}-${next}`;
  }

  readonly db = {
    from: (table: string) => new FakeQuery(this, table),
    storage: {
      from: (bucket: string) => ({
        upload: async (
          path: string,
          bytes: Uint8Array,
          options?: { contentType?: string },
        ) => {
          if (this.options.uploadError) {
            return { error: this.options.uploadError };
          }
          this.uploads.push({
            bucket,
            path,
            bytes: new Uint8Array(bytes),
            contentType: options?.contentType,
          });
          this.storageMap.set(`${bucket}:${path}`, new Uint8Array(bytes));
          return { error: null };
        },
        download: async (path: string) => {
          if (this.options.downloadError) {
            return { data: null, error: this.options.downloadError };
          }
          const bytes = this.storageMap.get(`${bucket}:${path}`);
          if (!bytes) {
            return { data: null, error: { message: "not found" } };
          }
          return { data: new Blob([new Uint8Array(bytes)]), error: null };
        },
        remove: async (paths: string[]) => {
          if (this.options.removeError) {
            return { error: this.options.removeError };
          }
          this.removes.push(paths);
          for (const path of paths) this.storageMap.delete(`${bucket}:${path}`);
          return { error: null };
        },
      }),
    },
    rpc: async () => ({ data: null, error: null }),
  } as unknown as SupabaseClient;

  documents(): ParserDocumentRow[] {
    return this.tableRows("parser_documents") as unknown as ParserDocumentRow[];
  }

  lines(): ParserDocumentLineRow[] {
    return this.tableRows("parser_document_lines") as unknown as ParserDocumentLineRow[];
  }

  exports(): ParserExportRow[] {
    return this.tableRows("parser_exports") as unknown as ParserExportRow[];
  }
}

export function createFakeParserDb(options: FakeParserDbOptions = {}) {
  const helper = new FakeParserDbHelper(options);
  return {
    db: helper.db,
    uploads: helper.uploads,
    removes: helper.removes,
    storageMap: helper.storageMap,
    tableRows: (table: string) => helper.tableRows(table),
    documents: () => helper.documents(),
    lines: () => helper.lines(),
    exports: () => helper.exports(),
  };
}

export function makeDocumentRow(
  overrides: Partial<ParserDocumentRow> = {},
): ParserDocumentRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    account_id: "22222222-2222-4222-8222-222222222222",
    source_channel: "web_upload",
    input_kind: "xml",
    doc_type: "invoice",
    status: "parsed",
    purpose: "parser",
    payment_request_id: null,
    contact_id: null,
    conversation_id: null,
    message_id: null,
    uploaded_by: "33333333-3333-4333-8333-333333333333",
    storage_bucket: "parser-documents",
    storage_path:
      "account-22222222-2222-4222-8222-222222222222/documents/11111111-1111-4111-8111-111111111111.xml",
    original_filename: "invoice.xml",
    declared_mime: "application/xml",
    detected_mime: "application/xml",
    size_bytes: 100,
    sha256: "a".repeat(64),
    extraction_method: "xml",
    provider: null,
    model: null,
    prompt_tokens: null,
    completion_tokens: null,
    cost_usd: null,
    cost_cop: null,
    usd_cop_rate: null,
    cufe: "a".repeat(96),
    extracted: null,
    validation: null,
    review_note: null,
    reviewed_by: null,
    reviewed_at: null,
    attempts: 0,
    error_code: null,
    error_message: null,
    next_attempt_at: "2026-12-15T00:00:00.000Z",
    locked_at: null,
    locked_by: null,
    lease_until: null,
    retention_until: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

export function makeLineRow(
  overrides: Partial<ParserDocumentLineRow> = {},
): ParserDocumentLineRow {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    account_id: "22222222-2222-4222-8222-222222222222",
    document_id: "11111111-1111-4111-8111-111111111111",
    line_number: 1,
    description: "Servicio A",
    item_code: "ITEM-1",
    unit_code: "EA",
    quantity: 1,
    unit_price: 600,
    discount_amount: 0,
    charge_amount: 0,
    tax_base: 600,
    tax_rate: 19,
    tax_amount: 114,
    withholding_amount: 0,
    line_total: 600,
    tax_code: "01",
    taxes: null,
    ...overrides,
  };
}
