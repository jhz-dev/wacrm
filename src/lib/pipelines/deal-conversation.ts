import type { Conversation, Deal } from "@/types";

/**
 * Resolve the conversation the deal drawer should deep-link to.
 *
 * Existing deals created by lead qualification already persist
 * `conversation_id`, so prefer it and never depend on the async
 * contact-conversation fetch. For deals without one (e.g. manual deals)
 * fall back to the freshest conversation fetched for the selected contact,
 * ignoring stale state left over from a previously selected contact.
 */
export function resolveDealConversationId(
  deal: Pick<Deal, "conversation_id"> | null | undefined,
  linkedConversation: Pick<Conversation, "id" | "contact_id"> | null | undefined,
  contactId: string,
): string | null {
  const dealConversationId = deal?.conversation_id?.trim();
  if (dealConversationId) return dealConversationId;

  if (!contactId || !linkedConversation) return null;
  if (linkedConversation.contact_id !== contactId) return null;
  return linkedConversation.id || null;
}

/** Inbox deep-link convention: `/inbox?c=<conversationId>`. */
export function inboxConversationHref(conversationId: string): string {
  return `/inbox?c=${encodeURIComponent(conversationId)}`;
}
