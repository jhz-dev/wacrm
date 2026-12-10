import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import {
  aiContextMessageLimit,
  formatImageTurn,
  formatVoiceTranscript,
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
