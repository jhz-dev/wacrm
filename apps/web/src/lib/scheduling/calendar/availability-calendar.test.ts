import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import { getAvailability } from "../booking";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const SERVICE_ID = "55555555-5555-4555-8555-555555555555";
const STAFF_ID = "22222222-2222-4222-8222-222222222222";
const INTEGRATION_ID = "54000000-0000-4000-8000-0000000000a1";
const NOW = new Date("2026-12-15T12:00:00.000Z");

function makeDb(
  tables: FakeTables,
  failing: ReadonlySet<string> = new Set(),
): SupabaseClient {
  return createFakeDb(tables, failing) as unknown as SupabaseClient;
}

function baseTables(
  integrationOverrides: Record<string, unknown> = {},
  busyBlocks: Record<string, unknown>[] = [],
): FakeTables {
  return {
    scheduling_services: [
      {
        id: SERVICE_ID,
        account_id: ACCOUNT_ID,
        name: "Consulta",
        duration_min: 60,
        buffer_before_min: 0,
        buffer_after_min: 0,
        capacity: 1,
        active: true,
      },
    ],
    scheduling_settings: [
      {
        account_id: ACCOUNT_ID,
        timezone: "America/Bogota",
        slot_interval_min: 60,
        min_notice_min: 0,
        max_future_days: 60,
      },
    ],
    scheduling_staff: [
      {
        id: STAFF_ID,
        account_id: ACCOUNT_ID,
        name: "Ana",
        timezone: "America/Bogota",
        active: true,
        sort_order: 0,
      },
    ],
    scheduling_service_staff: [
      { account_id: ACCOUNT_ID, service_id: SERVICE_ID, staff_id: STAFF_ID },
    ],
    scheduling_availability_rules: [
      {
        id: "rule-1",
        account_id: ACCOUNT_ID,
        staff_id: STAFF_ID,
        weekday: 4, // Thursday 2026-12-17
        start_local: "09:00",
        end_local: "12:00",
        valid_from: null,
        valid_to: null,
      },
    ],
    scheduling_time_off: [],
    appointments: [],
    calendar_integrations: [
      {
        id: INTEGRATION_ID,
        account_id: ACCOUNT_ID,
        staff_id: STAFF_ID,
        status: "connected",
        last_synced_at: NOW.toISOString(),
        ...integrationOverrides,
      },
    ],
    calendar_busy_blocks: busyBlocks,
  };
}

function args() {
  return {
    accountId: ACCOUNT_ID,
    serviceId: SERVICE_ID,
    date: "2026-12-17",
    now: NOW,
    maxRangeDays: 1,
  };
}

describe("getAvailability + Google Calendar fail-closed", () => {
  it("returns slots for a connected fresh calendar and removes busy blocks", async () => {
    const healthy = await getAvailability(
      makeDb(baseTables()),
      args(),
    );
    expect(healthy.ok).toBe(true);
    if (!healthy.ok) return;
    expect(healthy.slots.length).toBeGreaterThan(0);
    expect(healthy.slots.some((s) => s.starts_at === "2026-12-17T14:00:00.000Z")).toBe(
      true,
    );

    const busy = await getAvailability(
      makeDb(
        baseTables(
          {},
          [
            {
              account_id: ACCOUNT_ID,
              integration_id: INTEGRATION_ID,
              external_event_id: "evt-busy",
              starts_at: "2026-12-17T14:00:00.000Z",
              ends_at: "2026-12-17T15:00:00.000Z",
            },
          ],
        ),
      ),
      args(),
    );
    expect(busy.ok).toBe(true);
    if (!busy.ok) return;
    expect(busy.slots.some((s) => s.starts_at === "2026-12-17T14:00:00.000Z")).toBe(
      false,
    );
  });

  it("fails closed when connected calendar is stale, needs_reauth or errored", async () => {
    const stale = await getAvailability(
      makeDb(
        baseTables({
          status: "connected",
          last_synced_at: new Date(NOW.getTime() - 20 * 60_000).toISOString(),
        }),
      ),
      args(),
    );
    expect(stale).toMatchObject({ ok: false, error_code: "calendar_unavailable" });

    const noSync = await getAvailability(
      makeDb(baseTables({ status: "connected", last_synced_at: null })),
      args(),
    );
    expect(noSync).toMatchObject({ ok: false, error_code: "calendar_unavailable" });

    const reauth = await getAvailability(
      makeDb(baseTables({ status: "needs_reauth" })),
      args(),
    );
    expect(reauth).toMatchObject({ ok: false, error_code: "calendar_unavailable" });

    const errored = await getAvailability(
      makeDb(baseTables({ status: "error" })),
      args(),
    );
    expect(errored).toMatchObject({ ok: false, error_code: "calendar_unavailable" });
  });

  it("fails closed when calendar tables cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const integrationsFailure = await getAvailability(
      makeDb(baseTables(), new Set(["calendar_integrations"])),
      args(),
    );
    expect(integrationsFailure).toMatchObject({
      ok: false,
      error_code: "calendar_unavailable",
    });

    const busyFailure = await getAvailability(
      makeDb(baseTables(), new Set(["calendar_busy_blocks"])),
      args(),
    );
    expect(busyFailure).toMatchObject({
      ok: false,
      error_code: "calendar_unavailable",
    });
  });

  it("ignores revoked/disconnected integrations and residual busy blocks", async () => {
    const revoked = await getAvailability(
      makeDb(
        baseTables(
          { status: "revoked", last_synced_at: null },
          [
            {
              account_id: ACCOUNT_ID,
              integration_id: INTEGRATION_ID,
              external_event_id: "evt-old",
              starts_at: "2026-12-17T14:00:00.000Z",
              ends_at: "2026-12-17T15:00:00.000Z",
            },
          ],
        ),
      ),
      args(),
    );
    expect(revoked.ok).toBe(true);
    if (!revoked.ok) return;
    expect(revoked.slots.some((s) => s.starts_at === "2026-12-17T14:00:00.000Z")).toBe(
      true,
    );
  });
});
