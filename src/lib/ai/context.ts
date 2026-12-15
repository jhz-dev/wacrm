import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import {
  aiContextMessageLimit,
  formatImageTurn,
  formatVoiceTranscript,
  MAX_CONTACT_FACTS,
} from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type: string | null
  content_text: string | null
}

export interface BuildContextOptions {
  /** Skip one persisted message row (by its WhatsApp wamid). The
   *  auto-reply dispatch uses this for inbound IMAGES: the webhook
   *  already stored the row (caption included), but the dispatch
   *  re-attaches the same message as a fresh turn WITH the image bytes
   *  — without the exclusion the caption would appear twice and the
   *  stale row would falsely claim the model can't see the photo. */
  excludeMessageId?: string
}

export interface AgentContext {
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
  /** Rolling summary of earlier turns (null until one is generated). */
  summary: string | null
  /** Long-term facts about the contact, most recently updated first. */
  contactFacts: string[]
}

/**
 * Fetch the last N messages of a conversation and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Voice notes whose transcript was
 * persisted (`content_type='audio'` with non-null `content_text`, written
 * by the auto-reply's STT step) are included and marked as
 * transcriptions. Persisted IMAGES (`content_type='image'`, caption in
 * `content_text` or null) are included as marked text turns — the bytes
 * live in object storage / Meta's CDN, not in the model context, so a
 * historical photo re-read here always carries the "unseen" note (the
 * turn that originally attached it saw the image in its own dispatch).
 * Everything else non-text (documents, video, templates, interactive)
 * is excluded — it carries no text to model.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  opts: BuildContextOptions = {},
): Promise<ChatMessage[]> {
  let query = db
    .from('messages')
    .select('sender_type, content_type, content_text')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'audio', 'image'])
  if (opts.excludeMessageId) {
    query = query.neq('message_id', opts.excludeMessageId)
  }
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  return rows
    .filter(
      (m) =>
        // Images are context even without a caption (the marker itself
        // tells the model a photo was sent); text/audio need content.
        m.content_type === 'image' ||
        Boolean(m.content_text && m.content_text.trim()),
    )
    .map((m) => ({
      role: (m.sender_type === 'customer' ? 'user' : 'assistant') as
        | 'user'
        | 'assistant',
      content:
        m.content_type === 'audio'
          ? formatVoiceTranscript(m.content_text!)
          : m.content_type === 'image'
            ? formatImageTurn({
                caption: m.content_text,
                imageAttached: false,
              })
            : m.content_text!.trim(),
    }))
}

/**
 * Assemble the full agent context for one reply: recent turns + the
 * conversation's rolling summary + long-term contact facts.
 *
 * Memory reads are account-scoped (`account_id` + `conversation_id` /
 * `contact_id`) and best-effort: a failed summary/facts lookup degrades
 * to `null` / `[]` instead of blocking the reply. Messages keep the
 * historical behavior (throws on error, handled by the dispatch's
 * outer try/catch).
 */
export async function buildAgentContext(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  contactId: string | null,
  opts: BuildContextOptions = {},
): Promise<AgentContext> {
  const messages = await buildConversationContext(
    db,
    conversationId,
    undefined,
    opts,
  )

  let summary: string | null = null
  try {
    const { data, error } = await db
      .from('conversations')
      .select('ai_summary')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.warn('[ai context] summary lookup failed (continuing):', error.message)
    } else {
      const value = (data as { ai_summary?: string | null } | null)?.ai_summary
      if (typeof value === 'string' && value.trim()) summary = value.trim()
    }
  } catch (err) {
    console.warn(
      '[ai context] summary lookup failed (continuing):',
      err instanceof Error ? err.message : err,
    )
  }

  let contactFacts: string[] = []
  if (contactId) {
    try {
      const { data, error } = await db
        .from('ai_contact_memory')
        .select('fact')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('updated_at', { ascending: false })
        .limit(MAX_CONTACT_FACTS)
      if (error) {
        console.warn('[ai context] contact facts lookup failed (continuing):', error.message)
      } else if (Array.isArray(data)) {
        contactFacts = (data as { fact?: unknown }[])
          .map((row) => (typeof row.fact === 'string' ? row.fact.trim() : ''))
          .filter(Boolean)
      }
    } catch (err) {
      console.warn(
        '[ai context] contact facts lookup failed (continuing):',
        err instanceof Error ? err.message : err,
      )
    }
  }

  return { messages, summary, contactFacts }
}
