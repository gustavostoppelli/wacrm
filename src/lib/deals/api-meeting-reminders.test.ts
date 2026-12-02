import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: vi.fn() }))
vi.mock('@/lib/ai/auto-reply', () => ({ scheduleMeetingReminders: vi.fn() }))
vi.mock('@/lib/whatsapp/resolve-conversation', () => ({ resolveConversationByPhone: vi.fn() }))
vi.mock('@/lib/api/v1/contacts', () => ({ resolveAuditUserId: vi.fn() }))

import { loadAiConfig } from '@/lib/ai/config'
import { scheduleMeetingReminders } from '@/lib/ai/auto-reply'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import { resolveAuditUserId } from '@/lib/api/v1/contacts'
import { scheduleRemindersForApiDeal } from './api-meeting-reminders'

const db = {} as never
const future = () => new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString()
const base = { accountId: 'acct-1', dealId: 'deal-1', phone: '5521999990000', contactName: 'Ana' }

beforeEach(() => {
  vi.resetAllMocks()
  ;(loadAiConfig as ReturnType<typeof vi.fn>).mockResolvedValue({ meetingRemindersEnabled: true })
  ;(resolveConversationByPhone as ReturnType<typeof vi.fn>).mockResolvedValue({
    conversationId: 'conv-1',
    contactId: 'contact-1',
    contactCreated: false,
  })
  ;(resolveAuditUserId as ReturnType<typeof vi.fn>).mockResolvedValue('owner-1')
})

describe('scheduleRemindersForApiDeal', () => {
  it('agenda os lembretes na conversa do contato quando há reunião futura', async () => {
    const meeting = future()
    const out = await scheduleRemindersForApiDeal(db, { ...base, meetingScheduledAt: meeting })
    expect(out).toBe('scheduled')
    expect(resolveConversationByPhone).toHaveBeenCalledWith(db, 'acct-1', '5521999990000', 'Ana')
    expect(scheduleMeetingReminders).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        accountId: 'acct-1',
        dealId: 'deal-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        configOwnerUserId: 'owner-1',
        meetingAt: new Date(meeting),
      }),
    )
  })

  it('não faz nada quando o negócio não tem reunião', async () => {
    const out = await scheduleRemindersForApiDeal(db, { ...base, meetingScheduledAt: null })
    expect(out).toBe('no_meeting')
    expect(loadAiConfig).not.toHaveBeenCalled()
    expect(scheduleMeetingReminders).not.toHaveBeenCalled()
  })

  it('ignora reunião que já passou', async () => {
    const out = await scheduleRemindersForApiDeal(db, {
      ...base,
      meetingScheduledAt: new Date(Date.now() - 60_000).toISOString(),
    })
    expect(out).toBe('meeting_in_past')
    expect(scheduleMeetingReminders).not.toHaveBeenCalled()
  })

  it('respeita lembretes desligados na conta', async () => {
    ;(loadAiConfig as ReturnType<typeof vi.fn>).mockResolvedValue({ meetingRemindersEnabled: false })
    const out = await scheduleRemindersForApiDeal(db, { ...base, meetingScheduledAt: future() })
    expect(out).toBe('reminders_disabled')
    expect(resolveConversationByPhone).not.toHaveBeenCalled()
    expect(scheduleMeetingReminders).not.toHaveBeenCalled()
  })

  it('trata conta sem config de IA como lembretes desligados', async () => {
    ;(loadAiConfig as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    const out = await scheduleRemindersForApiDeal(db, { ...base, meetingScheduledAt: future() })
    expect(out).toBe('reminders_disabled')
  })
})
