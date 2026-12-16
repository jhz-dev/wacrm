"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Search } from "lucide-react";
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
import { Textarea } from "@/components/ui/textarea";
import { createClient } from "@/lib/supabase/client";
import { contactSearchFilter } from "@/lib/contacts/search-filter";
import { formatLocalDateTime, localDateString } from "@/lib/scheduling/time";
import {
  cancelAppointment,
  completeAppointment,
  createAppointment,
  noShowAppointment,
  rescheduleAppointment,
  schedulingErrorMessage,
  type AppointmentWithNames,
} from "@/lib/scheduling/client";
import type {
  SchedulingService,
  SchedulingStaff,
  Slot,
} from "@/lib/scheduling/types";
import { AvailabilityPicker } from "./availability-picker";

const selectClass =
  "h-9 w-full rounded-lg border border-border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-60";

export interface ContactOption {
  id: string;
  name?: string | null;
  phone?: string | null;
}

export function contactOptionLabel(
  contact: ContactOption,
  fallback: string,
): string {
  const name = contact.name?.trim();
  if (name && contact.phone) return `${name} · ${contact.phone}`;
  return name || contact.phone || fallback;
}

function appointmentContactLabel(
  appointment: AppointmentWithNames,
  fallback: string,
): string {
  const name = appointment.contact_name?.trim();
  if (name && appointment.contact_phone) {
    return `${name} · ${appointment.contact_phone}`;
  }
  return name || appointment.contact_phone || fallback;
}

