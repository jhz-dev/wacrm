"use client";

// ============================================================
// SeatsDialog — cambiar asientos del plan Business híbrido.
//
// Reutilizado desde Facturación (subscription-card) y Miembros
// (members-tab). Llama PATCH /api/billing/seats (RPC atómica 107).
// Reglas v1 sin prorrateo: el cambio aplica inmediato; el aumento se
// cobra completo en la próxima renovación, reducir no reembolsa y
// no puede quedar por debajo de la ocupación actual.
// ============================================================

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatCop } from "@/lib/currency";
import { MAX_SEATS, includedSeatsFor } from "@/lib/billing/seats";
import type { BillingInterval } from "@/lib/billing/types";

export interface SeatsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSeats: number;
  includedSeats?: number;
  used: number;
  billingInterval?: BillingInterval;
  extraSeatPriceCopMonthly?: number | null;
  extraSeatPriceCopYearly?: number | null;
  basePriceCopMonthly?: number | null;
  basePriceCopYearly?: number | null;
  status?: string | null;
  onUpdated?: (seats: number) => void;
}

export function SeatsDialog({
  open,
  onOpenChange,
  initialSeats,
  includedSeats = 2,
  used,
  billingInterval = "monthly",
  extraSeatPriceCopMonthly = null,
  extraSeatPriceCopYearly = null,
  basePriceCopMonthly = null,
  basePriceCopYearly = null,
  status = null,
  onUpdated,
}: SeatsDialogProps) {
  const t = useTranslations("Billing");
  const included = includedSeatsFor({
    maxAgents: null,
    includedSeats,
    extraSeatPriceCopMonthly: extraSeatPriceCopMonthly ?? 0,
  });
  const minSeats = Math.max(included, 1);
  const [seats, setSeats] = useState<string>(String(initialSeats));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setSeats(String(Math.max(minSeats, initialSeats)));
  }, [open, initialSeats, minSeats]);

  const parsed = Number(seats);
  const validInt = Number.isInteger(parsed) && parsed >= minSeats && parsed <= MAX_SEATS;
  const isYearly = billingInterval === "yearly";
  const extraCount = validInt ? Math.max(parsed - included, 0) : 0;
  const extraPrice = isYearly
    ? (extraSeatPriceCopYearly ?? 0)
    : (extraSeatPriceCopMonthly ?? 0);
  const basePrice = isYearly ? basePriceCopYearly : basePriceCopMonthly;
  const periodSuffix = isYearly ? t("settings.perYear") : t("settings.perMonth");
  const estimated =
    basePrice != null ? basePrice + extraCount * extraPrice : null;

  async function handleSave() {
    if (!validInt) {
      toast.error(t("checkout.seatsOutOfRange", { min: minSeats, max: MAX_SEATS }));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/billing/seats", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seats: parsed }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        toast.error(payload.error || t("settings.seatsUpdateFailed"));
        return;
      }
      toast.success(t("settings.seatsUpdatedToast", { seats: parsed }));
      onUpdated?.(parsed);
      onOpenChange(false);
    } catch (err) {
      console.error("[SeatsDialog] update error:", err);
      toast.error(t("settings.seatsUpdateFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="bg-popover border-border sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t("settings.seatsDialogTitle")}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t("settings.seatsDialogDesc", {
              price: formatCop(extraPrice),
              period: periodSuffix,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="seats-count" className="text-muted-foreground">
              {t("settings.seatsCountLabel")}
            </Label>
            <Input
              id="seats-count"
              type="number"
              min={minSeats}
              max={MAX_SEATS}
              value={seats}
              onChange={(e) => setSeats(e.target.value)}
              disabled={saving}
              className="bg-muted border-border text-foreground"
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.seatsBaseIncluded", { included })}
              {used > 0
                ? ` · ${t("settings.seatsOccupiedMin", { used })}`
                : ""}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings.seatsMaxHint", { max: MAX_SEATS })}
            </p>
          </div>

          {validInt ? (
            <div className="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
              {extraCount > 0 ? (
                <p className="text-muted-foreground">
                  {t("settings.seatsExtraLine", {
                    count: extraCount,
                    price: formatCop(extraPrice),
                    period: periodSuffix,
                  })}
                </p>
              ) : null}
              {estimated != null ? (
                <p className="font-medium text-foreground">
                  {t("settings.seatsCurrentTotal", {
                    total: formatCop(estimated),
                    period: periodSuffix,
                  })}
                </p>
              ) : null}
            </div>
          ) : null}

          <p className="text-xs text-muted-foreground">
            {status === "trialing"
              ? t("settings.seatsTrialFree")
              : t("settings.seatsRuleNoProrate")}
          </p>
        </div>

        <DialogFooter className="bg-popover border-border">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            {t("settings.cancel")}
          </Button>
          <Button onClick={handleSave} disabled={saving || !validInt}>
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t("settings.loading")}
              </>
            ) : (
              t("settings.manageSeats")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
