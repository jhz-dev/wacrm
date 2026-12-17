"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  listAvailability,
  SchedulingApiError,
} from "@/lib/scheduling/client";
import type { Slot } from "@/lib/scheduling/types";

interface AvailabilityPickerProps {
  serviceId: string;
  date: string;
  staffId?: string | null;
  timezone: string;
  selectedStartsAt?: string | null;
  selectedStaffId?: string | null;
  onSelect: (slot: Slot) => void;
  refreshKey?: number;
}

type PickerState =
  | { status: "loading"; slots: Slot[]; errorMessage: string }
  | { status: "ready"; slots: Slot[]; errorMessage: string }
  | { status: "error"; slots: Slot[]; errorMessage: string };

const INITIAL: PickerState = {
  status: "loading",
  slots: [],
  errorMessage: "",
};

export function AvailabilityPicker({
  serviceId,
  date,
  staffId,
  timezone,
  selectedStartsAt = null,
  selectedStaffId = null,
  onSelect,
  refreshKey = 0,
}: AvailabilityPickerProps) {
  const t = useTranslations("Scheduling.availability");
  const [state, setState] = useState<PickerState>(INITIAL);
  const [nonce, setNonce] = useState(0);

  const active = serviceId !== "" && date !== "";

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    async function load() {
      setState({ status: "loading", slots: [], errorMessage: "" });
      try {
        const res = await listAvailability({
          serviceId,
          date,
          staffId: staffId || undefined,
        });
        if (cancelled) return;
        setState({
          status: "ready",
          slots: res.slots ?? [],
          errorMessage: "",
        });
      } catch (err) {
        if (cancelled) return;
        const message = err instanceof SchedulingApiError ? err.message : "";
        setState({ status: "error", slots: [], errorMessage: message });
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [active, serviceId, date, staffId, refreshKey, nonce]);

  if (!active) {
    return (
      <p className="rounded-lg border border-dashed border-border bg-muted/40 px-3 py-4 text-xs text-muted-foreground">
        {t("hint")}
      </p>
    );
  }

  if (state.status === "loading") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-4 text-xs text-muted-foreground"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t("loading")}
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-3 text-xs text-destructive"
      >
        <span>{state.errorMessage || t("error")}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setNonce((n) => n + 1)}
        >
          <RefreshCw className="h-3 w-3" />
          {t("retry")}
        </Button>
      </div>
    );
  }

  if (state.slots.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-border bg-muted/40 px-3 py-4 text-xs text-muted-foreground">
        {t("empty")}
      </p>
    );
  }

  return (
    <div>
      <p className="mb-1.5 text-xs text-muted-foreground">
        {t("slotsLabel")} · {timezone}
      </p>
      <div
        role="group"
        aria-label={t("slotsLabel")}
        className="grid max-h-56 grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3"
      >
        {state.slots.map((slot) => {
          const time = slot.start_local.slice(11, 16) || slot.local_time;
          const selected =
            selectedStartsAt === slot.starts_at &&
            (selectedStaffId === null || selectedStaffId === slot.staff_id);
          return (
            <button
              key={`${slot.starts_at}-${slot.staff_id}`}
              type="button"
              aria-pressed={selected}
              title={t("slotFor", { time, staff: slot.staff_name })}
              onClick={() => onSelect(slot)}
              className={
                selected
                  ? "flex flex-col items-start rounded-lg border border-primary bg-primary/10 px-2.5 py-2 text-left text-xs text-primary"
                  : "flex flex-col items-start rounded-lg border border-border bg-card px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:border-primary/50 hover:bg-muted"
              }
            >
              <span className="font-medium">{time}</span>
              <span className="w-full truncate text-[11px] text-muted-foreground">
                {slot.staff_name}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
