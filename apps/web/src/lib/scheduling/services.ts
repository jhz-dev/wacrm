// ============================================================
// scheduling/services.ts — service catalog validation + CRUD.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import type {
  DepositType,
  LocationMode,
  SchedulingService,
  SchedulingServiceInput,
  SchedulingServicePatch,
} from "./types";

export interface NormalizedServiceFields {
  name: string;
  description: string | null;
  duration_min: number;
  buffer_before_min: number;
  buffer_after_min: number;
  price_cents: number | null;
  active: boolean;
  location_mode: LocationMode;
  location_text: string | null;
  color: string | null;
  sort_order: number;
  capacity: number;
  deposit_required: boolean;
  deposit_type: DepositType;
  deposit_value: number | null;
}

const DEPOSIT_TYPES: readonly DepositType[] = ["fixed", "percent"];

const LOCATION_MODES: readonly LocationMode[] = [
  "in_person",
  "virtual",
  "phone",
  "other",
];

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export type ServiceValidationResult =
  | { ok: true; value: NormalizedServiceFields }
  | { ok: false; errors: string[] };

export function validateServiceInput(
  input: Partial<SchedulingServiceInput>,
): ServiceValidationResult {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const duration = input.duration_min;
  const bufferBefore = input.buffer_before_min ?? 0;
  const bufferAfter = input.buffer_after_min ?? 0;
  const price = input.price_cents ?? null;
  const capacity = input.capacity ?? 1;
  const locationMode = input.location_mode ?? "in_person";
  const description = input.description ?? null;
  const locationText = input.location_text ?? null;
  const color = input.color ?? null;
  const sortOrder = input.sort_order ?? 0;
  const depositRequired = input.deposit_required ?? false;
  const depositType = input.deposit_type ?? "fixed";
  const rawDepositValue = input.deposit_value ?? null;
  const errors: string[] = [];

  if (name.length < 1 || name.length > 120) {
    errors.push("El nombre del servicio debe tener entre 1 y 120 caracteres.");
  }
  if (description !== null && description.length > 1000) {
    errors.push("La descripción no puede superar 1000 caracteres.");
  }
  if (!isInt(duration) || duration < 5 || duration > 480) {
    errors.push("La duración debe estar entre 5 y 480 minutos.");
  }
  if (!isInt(bufferBefore) || bufferBefore < 0 || bufferBefore > 120) {
    errors.push("El buffer previo debe estar entre 0 y 120 minutos.");
  }
  if (!isInt(bufferAfter) || bufferAfter < 0 || bufferAfter > 120) {
    errors.push("El buffer posterior debe estar entre 0 y 120 minutos.");
  }
  if (price !== null && (!isInt(price) || price < 0)) {
    errors.push("El precio debe ser un entero en centavos mayor o igual a 0.");
  }
  if (!isInt(capacity) || capacity < 1 || capacity > 500) {
    errors.push("La capacidad debe estar entre 1 y 500.");
  } else if (capacity > 1) {
    errors.push(
      "Las citas con cupo para clases (capacidad > 1) no están disponibles todavía.",
    );
  }
  if (!LOCATION_MODES.includes(locationMode)) {
    errors.push("La modalidad del servicio no es válida.");
  }
  if (locationText !== null && locationText.length > 300) {
    errors.push("La ubicación no puede superar 300 caracteres.");
  }
  if (color !== null && color.length > 32) {
    errors.push("El color no puede superar 32 caracteres.");
  }
  if (!isInt(sortOrder)) {
    errors.push("El orden debe ser un número entero.");
  }
  if (!DEPOSIT_TYPES.includes(depositType)) {
    errors.push("El tipo de abono debe ser fijo o porcentual.");
  }
  let depositValue: number | null = null;
  if (depositRequired) {
    if (depositType === "fixed") {
      if (!isInt(rawDepositValue) || rawDepositValue <= 0) {
        errors.push("El abono fijo debe ser un entero positivo en centavos.");
      } else {
        depositValue = rawDepositValue;
      }
    } else if (depositType === "percent") {
      if (!isInt(rawDepositValue) || rawDepositValue < 1 || rawDepositValue > 100) {
        errors.push("El abono porcentual debe estar entre 1 y 100.");
      } else if (!isInt(price) || price <= 0) {
        errors.push("El servicio debe tener un precio mayor a 0 para usar abono porcentual.");
      } else if (Math.floor((price * rawDepositValue) / 100) <= 0) {
        errors.push("El abono porcentual debe resultar mayor a 0.");
      } else {
        depositValue = rawDepositValue;
      }
    }
  } else if (rawDepositValue !== null && (!isInt(rawDepositValue) || rawDepositValue <= 0)) {
    errors.push("El valor del abono debe ser un entero positivo.");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      description,
      duration_min: duration as number,
      buffer_before_min: bufferBefore as number,
      buffer_after_min: bufferAfter as number,
      price_cents: price,
      active: input.active ?? true,
      location_mode: locationMode,
      location_text: locationText,
      color,
      sort_order: sortOrder as number,
      capacity: capacity as number,
      deposit_required: depositRequired,
      deposit_type: depositType,
      deposit_value: depositRequired ? depositValue : null,
    },
  };
}

