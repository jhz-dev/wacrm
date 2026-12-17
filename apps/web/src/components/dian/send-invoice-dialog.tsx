"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Mail, MessageCircle, Send } from "lucide-react";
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
import {
  dianErrorMessage,
  generateDianRequestId,
  sendDianInvoice,
  type DianContactProfileRow,
  type DianDeliveryChannel,
  type DianInvoiceRow,
} from "@/lib/dian/client";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

import { dianSelectClass } from "./dian-badges";

export interface DianConversationOption {
  id: string;
  contact_id?: string | null;
  last_inbound_at?: string | null;
}

export interface SendInvoiceContentProps {
  invoice: DianInvoiceRow;
  emailConfigured: boolean;
  conversations: DianConversationOption[];
  conversationsLoading: boolean;
  conversationsError: boolean;
  channel: DianDeliveryChannel;
  onChannelChange: (channel: DianDeliveryChannel) => void;
  conversationId: string;
  onConversationChange: (conversationId: string) => void;
  email: string;
  onEmailChange: (email: string) => void;
  sending: boolean;
  error: string;
  onCancel: () => void;
  onSend: () => void;
}

export function SendInvoiceContent({
  invoice,
  emailConfigured,
  conversations,
  conversationsLoading,
  conversationsError,
  channel,
  onChannelChange,
  conversationId,
  onConversationChange,
  email,
  onEmailChange,
  sending,
  error,
  onCancel,
  onSend,
}: SendInvoiceContentProps) {
  const t = useTranslations("Dian");
  const docsReady = Boolean(invoice.xml_path && invoice.pdf_path);
  const whatsappBlocked =
    !docsReady || conversationsLoading || conversationId.trim() === "";
  const emailBlocked =
    !docsReady || !emailConfigured || email.trim() === "";

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">
          {t("delivery.title")}
        </DialogTitle>
        <DialogDescription>{t("delivery.description")}</DialogDescription>
      </DialogHeader>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      {!docsReady ? (
        <div
          role="status"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          {t("delivery.docsPending")}
        </div>
      ) : null}

      <div
        role="tablist"
        aria-label={t("delivery.title")}
        className="grid grid-cols-2 gap-2"
      >
        <Button
          type="button"
          size="sm"
          variant={channel === "whatsapp" ? "default" : "outline"}
          aria-pressed={channel === "whatsapp"}
          onClick={() => onChannelChange("whatsapp")}
        >
          <MessageCircle className="h-3.5 w-3.5" />
          {t("delivery.channelWhatsapp")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={channel === "email" ? "default" : "outline"}
          aria-pressed={channel === "email"}
          onClick={() => onChannelChange("email")}
        >
          <Mail className="h-3.5 w-3.5" />
          {t("delivery.channelEmail")}
        </Button>
      </div>

      {channel === "whatsapp" ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {t("delivery.whatsappHint")}
          </p>
          <Label htmlFor="dian-send-conversation" className="text-xs">
            {t("delivery.conversationLabel")}
          </Label>
          {conversationsLoading ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              {t("delivery.conversationLoading")}
            </p>
          ) : conversationsError ? (
            <p role="alert" className="text-xs text-destructive">
              {t("delivery.conversationError")}
            </p>
          ) : conversations.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("delivery.conversationEmpty")}
            </p>
          ) : (
            <select
              id="dian-send-conversation"
              className={cn(dianSelectClass, "w-full")}
              value={conversationId}
              onChange={(event) => onConversationChange(event.target.value)}
              disabled={sending}
            >
              <option value="">
                {t("delivery.conversationPlaceholder")}
              </option>
              {conversations.map((conversation) => (
                <option key={conversation.id} value={conversation.id}>
                  {conversation.id}
                </option>
              ))}
            </select>
          )}
          {!conversationsLoading &&
          conversations.length > 0 &&
          conversationId.trim() === "" ? (
            <p className="text-xs text-muted-foreground">
              {t("delivery.conversationRequired")}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {t("delivery.emailHint")}
          </p>
          {!emailConfigured ? (
            <div
              role="status"
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              {t("delivery.emailConfigRequired")}
            </div>
          ) : null}
          <Label htmlFor="dian-send-email" className="text-xs">
            {t("delivery.emailLabel")}
          </Label>
          <Input
            id="dian-send-email"
            type="email"
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            placeholder={t("delivery.emailPlaceholder")}
            disabled={sending || !emailConfigured}
            autoComplete="off"
          />
        </div>
      )}

      <DialogFooter className="bg-popover/50">
        <Button variant="outline" onClick={onCancel} disabled={sending}>
          {t("delivery.cancel")}
        </Button>
        <Button
          onClick={onSend}
          disabled={
            sending ||
            (channel === "whatsapp" ? whatsappBlocked : emailBlocked)
          }
          data-testid="dian-send-submit"
        >
          {sending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Send className="h-3.5 w-3.5" />
          )}
          {sending
            ? t("delivery.sending")
            : channel === "whatsapp"
              ? t("delivery.sendWhatsapp")
              : t("delivery.sendEmail")}
        </Button>
      </DialogFooter>
    </div>
  );
}

