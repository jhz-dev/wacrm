"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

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
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  centsToPriceInput,
  validateServiceFields,
  type ServiceFormFields,
} from "@/lib/scheduling/form-helpers";
import {
  createService,
  schedulingErrorMessage,
  updateService,
} from "@/lib/scheduling/client";
import type {
  DepositType,
  LocationMode,
  SchedulingService,
  SchedulingServiceInput,
  SchedulingStaff,
} from "@/lib/scheduling/types";

const selectClass =
  "h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary";

interface ServiceFormProps {
  service: SchedulingService | null;
  staffIds: string[];
  staff: SchedulingStaff[];
  onClose: () => void;
  onSaved: () => void;
}

export function ServiceForm({
  service,
  staffIds,
  staff,
  onClose,
  onSaved,
}: ServiceFormProps) {
  const t = useTranslations("Scheduling.settings");
  const [fields, setFields] = useState<ServiceFormFields>({
    name: service?.name ?? "",
    description: service?.description ?? "",
    durationMin: String(service?.duration_min ?? 30),
    bufferBeforeMin: String(service?.buffer_before_min ?? 0),
    bufferAfterMin: String(service?.buffer_after_min ?? 0),
    price: centsToPriceInput(service?.price_cents ?? null),
    locationMode: service?.location_mode ?? "in_person",
    locationText: service?.location_text ?? "",
    depositRequired: service?.deposit_required ?? false,
    depositType: service?.deposit_type ?? "fixed",
    depositValue:
      service?.deposit_value === null || service?.deposit_value === undefined
        ? ""
        : service.deposit_type === "percent"
          ? String(service.deposit_value)
          : centsToPriceInput(service.deposit_value),
  });
  const [active, setActive] = useState(service?.active ?? true);
  const [assigned, setAssigned] = useState<string[]>(staffIds);
  const [errors, setErrors] = useState<string[]>([]);
  const [submitError, setSubmitError] = useState("");
  const [saving, setSaving] = useState(false);

  const update = <K extends keyof ServiceFormFields>(
    key: K,
    value: ServiceFormFields[K],
  ) => setFields((prev) => ({ ...prev, [key]: value }));

  const toggleStaff = (id: string) => {
    setAssigned((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  async function handleSubmit() {
    setSubmitError("");
    const validation = validateServiceFields(fields);
    if (!validation.ok) {
      setErrors(
        validation.errors.map((key) => t(`services.validation.${key}`)),
      );
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const input: SchedulingServiceInput = {
        name: fields.name.trim(),
        description: fields.description.trim() || null,
        duration_min: Number(fields.durationMin),
        buffer_before_min: Number(fields.bufferBeforeMin),
        buffer_after_min: Number(fields.bufferAfterMin),
        price_cents: validation.priceCents,
        active,
        location_mode: fields.locationMode as LocationMode,
        location_text: fields.locationText.trim() || null,
        color: service?.color ?? null,
        sort_order: service?.sort_order ?? 0,
        capacity: 1,
        deposit_required: validation.depositRequired,
        deposit_type: validation.depositType,
        deposit_value: validation.depositValue,
      };
      if (service) {
        await updateService(service.id, input, assigned);
      } else {
        await createService(input, assigned);
      }
      toast.success(t("saved"));
      onSaved();
      onClose();
    } catch (err) {
      setSubmitError(
        schedulingErrorMessage(err, t("errorGeneric")),
      );
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {service ? t("edit") : t("services.add")}
          </DialogTitle>
          <DialogDescription>{t("services.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {errors.length > 0 ? (
            <ul
              role="alert"
              className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {errors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          ) : null}
          {submitError ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {submitError}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="service-name">{t("services.nameLabel")}</Label>
            <Input
              id="service-name"
              value={fields.name}
              onChange={(event) => update("name", event.target.value)}
              placeholder={t("services.namePlaceholder")}
              maxLength={120}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="service-description">
              {t("services.descriptionLabel")}
            </Label>
            <Textarea
              id="service-description"
              value={fields.description}
              onChange={(event) => update("description", event.target.value)}
              placeholder={t("services.descriptionPlaceholder")}
              maxLength={1000}
              rows={2}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="service-duration">
                {t("services.durationLabel")}
              </Label>
              <Input
                id="service-duration"
                type="number"
                min={5}
                max={480}
                value={fields.durationMin}
                onChange={(event) => update("durationMin", event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="service-buffer-before">
                {t("services.bufferBeforeLabel")}
              </Label>
              <Input
                id="service-buffer-before"
                type="number"
                min={0}
                max={120}
                value={fields.bufferBeforeMin}
                onChange={(event) =>
                  update("bufferBeforeMin", event.target.value)
                }
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="service-buffer-after">
                {t("services.bufferAfterLabel")}
              </Label>
              <Input
                id="service-buffer-after"
                type="number"
                min={0}
                max={120}
                value={fields.bufferAfterMin}
                onChange={(event) => update("bufferAfterMin", event.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="service-price">{t("services.priceLabel")}</Label>
              <Input
                id="service-price"
                inputMode="decimal"
                value={fields.price}
                onChange={(event) => update("price", event.target.value)}
                placeholder={t("services.pricePlaceholder")}
              />
              <p className="text-xs text-muted-foreground">
                {t("services.priceHint")}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="service-location-mode">
                {t("services.locationModeLabel")}
              </Label>
              <select
                id="service-location-mode"
                value={fields.locationMode}
                onChange={(event) =>
                  update("locationMode", event.target.value as LocationMode)
                }
                className={selectClass}
              >
                {(
                  ["in_person", "virtual", "phone", "other"] as const
                ).map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`services.locationModes.${mode}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-3 rounded-lg border border-border p-3">
            <div className="flex items-center gap-2">
              <Switch
                checked={fields.depositRequired}
                onCheckedChange={(next) => update("depositRequired", next)}
                aria-label={t("services.depositRequiredLabel")}
              />
              <span className="text-sm font-medium text-foreground">
                {t("services.depositRequiredLabel")}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("services.depositHint")}
            </p>
            {fields.depositRequired ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="service-deposit-type">
                    {t("services.depositTypeLabel")}
                  </Label>
                  <select
                    id="service-deposit-type"
                    value={fields.depositType}
                    onChange={(event) =>
                      update(
                        "depositType",
                        event.target.value as DepositType,
                      )
                    }
                    className={selectClass}
                  >
                    <option value="fixed">
                      {t("services.depositTypes.fixed")}
                    </option>
                    <option value="percent">
                      {t("services.depositTypes.percent")}
                    </option>
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="service-deposit-value">
                    {fields.depositType === "fixed"
                      ? t("services.depositValueFixedLabel")
                      : t("services.depositValuePercentLabel")}
                  </Label>
                  <Input
                    id="service-deposit-value"
                    type={fields.depositType === "percent" ? "number" : "text"}
                    inputMode={
                      fields.depositType === "percent" ? "numeric" : "decimal"
                    }
                    min={fields.depositType === "percent" ? 1 : undefined}
                    max={fields.depositType === "percent" ? 100 : undefined}
                    value={fields.depositValue}
                    onChange={(event) =>
                      update("depositValue", event.target.value)
                    }
                    placeholder={
                      fields.depositType === "fixed"
                        ? t("services.depositValueFixedPlaceholder")
                        : "20"
                    }
                  />
                </div>
              </div>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="service-location-text">
              {t("services.locationTextLabel")}
            </Label>
            <Input
              id="service-location-text"
              value={fields.locationText}
              onChange={(event) => update("locationText", event.target.value)}
              placeholder={t("services.locationTextPlaceholder")}
              maxLength={300}
            />
          </div>

          <div className="flex items-center gap-2">
            <Switch
              checked={active}
              onCheckedChange={setActive}
              aria-label={t("services.activeLabel")}
            />
            <span className="text-sm text-foreground">
              {t("services.activeLabel")}
            </span>
          </div>

          <div className="space-y-1.5">
            <p className="text-sm font-medium text-foreground">
              {t("services.staffLabel")}
            </p>
            {staff.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("services.staffEmpty")}
              </p>
            ) : (
              <div className="flex flex-wrap gap-3 rounded-lg border border-border p-3">
                {staff.map((member) => (
                  <label
                    key={member.id}
                    className="flex items-center gap-2 text-sm text-foreground"
                  >
                    <input
                      type="checkbox"
                      checked={assigned.includes(member.id)}
                      onChange={() => toggleStaff(member.id)}
                      className="h-4 w-4 accent-primary"
                    />
                    {member.name}
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {t("cancel")}
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={saving}>
            {saving ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("saving")}
              </>
            ) : (
              t("save")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
