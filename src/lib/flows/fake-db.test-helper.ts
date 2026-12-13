type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

export type FakeTables = Record<string, Row[]>;

function readColumn(row: Row, column: string): unknown {
  const [base, jsonKey] = column.split("->>");
  if (jsonKey === undefined) return row[base];
  const json = row[base] as Row | null | undefined;
  return json?.[jsonKey] ?? null;
}

/** Comparador genérico para order(): números por valor, el resto por
 *  comparación de strings (fechas ISO incluidas — ordenan igual que
 *  TIMESTAMPTZ). null/undefined siempre al final, como Postgres DESC
 *  con NULLS LAST por default en nuestro uso. */
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  const as = String(a);
  const bs = String(b);
  return as < bs ? -1 : as > bs ? 1 : 0;
}

export function createFakeDb(tables: FakeTables, failingTables: ReadonlySet<string> = new Set()) {
  let idCounter = 0;

  function from(table: string) {
    tables[table] ??= [];
    const filters: Filter[] = [];
    let op: "select" | "update" | "insert" | "delete" = "select";
    let patch: Row = {};
    let inserted: Row[] = [];
    let limit: number | null = null;
    let rangeSpec: { from: number; to: number } | null = null;
    const orderSpecs: { column: string; ascending: boolean }[] = [];
    let headCount = false;

    const execute = () => {
      if (failingTables.has(table)) {
        return { data: null, error: { message: `${table} unavailable` }, count: null };
      }
      const rows = tables[table];
      if (op === "insert") {
        return { data: inserted.map((r) => structuredClone(r)), error: null, count: null };
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (orderSpecs.length > 0) {
        matched.sort((a, b) => {
          for (const spec of orderSpecs) {
            const cmp = compareValues(
              readColumn(a, spec.column),
              readColumn(b, spec.column),
            );
            if (cmp !== 0) return spec.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }
      if (op === "update") {
        for (const r of matched) Object.assign(r, structuredClone(patch));
        return { data: matched.map((r) => structuredClone(r)), error: null, count: null };
      }
      if (op === "delete") {
        tables[table] = rows.filter((r) => !matched.includes(r));
        return { data: null, error: null, count: null };
      }
      const limited =
        rangeSpec !== null
          ? matched.slice(rangeSpec.from, rangeSpec.to + 1)
          : limit === null
            ? matched
            : matched.slice(0, limit);
      return {
        data: headCount ? null : limited.map((r) => structuredClone(r)),
        error: null,
        count: matched.length,
      };
    };

    const builder: Record<string, unknown> = {
      select: (_cols?: string, opts?: { head?: boolean }) => {
        if (opts?.head) headCount = true;
        return builder;
      },
      eq: (column: string, value: unknown) => {
        filters.push((r) => readColumn(r, column) === value);
        return builder;
      },
      is: (column: string, value: unknown) => {
        filters.push((r) => (readColumn(r, column) ?? null) === value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((r) => values.includes(readColumn(r, column)));
        return builder;
      },
      filter: (column: string, operator: string, value: unknown) => {
        if (operator === "eq") filters.push((r) => readColumn(r, column) === value);
        return builder;
      },
      // Comparaciones (gte/gt/lte/lt) — mismas semánticas de orden que
      // order(): números por valor, resto por string (fechas ISO
      // incluidas, ordenan igual que TIMESTAMPTZ). null/undefined al
      // final → siempre falsy contra cualquier comparador, como el
      // NULL de Postgres.
      gte: (column: string, value: unknown) => {
        filters.push((r) => compareValues(readColumn(r, column), value) >= 0);
        return builder;
      },
      gt: (column: string, value: unknown) => {
        filters.push((r) => compareValues(readColumn(r, column), value) > 0);
        return builder;
      },
      lte: (column: string, value: unknown) => {
        filters.push((r) => compareValues(readColumn(r, column), value) <= 0);
        return builder;
      },
      lt: (column: string, value: unknown) => {
        filters.push((r) => compareValues(readColumn(r, column), value) < 0);
        return builder;
      },
      order: (column: string, opts?: { ascending?: boolean }) => {
        orderSpecs.push({ column, ascending: opts?.ascending ?? true });
        return builder;
      },
      limit: (n: number) => {
        limit = n;
        return builder;
      },
      range: (from: number, to: number) => {
        rangeSpec = { from, to };
        return builder;
      },
      update: (values: Row) => {
        op = "update";
        patch = values;
        return builder;
      },
      delete: () => {
        op = "delete";
        return builder;
      },
      insert: (values: Row | Row[]) => {
        op = "insert";
        const list = Array.isArray(values) ? values : [values];
        inserted = list.map((v) => {
          idCounter += 1;
          return { id: `gen-${idCounter}`, vars: {}, reprompt_count: 0, transition_seq: 0, ...v };
        });
        // Una tabla en failingTables simula un INSERT rechazado: la fila
        // NO debe quedar persistida (el execute() ya devuelve error).
        if (!failingTables.has(table)) {
          tables[table].push(...inserted);
        }
        return builder;
      },
      maybeSingle: async () => {
        const result = execute();
        const data = Array.isArray(result.data) ? (result.data[0] ?? null) : null;
        return { data, error: result.error };
      },
      then: (resolve: (r: ReturnType<typeof execute>) => unknown) =>
        Promise.resolve().then(() => resolve(execute())),
    };
    return builder;
  }

  return {
    from,
    rpc: async () => ({ error: null }),
  };
}
