"use client";

// ============================================================
// Settings → Pagos: "Cuentas para transferencia / Bre-B".
//
// Visible ONLY when the account has the `payments.bank_transfer`
// entitlement AND the `payments_bank_transfer_enabled` DB flag is on
// (client snapshot via FeatureFlagsProvider; server routes remain the
// authority). Reads are member-visible; mutations are admin+.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  Building2,
  Check,
  Loader2,
  Pencil,
  Plus,
  Star,
  Trash2,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useFeatureFlag, useFeature } from "@/components/providers/feature-flags-provider";
import { useAuth } from "@/hooks/use-auth";
import { hasMinRole } from "@/lib/auth/roles";
import {
  validateBankAccountInput,
  type BankAccountDto,
  type BankAccountType,
  type BankIdType,
} from "@/lib/payments/validation";

export interface BankAccountFormState {
  label: string;
  bankName: string;
  accountType: BankAccountType;
  accountNumber: string;
  idType: BankIdType;
  idNumber: string;
  holderName: string;
  breBKey: string;
  isDefault: boolean;
}

export const EMPTY_BANK_ACCOUNT_FORM: BankAccountFormState = {
  label: "",
  bankName: "",
  accountType: "savings",
  accountNumber: "",
  idType: "cc",
  idNumber: "",
  holderName: "",
  breBKey: "",
  isDefault: false,
};

export function bankAccountFormFromDto(dto: BankAccountDto): BankAccountFormState {
  return {
    label: dto.label,
    bankName: dto.bankName,
    accountType: dto.accountType,
    accountNumber: dto.accountNumber,
    idType: dto.idType,
    idNumber: dto.idNumber,
    holderName: dto.holderName,
    breBKey: dto.breBKey ?? "",
    isDefault: dto.isDefault,
  };
}

export function BankAccountFormFields({
  form,
  onChange,
  disabled,
  idPrefix = "bank-account",
}: {
  form: BankAccountFormState;
  onChange: (next: BankAccountFormState) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const t = useTranslations("Payments.bankAccounts");
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-label`}>{t("fields.label")}</Label>
        <Input
          id={`${idPrefix}-label`}
          value={form.label}
          onChange={(e) => onChange({ ...form, label: e.target.value })}
          placeholder={t("fields.labelPlaceholder")}
          disabled={disabled}
          autoComplete="off"
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-bank`}>{t("fields.bankName")}</Label>
          <Input
            id={`${idPrefix}-bank`}
            value={form.bankName}
            onChange={(e) => onChange({ ...form, bankName: e.target.value })}
            placeholder={t("fields.bankNamePlaceholder")}
            disabled={disabled}
            autoComplete="off"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-type`}>{t("fields.accountType")}</Label>
          <select
            id={`${idPrefix}-type`}
            value={form.accountType}
            onChange={(e) =>
              onChange({
                ...form,
                accountType: e.target.value as BankAccountType,
              })
            }
            disabled={disabled}
            className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm text-foreground outline-none focus-visible:border-ring disabled:opacity-50"
          >
            <option value="savings">{t("fields.savings")}</option>
            <option value="checking">{t("fields.checking")}</option>
          </select>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-number`}>{t("fields.accountNumber")}</Label>
        <Input
          id={`${idPrefix}-number`}
          value={form.accountNumber}
          onChange={(e) => onChange({ ...form, accountNumber: e.target.value })}
          inputMode="numeric"
          disabled={disabled}
          autoComplete="off"
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-id-type`}>{t("fields.idType")}</Label>
          <select
            id={`${idPrefix}-id-type`}
            value={form.idType}
            onChange={(e) =>
              onChange({ ...form, idType: e.target.value as BankIdType })
            }
            disabled={disabled}
            className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm text-foreground outline-none focus-visible:border-ring disabled:opacity-50"
          >
            <option value="cc">{t("fields.cc")}</option>
            <option value="nit">{t("fields.nit")}</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-id-number`}>{t("fields.idNumber")}</Label>
          <Input
            id={`${idPrefix}-id-number`}
            value={form.idNumber}
            onChange={(e) => onChange({ ...form, idNumber: e.target.value })}
            inputMode="numeric"
            disabled={disabled}
            autoComplete="off"
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-holder`}>{t("fields.holderName")}</Label>
        <Input
          id={`${idPrefix}-holder`}
          value={form.holderName}
          onChange={(e) => onChange({ ...form, holderName: e.target.value })}
          placeholder={t("fields.holderNamePlaceholder")}
          disabled={disabled}
          autoComplete="off"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-breb`}>{t("fields.breBKey")}</Label>
        <Input
          id={`${idPrefix}-breb`}
          value={form.breBKey}
          onChange={(e) => onChange({ ...form, breBKey: e.target.value })}
          disabled={disabled}
          autoComplete="off"
        />
        <p className="text-xs text-muted-foreground">{t("fields.breBKeyHint")}</p>
      </div>
      <label className="flex items-center gap-2 text-sm text-foreground">
        <input
          type="checkbox"
          checked={form.isDefault}
          onChange={(e) =>
            onChange({ ...form, isDefault: e.target.checked })
          }
          disabled={disabled}
          className="h-4 w-4 rounded border-border accent-primary"
        />
        {t("fields.isDefault")}
      </label>
    </div>
  );
}