export async function listSchedulingServices(
  db: SupabaseClient,
  accountId: string,
  options: { activeOnly?: boolean } = {},
): Promise<SchedulingService[]> {
  let query = db
    .from("scheduling_services")
    .select("*")
    .eq("account_id", accountId);
  if (options.activeOnly) query = query.eq("active", true);
  const { data, error } = await query
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true });
  if (error) {
    console.error("[scheduling] services list failed:", error.code);
    throw new Error("No se pudieron cargar los servicios.");
  }
  return (data ?? []) as SchedulingService[];
}

export async function getSchedulingService(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<SchedulingService | null> {
  const { data, error } = await db
    .from("scheduling_services")
    .select("*")
    .eq("account_id", accountId)
    .eq("id", id)
    .maybeSingle();
  if (error) {
    console.error("[scheduling] service fetch failed:", error.code);
    throw new Error("No se pudo cargar el servicio.");
  }
  return (data as SchedulingService | null) ?? null;
}

export type ServiceMutationResult =
  | { ok: true; service: SchedulingService }
  | {
      ok: false;
      code: "validation" | "not_found" | "db";
      errors: string[];
    };

export async function createSchedulingService(
  db: SupabaseClient,
  args: {
    accountId: string;
    input: Partial<SchedulingServiceInput>;
    createdBy?: string | null;
  },
): Promise<ServiceMutationResult> {
  const validation = validateServiceInput(args.input);
  if (!validation.ok) {
    return { ok: false, code: "validation", errors: validation.errors };
  }
  const { data, error } = await db
    .from("scheduling_services")
    .insert({
      account_id: args.accountId,
      created_by: args.createdBy ?? null,
      ...validation.value,
    })
    .select("*")
    .single();
  if (error) {
    console.error("[scheduling] service insert failed:", error.code);
    return {
      ok: false,
      code: "db",
      errors: ["No se pudo crear el servicio."],
    };
  }
  return { ok: true, service: data as SchedulingService };
}

export async function updateSchedulingService(
  db: SupabaseClient,
  args: {
    accountId: string;
    id: string;
    patch: SchedulingServicePatch;
  },
): Promise<ServiceMutationResult> {
  const existing = await getSchedulingService(db, args.accountId, args.id);
  if (!existing) {
    return {
      ok: false,
      code: "not_found",
      errors: ["Servicio no encontrado."],
    };
  }
  const merged = { ...existing, ...args.patch };
  const validation = validateServiceInput(merged);
  if (!validation.ok) {
    return { ok: false, code: "validation", errors: validation.errors };
  }
  const { data, error } = await db
    .from("scheduling_services")
    .update(validation.value)
    .eq("account_id", args.accountId)
    .eq("id", args.id)
    .select("*")
    .maybeSingle();
  if (error) {
    console.error("[scheduling] service update failed:", error.code);
    return {
      ok: false,
      code: "db",
      errors: ["No se pudo actualizar el servicio."],
    };
  }
  if (!data) {
    return {
      ok: false,
      code: "not_found",
      errors: ["Servicio no encontrado."],
    };
  }
  return { ok: true, service: data as SchedulingService };
}

export async function deleteSchedulingService(
  db: SupabaseClient,
  args: { accountId: string; id: string },
): Promise<{ ok: true } | { ok: false; code: "not_found" | "db"; errors: string[] }> {
  const { error, count } = await db
    .from("scheduling_services")
    .delete({ count: "exact" })
    .eq("account_id", args.accountId)
    .eq("id", args.id);
  if (error) {
    console.error("[scheduling] service delete failed:", error.code);
    return {
      ok: false,
      code: "db",
      errors: [
        error.code === "23503"
          ? "No se puede eliminar un servicio con citas asociadas."
          : "No se pudo eliminar el servicio.",
      ],
    };
  }
  if (count === 0) {
    return {
      ok: false,
      code: "not_found",
      errors: ["Servicio no encontrado."],
    };
  }
  return { ok: true };
}

export async function listServiceStaffIds(
  db: SupabaseClient,
  accountId: string,
  serviceId: string,
): Promise<string[]> {
  const { data, error } = await db
    .from("scheduling_service_staff")
    .select("staff_id")
    .eq("account_id", accountId)
    .eq("service_id", serviceId);
  if (error) {
    console.error("[scheduling] service staff list failed:", error.code);
    throw new Error("No se pudo cargar el equipo del servicio.");
  }
  return ((data ?? []) as Array<{ staff_id: string }>).map((r) => r.staff_id);
}

export async function setServiceStaff(
  db: SupabaseClient,
  args: { accountId: string; serviceId: string; staffIds: string[] },
): Promise<{ ok: true } | { ok: false; code: "not_found" | "db"; errors: string[] }> {
  const service = await getSchedulingService(db, args.accountId, args.serviceId);
  if (!service) {
    return { ok: false, code: "not_found", errors: ["Servicio no encontrado."] };
  }
  const uniqueIds = [...new Set(args.staffIds)];
  if (uniqueIds.length > 0) {
    const { data: staffRows, error: staffError } = await db
      .from("scheduling_staff")
      .select("id")
      .eq("account_id", args.accountId)
      .in("id", uniqueIds);
    if (staffError) {
      console.error("[scheduling] service staff verify failed:", staffError.code);
      return { ok: false, code: "db", errors: ["No se pudo verificar el equipo."] };
    }
    if (((staffRows ?? []) as Array<{ id: string }>).length !== uniqueIds.length) {
      return {
        ok: false,
        code: "not_found",
        errors: ["Uno de los profesionales no pertenece a la cuenta."],
      };
    }
  }

  const { error: deleteError } = await db
    .from("scheduling_service_staff")
    .delete()
    .eq("account_id", args.accountId)
    .eq("service_id", args.serviceId);
  if (deleteError) {
    console.error("[scheduling] service staff clear failed:", deleteError.code);
    return { ok: false, code: "db", errors: ["No se pudo actualizar el equipo."] };
  }
  if (uniqueIds.length === 0) return { ok: true };

  const { error: insertError } = await db.from("scheduling_service_staff").insert(
    uniqueIds.map((staffId) => ({
      account_id: args.accountId,
      service_id: args.serviceId,
      staff_id: staffId,
    })),
  );
  if (insertError) {
    console.error("[scheduling] service staff insert failed:", insertError.code);
    return { ok: false, code: "db", errors: ["No se pudo actualizar el equipo."] };
  }
  return { ok: true };
}
