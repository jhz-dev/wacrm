// Test-only fake service-role client for feature-flags server tests.

export interface FakeDbError {
  code?: string;
  message: string;
}

export interface FakeFeatureFlagAdminState {
  flagRows: Record<string, unknown>[];
  ruleRows: Record<string, unknown>[];
  subscriptionRows: Record<string, unknown>[];
  featureRows: Record<string, unknown>[];
  flagsError: FakeDbError | null;
  rulesError: FakeDbError | null;
  subscriptionsError: FakeDbError | null;
  featuresError: FakeDbError | null;
  rpcResult: { data: unknown; error: FakeDbError | null } | null;
  rpcThrows: boolean;
  rpcHandler:
    | ((
        fn: string,
        args: Record<string, unknown>,
      ) => { data: unknown; error: FakeDbError | null })
    | null;
  tableCalls: Record<string, number>;
  rpcCalls: { fn: string; args: Record<string, unknown> }[];
}

export function createFakeFeatureFlagAdmin(
  overrides: Partial<FakeFeatureFlagAdminState> = {},
): { admin: unknown; state: FakeFeatureFlagAdminState } {
  const state: FakeFeatureFlagAdminState = {
    flagRows: [],
    ruleRows: [],
    subscriptionRows: [],
    featureRows: [],
    flagsError: null,
    rulesError: null,
    subscriptionsError: null,
    featuresError: null,
    rpcResult: null,
    rpcThrows: false,
    rpcHandler: null,
    tableCalls: {},
    rpcCalls: [],
    ...overrides,
  };

  function tableResult(
    table: string,
    filters: Array<{ op: "eq" | "in"; col: string; value: unknown }>,
  ): { data: unknown; error: FakeDbError | null } {
    const apply = (rows: Record<string, unknown>[]) =>
      rows.filter((row) =>
        filters.every((filter) => {
          if (filter.op === "in") {
            return (
              Array.isArray(filter.value) &&
              filter.value.includes(row[filter.col])
            );
          }
          return row[filter.col] === filter.value;
        }),
      );

    switch (table) {
      case "feature_flags":
        return { data: state.flagRows, error: state.flagsError };
      case "feature_flag_rules":
        return { data: state.ruleRows, error: state.rulesError };
      case "subscriptions":
        return {
          data: apply(state.subscriptionRows),
          error: state.subscriptionsError,
        };
      case "features":
        return { data: state.featureRows, error: state.featuresError };
      default:
        return { data: [], error: null };
    }
  }

  const admin = {
    from(table: string) {
      const filters: Array<{
        op: "eq" | "in";
        col: string;
        value: unknown;
      }> = [];
      let selected = false;
      const chain: Record<string, unknown> = {
        select: () => {
          if (!selected) {
            selected = true;
            state.tableCalls[table] = (state.tableCalls[table] ?? 0) + 1;
          }
          return chain;
        },
        eq: (col: string, value: unknown) => {
          filters.push({ op: "eq", col, value });
          return chain;
        },
        in: (col: string, value: unknown) => {
          filters.push({ op: "in", col, value });
          return chain;
        },
        then: (
          resolve: (value: unknown) => unknown,
          reject?: (reason: unknown) => unknown,
        ) =>
          Promise.resolve(tableResult(table, filters)).then(resolve, reject),
      };
      return chain;
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, args });
      if (state.rpcThrows) throw new Error("rpc exploded");
      if (state.rpcHandler) return state.rpcHandler(fn, args);
      return state.rpcResult ?? { data: null, error: null };
    },
  };

  return { admin, state };
}
