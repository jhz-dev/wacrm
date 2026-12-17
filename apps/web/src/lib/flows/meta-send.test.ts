import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  insertedMessage: null as Record<string, unknown> | null,
  quotaAssert: null as null | ((...args: unknown[]) => Promise<unknown>),
  sendText: null as null | ((args: Record<string, unknown>) => Promise<{ messageId: string }>),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTextMessage: (args: Record<string, unknown>) =>
    state.sendText
      ? state.sendText(args)
      : Promise.resolve({ messageId: 'wamid.text' }),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.buttons' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
}))

vi.mock('@/lib/billing/conversation-quota', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/billing/conversation-quota')>()
  return {
    ...actual,
    assertConversationSendAllowed: (...args: unknown[]) =>
      state.quotaAssert ? state.quotaAssert(...args) : Promise.resolve({ allowed: true }),
  }
})

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        update: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') state.insertedMessage = row
          return builder
        },
        maybeSingle: async () => {
          if (table === 'contacts') {
            return {
              data: { id: 'ct-1', phone: '15551234567', wa_user_id: null },
              error: null,
            }
          }
          if (table === 'conversations') return { data: { id: 'cv-1' }, error: null }
          return { data: null, error: null }
        },
        single: async () => {
          if (table === 'whatsapp_config') {
            return {
              data: { phone_number_id: 'pn-1', access_token: 'token' },
              error: null,
            }
          }
          return { data: null, error: null }
        },
        then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
          resolve({ data: null, error: null }),
      }
      return builder
    },
  }),
}))

import { engineSendText } from './meta-send'
import { ConversationQuotaExceededError } from '@/lib/billing/conversation-quota'

const SEND_ARGS = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'cv-1',
  contactId: 'ct-1',
  text: 'Hola',
}

beforeEach(() => {
  state.insertedMessage = null
  state.quotaAssert = null
  state.sendText = null
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('flows engineSendText — conversation over-limit gate', () => {
  it('checks the entitlement and sends when allowed', async () => {
    const seen: unknown[][] = []
    state.quotaAssert = async (...args) => {
      seen.push(args)
      return { allowed: true }
    }
    state.sendText = async () => ({ messageId: 'wamid.ok' })

    await expect(engineSendText(SEND_ARGS)).resolves.toEqual({
      whatsapp_message_id: 'wamid.ok',
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.[1]).toBe('acct-1')
    expect(seen[0]?.[2]).toBe('cv-1')
    expect(state.insertedMessage).toMatchObject({
      content_text: 'Hola',
      message_id: 'wamid.ok',
    })
  })

  it('blocks before Meta and the message insert when over limit', async () => {
    const sendSpy = vi.fn(async () => ({ messageId: 'wamid.nope' }))
    state.sendText = sendSpy
    state.quotaAssert = async () => {
      throw new ConversationQuotaExceededError()
    }

    await expect(engineSendText(SEND_ARGS)).rejects.toMatchObject({
      code: 'conversation_quota_exceeded',
      status: 403,
    })
    expect(sendSpy).not.toHaveBeenCalled()
    expect(state.insertedMessage).toBeNull()
  })
})