export interface SendInvoiceDialogProps {
  invoice: DianInvoiceRow;
  profile: DianContactProfileRow | null;
  contactEmail?: string | null;
  emailConfigured: boolean;
  initialChannel?: DianDeliveryChannel;
  onClose: () => void;
  onSent?: () => void | Promise<void>;
}

export function SendInvoiceDialog({
  invoice,
  profile,
  contactEmail,
  emailConfigured,
  initialChannel = "whatsapp",
  onClose,
  onSent,
}: SendInvoiceDialogProps) {
  const t = useTranslations("Dian");
  const [channel, setChannel] = useState<DianDeliveryChannel>(initialChannel);
  const [email, setEmail] = useState(
    profile?.email ?? contactEmail ?? "",
  );
  const [conversations, setConversations] = useState<DianConversationOption[]>(
    [],
  );
  const [conversationsLoading, setConversationsLoading] = useState(
    Boolean(invoice.contact_id),
  );
  const [conversationsError, setConversationsError] = useState(false);
  const [conversationId, setConversationId] = useState(
    invoice.conversation_id ?? "",
  );
  const [requestId] = useState(() => generateDianRequestId());
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const contactId = invoice.contact_id;
    if (!contactId) {
      setConversationsLoading(false);
      return;
    }
    (async () => {
      setConversationsLoading(true);
      setConversationsError(false);
      try {
        const supabase = createClient();
        const { data, error: convError } = await supabase
          .from("conversations")
          .select("id, contact_id, last_inbound_at")
          .eq("contact_id", contactId)
          .order("last_message_at", { ascending: false })
          .limit(20);
        if (cancelled) return;
        if (convError) {
          setConversationsError(true);
          setConversations([]);
          return;
        }
        const rows = Array.isArray(data)
          ? (data as Array<{
              id: string;
              contact_id?: string | null;
              last_inbound_at?: string | null;
            }>)
          : [];
        setConversations(rows);
        setConversationId((current) => {
          if (current) return current;
          return rows[0]?.id ?? "";
        });
      } catch {
        if (!cancelled) {
          setConversationsError(true);
          setConversations([]);
        }
      } finally {
        if (!cancelled) setConversationsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [invoice.contact_id]);

  async function handleSend() {
    if (sending) return;
    setSending(true);
    setError("");
    try {
      await sendDianInvoice(invoice.id, {
        channel,
        ...(channel === "whatsapp"
          ? { conversationId }
          : { email: email.trim() }),
        requestId,
      });
      toast.success(t("delivery.queuedToast"));
      await onSent?.();
      onClose();
    } catch (err) {
      setError(dianErrorMessage(err, t, t("delivery.error")));
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next: boolean) => {
        if (!next && !sending) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-lg">
        <SendInvoiceContent
          invoice={invoice}
          emailConfigured={emailConfigured}
          conversations={conversations}
          conversationsLoading={conversationsLoading}
          conversationsError={conversationsError}
          channel={channel}
          onChannelChange={setChannel}
          conversationId={conversationId}
          onConversationChange={setConversationId}
          email={email}
          onEmailChange={setEmail}
          sending={sending}
          error={error}
          onCancel={onClose}
          onSend={() => void handleSend()}
        />
      </DialogContent>
    </Dialog>
  );
}