export function BankAccountsList({
  accounts,
  canEdit,
  onEdit,
  onDelete,
  onSetDefault,
  busyId = null,
}: {
  accounts: BankAccountDto[];
  canEdit: boolean;
  onEdit?: (account: BankAccountDto) => void;
  onDelete?: (account: BankAccountDto) => void;
  onSetDefault?: (account: BankAccountDto) => void;
  busyId?: string | null;
}) {
  const t = useTranslations("Payments.bankAccounts");
  if (accounts.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center">
        <p className="text-sm font-medium text-foreground">{t("empty")}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t("emptyHint")}</p>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {accounts.map((account) => {
        const busy = busyId === account.id;
        return (
          <div
            key={account.id}
            className="rounded-lg border border-border p-3"
            data-bank-account-id={account.id}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Building2 className="h-4 w-4 shrink-0 text-primary" />
                <span className="truncate text-sm font-medium text-foreground">
                  {account.label}
                </span>
                {account.isDefault ? (
                  <Badge variant="default">{t("defaultBadge")}</Badge>
                ) : null}
              </div>
              {canEdit ? (
                <div className="flex items-center gap-1">
                  {!account.isDefault ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={busy}
                      onClick={() => onSetDefault?.(account)}
                    >
                      <Star className="h-3 w-3" />
                      {t("setDefault")}
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={busy}
                    onClick={() => onEdit?.(account)}
                  >
                    <Pencil className="h-3 w-3" />
                    {t("edit")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-destructive"
                    disabled={busy}
                    onClick={() => onDelete?.(account)}
                  >
                    {busy ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    {t("delete")}
                  </Button>
                </div>
              ) : null}
            </div>
            <dl className="mt-2 grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
              <div>
                <dt className="inline font-medium text-foreground">
                  {t("fields.bankName")}:
                </dt>{" "}
                <dd className="inline">{account.bankName}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-foreground">
                  {t("fields.accountType")}:
                </dt>{" "}
                <dd className="inline">
                  {account.accountType === "checking"
                    ? t("fields.checking")
                    : t("fields.savings")}
                </dd>
              </div>
              <div>
                <dt className="inline font-medium text-foreground">
                  {t("fields.accountNumber")}:
                </dt>{" "}
                <dd className="inline">{account.accountNumber}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-foreground">
                  {t("fields.holderName")}:
                </dt>{" "}
                <dd className="inline">{account.holderName}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-foreground">
                  {t("fields.idType")}:
                </dt>{" "}
                <dd className="inline">
                  {account.idType === "nit" ? t("fields.nit") : t("fields.cc")}{" "}
                  {account.idNumber}
                </dd>
              </div>
              {account.breBKey ? (
                <div>
                  <dt className="inline font-medium text-foreground">
                    {t("fields.breBKey")}:
                  </dt>{" "}
                  <dd className="inline">{account.breBKey}</dd>
                </div>
              ) : null}
            </dl>
          </div>
        );
      })}
    </div>
  );
}

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; accounts: BankAccountDto[] };

export function BankAccountsSettings() {
  const t = useTranslations("Payments.bankAccounts");
  const enabled = useFeature("payments.bank_transfer");
  const flagOn = useFeatureFlag("payments_bank_transfer_enabled");
  const visible = enabled && flagOn;

  const { accountId, accountRole } = useAuth();
  const canEdit = accountRole ? hasMinRole(accountRole, "admin") : false;

  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<BankAccountFormState>(EMPTY_BANK_ACCOUNT_FORM);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadAccounts = useCallback(async (): Promise<LoadState> => {
    try {
      const res = await fetch("/api/payments/bank-accounts");
      const data = (await res.json().catch(() => null)) as
        | { accounts?: BankAccountDto[] }
        | null;
      if (!res.ok || !Array.isArray(data?.accounts)) {
        return { status: "error" };
      }
      return { status: "ready", accounts: data.accounts };
    } catch {
      return { status: "error" };
    }
  }, []);

  useEffect(() => {
    if (!visible || !accountId) return;
    let active = true;
    void loadAccounts().then((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
    };
  }, [visible, accountId, loadAccounts]);

  if (!visible) return null;

  const accounts = state.status === "ready" ? state.accounts : [];

  const openCreate = () => {
    setEditingId(null);
    setForm(EMPTY_BANK_ACCOUNT_FORM);
    setFormOpen(true);
  };

  const openEdit = (account: BankAccountDto) => {
    setEditingId(account.id);
    setForm(bankAccountFormFromDto(account));
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setForm(EMPTY_BANK_ACCOUNT_FORM);
  };

  const reload = async () => {
    setState({ status: "loading" });
    setState(await loadAccounts());
  };

  const handleSave = async () => {
    const validation = validateBankAccountInput(form);
    if (!validation.ok) {
      toast.error(t(`validation.${validation.code}`));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(
        editingId
          ? `/api/payments/bank-accounts/${editingId}`
          : "/api/payments/bank-accounts",
        {
          method: editingId ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(form),
        },
      );
      const data = (await res.json().catch(() => null)) as
        | { error?: string }
        | null;
      if (!res.ok) {
        toast.error(data?.error || t("saveFailed"));
        return;
      }
      toast.success(editingId ? t("updateSuccess") : t("createSuccess"));
      closeForm();
      await reload();
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (account: BankAccountDto) => {
    if (!window.confirm(t("deleteConfirm", { label: account.label }))) return;
    setBusyId(account.id);
    try {
      const res = await fetch(`/api/payments/bank-accounts/${account.id}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => null)) as
        | { error?: string }
        | null;
      if (!res.ok) {
        toast.error(data?.error || t("deleteFailed"));
        return;
      }
      toast.success(t("deleteSuccess"));
      if (editingId === account.id) closeForm();
      await reload();
    } catch {
      toast.error(t("deleteFailed"));
    } finally {
      setBusyId(null);
    }
  };

  const handleSetDefault = async (account: BankAccountDto) => {
    setBusyId(account.id);
    try {
      const res = await fetch(`/api/payments/bank-accounts/${account.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isDefault: true }),
      });
      const data = (await res.json().catch(() => null)) as
        | { error?: string }
        | null;
      if (!res.ok) {
        toast.error(data?.error || t("defaultFailed"));
        return;
      }
      await reload();
    } catch {
      toast.error(t("defaultFailed"));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="mt-6">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Building2 className="h-4 w-4 text-primary" />
            {t("title")}
          </CardTitle>
          {canEdit ? (
            <Button
              variant="outline"
              size="sm"
              onClick={openCreate}
              disabled={saving}
            >
              <Plus className="mr-1 h-3.5 w-3.5" />
              {t("add")}
            </Button>
          ) : null}
        </div>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!canEdit ? (
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            {t("adminOnly")}
          </p>
        ) : null}

        {state.status === "loading" ? (
          <p className="text-sm text-muted-foreground">
            <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
            {t("loading")}
          </p>
        ) : null}

        {state.status === "error" ? (
          <div className="flex items-center gap-3 rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
            {t("loadError")}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setState({ status: "loading" });
                void loadAccounts().then(setState);
              }}
            >
              {t("retry")}
            </Button>
          </div>
        ) : null}

        {state.status === "ready" ? (
          <BankAccountsList
            accounts={accounts}
            canEdit={canEdit}
            onEdit={openEdit}
            onDelete={(account) => void handleDelete(account)}
            onSetDefault={(account) => void handleSetDefault(account)}
            busyId={busyId}
          />
        ) : null}

        {formOpen && canEdit ? (
          <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
            <BankAccountFormFields
              form={form}
              onChange={setForm}
              disabled={saving}
              idPrefix={editingId ? `bank-account-${editingId}` : "bank-account-new"}
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={closeForm}
                disabled={saving}
              >
                <X className="mr-1 h-3.5 w-3.5" />
                {t("cancel")}
              </Button>
              <Button
                size="sm"
                onClick={() => void handleSave()}
                disabled={saving}
              >
                {saving ? (
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="mr-1 h-3.5 w-3.5" />
                )}
                {saving ? t("saving") : t("save")}
              </Button>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