// ------------------------------------------------------------
// Contact picker (search backed by the browser Supabase client,
// same RLS-scoped pattern as the Contacts page / deal form).
// ------------------------------------------------------------
function ContactPicker({
  fixedContact,
  selected,
  onSelect,
}: {
  fixedContact?: ContactOption;
  selected: ContactOption | null;
  onSelect: (contact: ContactOption | null) => void;
}) {
  const t = useTranslations("Scheduling");
  const [search, setSearch] = useState("");
  const [contacts, setContacts] = useState<ContactOption[]>(
    fixedContact ? [fixedContact] : [],
  );
  const [loading, setLoading] = useState(!fixedContact);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (fixedContact) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      (async () => {
        setLoading(true);
        setFailed(false);
        try {
          const supabase = createClient();
          let query = supabase
            .from("contacts")
            .select("id, name, phone")
            .order("name", { ascending: true })
            .limit(50);
          const filter = contactSearchFilter(search);
          if (filter) query = query.or(filter);
          const { data, error } = await query;
          if (cancelled) return;
          if (error) {
            setFailed(true);
            setContacts([]);
            return;
          }
          setContacts(
            ((data ?? []) as Array<{ id: string; name: string | null; phone: string | null }>).map(
              (row) => ({ id: row.id, name: row.name, phone: row.phone }),
            ),
          );
        } catch {
          if (!cancelled) {
            setFailed(true);
            setContacts([]);
          }
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, search.trim() === "" ? 0 : 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [search, fixedContact]);

  if (fixedContact) {
    return (
      <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground">
        {contactOptionLabel(fixedContact, t("agenda.unknownContact"))}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          id="scheduling-contact-search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t("appointment.contactSearchPlaceholder")}
          className="pl-8"
        />
      </div>
      <div className="max-h-36 overflow-y-auto rounded-lg border border-border">
        {loading ? (
          <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
            {t("appointment.contactLoading")}
          </p>
        ) : failed ? (
          <p role="alert" className="px-3 py-2 text-xs text-destructive">
            {t("appointment.contactSearchFailed")}
          </p>
        ) : contacts.length === 0 ? (
          <p className="px-3 py-2 text-xs text-muted-foreground">
            {search.trim() === ""
              ? t("appointment.contactSearchHint")
              : t("appointment.contactSearchEmpty")}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {contacts.map((contact) => {
              const isSelected = selected?.id === contact.id;
              const label = contactOptionLabel(contact, t("agenda.unknownContact"));
              return (
                <li key={contact.id}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onSelect(contact)}
                    className={
                      isSelected
                        ? "flex w-full items-center justify-between px-3 py-2 text-left text-sm text-primary"
                        : "flex w-full items-center justify-between px-3 py-2 text-left text-sm text-foreground hover:bg-muted"
                    }
                  >
                    <span className="truncate">{label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {selected ? (
        <p className="text-xs text-muted-foreground">
          {t("appointment.contactSelected")}:{" "}
          <span className="font-medium text-foreground">
            {contactOptionLabel(selected, t("agenda.unknownContact"))}
          </span>
        </p>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------
// Create manual appointment
// ------------------------------------------------------------
interface AppointmentDialogProps {
  fixedContact?: ContactOption;
  conversationId?: string | null;
  services: SchedulingService[];
  staff: SchedulingStaff[];
  timezone: string;
  defaultDate: string;
  onClose: () => void;
  onCreated: () => void;
}

export function AppointmentDialog({
  fixedContact,
  conversationId = null,
  services,
  staff,
  timezone,
  defaultDate,
  onClose,
  onCreated,
}: AppointmentDialogProps) {
  const t = useTranslations("Scheduling");
  const [requestId] = useState(() => crypto.randomUUID());
  const [contact, setContact] = useState<ContactOption | null>(
    fixedContact ?? null,
  );
  const [serviceId, setServiceId] = useState("");
  const [staffId, setStaffId] = useState("");
  const [date, setDate] = useState(defaultDate);
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const activeServices = services.filter((service) => service.active);
  const activeStaff = staff.filter((member) => member.active);

  async function handleSubmit() {
    if (!contact || !serviceId || !selectedSlot) {
      setError(t("appointment.validationRequired"));
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await createAppointment({
        contact_id: contact.id,
        service_id: serviceId,
        staff_id: selectedSlot.staff_id,
        starts_at: selectedSlot.starts_at,
        conversation_id: conversationId,
        notes: notes.trim() === "" ? null : notes.trim(),
        request_id: requestId,
      });
      toast.success(t("agenda.toastCreated"));
      onCreated();
      onClose();
    } catch (err) {
      setError(
        schedulingErrorMessage(err, t("appointment.errorGeneric")),
      );
      setSubmitting(false);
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
            {t("appointment.newTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("appointment.newDescription")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="scheduling-contact-search" className="text-muted-foreground">
              {t("appointment.contactLabel")}
            </Label>
            <ContactPicker
              fixedContact={fixedContact}
              selected={contact}
              onSelect={setContact}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="scheduling-service" className="text-muted-foreground">
                {t("appointment.serviceLabel")}
              </Label>
              <select
                id="scheduling-service"
                value={serviceId}
                onChange={(event) => {
                  setServiceId(event.target.value);
                  setSelectedSlot(null);
                }}
                className={selectClass}
              >
                <option value="">{t("appointment.servicePlaceholder")}</option>
                {activeServices.map((service) => (
                  <option key={service.id} value={service.id}>
                    {service.name} · {service.duration_min} min
                  </option>
                ))}
              </select>
              {activeServices.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t("agenda.noServices")}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="scheduling-staff" className="text-muted-foreground">
                {t("appointment.staffLabel")}
              </Label>
              <select
                id="scheduling-staff"
                value={staffId}
                onChange={(event) => {
                  setStaffId(event.target.value);
                  setSelectedSlot(null);
                }}
                className={selectClass}
              >
                <option value="">{t("appointment.staffAny")}</option>
                {activeStaff.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="scheduling-date" className="text-muted-foreground">
              {t("appointment.dateLabel")}
            </Label>
            <Input
              id="scheduling-date"
              type="date"
              value={date}
              onChange={(event) => {
                setDate(event.target.value);
                setSelectedSlot(null);
              }}
              className="sm:max-w-xs"
            />
            <p className="text-xs text-muted-foreground">
              {t("appointment.timezoneLabel", { timezone })}
            </p>
          </div>

          <div className="space-y-1.5">
            <p className="text-sm font-medium text-foreground">
              {t("availability.slotsLabel")}
            </p>
            <AvailabilityPicker
              serviceId={serviceId}
              date={date}
              staffId={staffId || null}
              timezone={timezone}
              selectedStartsAt={selectedSlot?.starts_at ?? null}
              selectedStaffId={selectedSlot?.staff_id ?? null}
              onSelect={setSelectedSlot}
            />
            {selectedSlot ? (
              <p className="text-xs text-primary">
                {selectedSlot.start_local} · {selectedSlot.staff_name}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="scheduling-notes" className="text-muted-foreground">
              {t("appointment.notesLabel")}
            </Label>
            <Textarea
              id="scheduling-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder={t("appointment.notesPlaceholder")}
              maxLength={1000}
              rows={2}
            />
            <p className="text-xs text-muted-foreground">
              {t("appointment.notesHint")}
            </p>
          </div>
        </div>

        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {t("settings.cancel")}
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            disabled={submitting || !contact || !serviceId || !selectedSlot}
          >
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("appointment.creating")}
              </>
            ) : (
              t("appointment.create")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------
// Reschedule appointment
// ------------------------------------------------------------
interface RescheduleDialogProps {
  appointment: AppointmentWithNames;
  services: SchedulingService[];
  staff: SchedulingStaff[];
  timezone: string;
  onClose: () => void;
  onDone: () => void;
}

export function RescheduleDialog({
  appointment,
  services,
  staff,
  timezone,
  onClose,
  onDone,
}: RescheduleDialogProps) {
  const t = useTranslations("Scheduling");
  const appointmentTimezone = appointment.timezone || timezone;
  const [requestId] = useState(() => crypto.randomUUID());
  const [date, setDate] = useState(() =>
    localDateString(new Date(appointment.starts_at), appointmentTimezone),
  );
  const [staffId, setStaffId] = useState(appointment.staff_id);
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const serviceName =
    services.find((service) => service.id === appointment.service_id)?.name ??
    appointment.service_name ??
    t("agenda.unknownService");

  const staffChoices = staff
    .filter((member) => member.active)
    .map((member) => ({ id: member.id, name: member.name }));
  if (
    appointment.staff_id &&
    !staffChoices.some((choice) => choice.id === appointment.staff_id)
  ) {
    staffChoices.unshift({
      id: appointment.staff_id,
      name: appointment.staff_name ?? t("agenda.unknownStaff"),
    });
  }

  async function handleSubmit() {
    if (!selectedSlot) {
      setError(t("appointment.validationRequired"));
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await rescheduleAppointment(appointment.id, {
        starts_at: selectedSlot.starts_at,
        staff_id: selectedSlot.staff_id,
        request_id: requestId,
      });
      toast.success(t("appointment.successRescheduled"));
      onDone();
      onClose();
    } catch (err) {
      setError(schedulingErrorMessage(err, t("appointment.errorGeneric")));
      setSubmitting(false);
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
            {t("appointment.rescheduleTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("appointment.rescheduleDescription")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              {t("appointment.currentAppointment", {
                service: serviceName,
                staff: appointment.staff_name ?? t("agenda.unknownStaff"),
                time: formatLocalDateTime(
                  new Date(appointment.starts_at),
                  appointmentTimezone,
                ),
              })}
            </p>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="reschedule-date" className="text-muted-foreground">
                {t("appointment.dateLabel")}
              </Label>
              <Input
                id="reschedule-date"
                type="date"
                value={date}
                onChange={(event) => {
                  setDate(event.target.value);
                  setSelectedSlot(null);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reschedule-staff" className="text-muted-foreground">
                {t("appointment.staffLabel")}
              </Label>
              <select
                id="reschedule-staff"
                value={staffId}
                onChange={(event) => {
                  setStaffId(event.target.value);
                  setSelectedSlot(null);
                }}
                className={selectClass}
              >
                <option value="">{t("appointment.staffAny")}</option>
                {staffChoices.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <p className="text-xs text-muted-foreground">
            {t("appointment.timezoneLabel", { timezone: appointmentTimezone })}
          </p>

          <AvailabilityPicker
            serviceId={appointment.service_id}
            date={date}
            staffId={staffId || null}
            timezone={appointmentTimezone}
            selectedStartsAt={selectedSlot?.starts_at ?? null}
            selectedStaffId={selectedSlot?.staff_id ?? null}
            onSelect={setSelectedSlot}
          />

          {selectedSlot ? (
            <p className="text-xs text-primary">
              {selectedSlot.start_local} · {selectedSlot.staff_name}
            </p>
          ) : null}
        </div>

        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {t("settings.cancel")}
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            disabled={submitting || !selectedSlot}
          >
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("appointment.rescheduling")}
              </>
            ) : (
              t("appointment.reschedule")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------
// Cancel appointment
// ------------------------------------------------------------
interface CancelDialogProps {
  appointment: AppointmentWithNames;
  timezone: string;
  onClose: () => void;
  onDone: () => void;
}

export function CancelAppointmentDialog({
  appointment,
  timezone,
  onClose,
  onDone,
}: CancelDialogProps) {
  const t = useTranslations("Scheduling");
  const [requestId] = useState(() => crypto.randomUUID());
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const contact =
    appointmentContactLabel(appointment, t("agenda.unknownContact"));

  async function handleSubmit() {
    setSubmitting(true);
    setError("");
    try {
      await cancelAppointment(appointment.id, {
        reason: reason.trim() === "" ? null : reason.trim(),
        request_id: requestId,
      });
      toast.success(t("appointment.successCancelled"));
      onDone();
      onClose();
    } catch (err) {
      setError(schedulingErrorMessage(err, t("appointment.errorGeneric")));
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t("appointment.cancelTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("appointment.cancelDescription", { contact })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {t("appointment.currentAppointment", {
              service:
                appointment.service_name ?? t("agenda.unknownService"),
              staff: appointment.staff_name ?? t("agenda.unknownStaff"),
              time: formatLocalDateTime(
                new Date(appointment.starts_at),
                appointment.timezone || timezone,
              ),
            })}
          </p>
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="cancel-reason" className="text-muted-foreground">
              {t("appointment.reasonLabel")}
            </Label>
            <Textarea
              id="cancel-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={t("appointment.reasonPlaceholder")}
              maxLength={200}
              rows={2}
            />
          </div>
        </div>

        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {t("settings.cancel")}
          </Button>
          <Button
            variant="destructive"
            onClick={() => void handleSubmit()}
            disabled={submitting}
          >
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("appointment.cancelling")}
              </>
            ) : (
              t("appointment.cancel")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------
// Complete / no-show confirmation
// ------------------------------------------------------------
interface ActionDialogProps {
  appointment: AppointmentWithNames;
  kind: "complete" | "no_show";
  onClose: () => void;
  onDone: () => void;
}

export function AppointmentActionDialog({
  appointment,
  kind,
  onClose,
  onDone,
}: ActionDialogProps) {
  const t = useTranslations("Scheduling");
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const contact =
    appointmentContactLabel(appointment, t("agenda.unknownContact"));

  const title =
    kind === "complete"
      ? t("appointment.completeTitle")
      : t("appointment.noShowTitle");
  const description =
    kind === "complete"
      ? t("appointment.completeDescription", { contact })
      : t("appointment.noShowDescription", { contact });

  async function handleSubmit() {
    setSubmitting(true);
    setError("");
    try {
      if (kind === "complete") {
        await completeAppointment(appointment.id, requestId);
        toast.success(t("appointment.successCompleted"));
      } else {
        await noShowAppointment(appointment.id, requestId);
        toast.success(t("appointment.successNoShow"));
      }
      onDone();
      onClose();
    } catch (err) {
      setError(schedulingErrorMessage(err, t("appointment.errorGeneric")));
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        ) : null}
        <DialogFooter className="bg-popover/50">
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            {t("settings.cancel")}
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {kind === "complete"
                  ? t("appointment.completing")
                  : t("appointment.confirmAction")}
              </>
            ) : kind === "complete" ? (
              t("appointment.complete")
            ) : (
              t("appointment.markNoShow")
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
