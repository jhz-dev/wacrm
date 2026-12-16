"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Unlink,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  disconnectGoogleCalendar,
  getCalendarStatus,
  googleCalendarConnectHref,
  schedulingErrorMessage,
} from "@/lib/scheduling/client";
import type {
  CalendarIntegrationSafe,
  CalendarIntegrationStatus,
  CalendarStatusResponse,
  SchedulingStaff,
} from "@/lib/scheduling/types";
import { cn } from "@/lib/utils";

function statusLabelKey(status: CalendarIntegrationStatus): string {
  switch (status) {
    case "connected":
      return "statusConnected";
    case "needs_reauth":
      return "statusNeedsReauth";
    case "error":
      return "statusError";
    case "revoked":
      return "statusRevoked";
    case "disconnected":
      return "statusDisconnected";
  }
}

function formatSyncInstant(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

interface CalendarConnectionsPanelProps {
  status: CalendarStatusResponse;
  staff: SchedulingStaff[];
  disconnectingStaffId?: string | null;
  onDisconnect?: (staffId: string) => void;
}

export function CalendarConnectionsPanel({
  status,
  staff,
  disconnectingStaffId = null,
  onDisconnect,
}: CalendarConnectionsPanelProps) {
  const t = useTranslations("Scheduling.settings.calendars");
  const byStaff = new Map<string, CalendarIntegrationSafe>();
  for (const integration of status.integrations) {
    byStaff.set(integration.staff_id, integration);
  }

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-start gap-2">
        <CalendarDays className="mt-0.5 h-5 w-5 text-primary" />
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            {t("title")}
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("description")}
          </p>
        </div>
      </div>

      {!status.enabled ? (
        <div
          role="status"
          className="mt-4 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm"
        >
          <p className="font-medium text-foreground">{t("disabledTitle")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("disabledDescription")}
          </p>
        </div>
      ) : !status.configured ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300"
        >
          <p className="font-medium">{t("notConfigured")}</p>
          <p className="mt-1 text-xs opacity-90">{t("notConfiguredHint")}</p>
        </div>
      ) : staff.length === 0 ? (
        <p className="mt-4 rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
          {t("noStaff")}
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          {status.integrations.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-4 py-3 text-center text-xs text-muted-foreground">
              {t("noIntegrations")}
            </p>
          ) : null}
          <ul className="space-y-2">
            {staff.map((member) => {
              const integration = byStaff.get(member.id) ?? null;
              const connected = integration?.status === "connected";
              const needsReauth =
                integration?.status === "needs_reauth" ||
                integration?.status === "error";
              const canDisconnect =
                integration !== null &&
                integration.status !== "revoked" &&
                integration.status !== "disconnected";
              const lastSync = formatSyncInstant(
                integration?.last_synced_at ?? null,
              );
              const disconnecting = disconnectingStaffId === member.id;
              return (
                <li
                  key={member.id}
                  className="rounded-lg border border-border p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-medium text-foreground">
                          {member.name}
                        </p>
                        {integration ? (
                          <Badge
                            variant={
                              connected
                                ? "default"
                                : needsReauth
                                  ? "destructive"
                                  : "outline"
                            }
                          >
                            {connected ? (
                              <CheckCircle2 className="h-3 w-3" />
                            ) : null}
                            {t(statusLabelKey(integration.status))}
                          </Badge>
                        ) : null}
                      </div>
                      {integration ? (
                        <div className="space-y-0.5 text-xs text-muted-foreground">
                          {integration.provider_account_email ? (
                            <p>
                              {t("connectedAccount")}:{" "}
                              {integration.provider_account_email}
                            </p>
                          ) : null}
                          <p>
                            {t("lastSync")}:{" "}
                            {lastSync ?? t("neverSynced")}
                          </p>
                          {integration.last_error ? (
                            <p>
                              {t("lastError")}: {integration.last_error}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {!connected ? (
                        <a
                          href={googleCalendarConnectHref(member.id)}
                          className={cn(
                            buttonVariants({ variant: "outline", size: "sm" }),
                          )}
                        >
                          {integration
                            ? t("reconnect")
                            : t("connect")}
                        </a>
                      ) : null}
                      {canDisconnect && onDisconnect ? (
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={disconnecting}
                          onClick={() => onDisconnect(member.id)}
                        >
                          {disconnecting ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Unlink className="h-3.5 w-3.5" />
                          )}
                          {disconnecting
                            ? t("disconnecting")
                            : t("disconnect")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {needsReauth ? (
                    <div
                      role="alert"
                      className="mt-2 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{t("needsReauthWarning")}</span>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

interface CalendarConnectionsProps {
  staff: SchedulingStaff[];
}

export function CalendarConnections({ staff }: CalendarConnectionsProps) {
  const t = useTranslations("Scheduling.settings.calendars");
  const [status, setStatus] = useState<CalendarStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadFailed(false);
      try {
        const result = await getCalendarStatus();
        if (!cancelled) setStatus(result);
      } catch {
        if (!cancelled) setLoadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  async function handleDisconnect(staffId: string) {
    setDisconnectingId(staffId);
    try {
      await disconnectGoogleCalendar(staffId);
      toast.success(t("disconnected"));
      setReloadTick((value) => value + 1);
    } catch (err) {
      toast.error(schedulingErrorMessage(err, t("disconnectFailed")));
    } finally {
      setDisconnectingId(null);
    }
  }

  if (loading && !status) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-8 text-sm text-muted-foreground"
      >
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("loading")}
      </div>
    );
  }

  if ((loadFailed && !status) || !status) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
      >
        <span>{t("loadFailed")}</span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setReloadTick((value) => value + 1)}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("retry")}
        </Button>
      </div>
    );
  }

  return (
    <CalendarConnectionsPanel
      status={status}
      staff={staff}
      disconnectingStaffId={disconnectingId}
      onDisconnect={(staffId) => void handleDisconnect(staffId)}
    />
  );
}
