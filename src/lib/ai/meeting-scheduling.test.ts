import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  findOpenDealForContact: vi.fn(),
  createEventForAccount: vi.fn(),
  deleteEventForAccount: vi.fn(),
  engineSendText: vi.fn(),
}))
vi.mock('@/lib/deals/find-or-create-open-deal', () => ({ findOpenDealForContact: h.findOpenDealForContact }))
vi.mock('@/lib/calendar/google', () => ({
  createEventForAccount: h.createEventForAccount,
  deleteEventForAccount: h.deleteEventForAccount,
}))
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }))

import { ensureMeetingScheduled, CLOSING_QUESTION, hasSiteOrInstagram } from './meeting-scheduling'

function makeDb(opts: {
  stageRow?: Record<string, unknown> | null
  contactRow?: Record<string, unknown> | null
  dealRow?: Record<string, unknown> | null
}) {
  const state = {
    dealUpdates: [] as Record<string, unknown>[],
    contactUpdates: [] as Record<string, unknown>[],
    intentUpdates: [] as Record<string, unknown>[],
  }
  const db = {
    from: (table: string) => {
      if (table === 'ai_meeting_intents') {
        const chain = {
          update: (p: Record<string, unknown>) => {
            state.intentUpdates.push({ ...p })
            return {
              eq: (_col: string, id: string) => {
                state.intentUpdates[state.intentUpdates.length - 1].id = id
                return Promise.resolve({ error: null })
              },
            }
          },
        }
        return chain
      }
      if (table === 'pipeline_stages') {
        const chain = { select: () => chain, eq: () => chain, maybeSingle: () => Promise.resolve({ data: opts.stageRow ?? null, error: null }) }
        return chain
      }
      if (table === 'contacts') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: opts.contactRow ?? null, error: null }) }) }),
          update: (p: Record<string, unknown>) => {
            state.contactUpdates.push(p)
            return { eq: () => Promise.resolve({ error: null }) }
          },
        }
      }
      if (table === 'deals') {
        return {
          // ensureMeetingScheduled's own idempotency check
          // (meeting_link + meeting_scheduled_at already set) --
          // independent of the contacts/pipeline_stages lookups above.
          select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: opts.dealRow ?? null, error: null }) }) }),
          update: (p: Record<string, unknown>) => {
            state.dealUpdates.push(p)
            return { eq: () => Promise.resolve({ error: null }) }
          },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }
  return { db, state }
}

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  meetingNote: 'Amanhã às 10h',
  meetingAt: '2026-10-12T13:00:00.000Z',
  meetingEmail: 'lead@example.com',
  meetingEventLabel: null,
  businessHoursTimezone: 'America/Sao_Paulo',
  intentId: null,
}

beforeEach(() => {
  h.findOpenDealForContact.mockReset()
  h.createEventForAccount.mockReset()
  h.deleteEventForAccount.mockReset()
  h.deleteEventForAccount.mockResolvedValue(true)
  h.engineSendText.mockReset()
  h.createEventForAccount.mockResolvedValue({ id: 'evt-1', meetLink: 'https://meet.google.com/x' })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
})

describe('ensureMeetingScheduled', () => {
  it('returns completed:false, dealId:null without side effects when there is no deal (and none could be created)', async () => {
    h.findOpenDealForContact.mockResolvedValue(null)
    const { db } = makeDb({})
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: false, dealId: null, reason: 'no_deal' })
    expect(h.createEventForAccount).not.toHaveBeenCalled()
  })

  it('returns completed:false, dealId:null without side effects when the pipeline has no meeting_scheduled stage', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db } = makeDb({ stageRow: null })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: false, dealId: null, reason: 'no_stage' })
    expect(h.createEventForAccount).not.toHaveBeenCalled()
  })

  it('creates the Calendar event, moves the stage, and sends the link when nothing existed yet', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({ stageRow: { id: 'stage-meeting' }, contactRow: { email: null } })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: true, dealId: 'deal-1', reason: 'completed' })
    expect(state.dealUpdates[0]).toMatchObject({
      stage_id: 'stage-meeting',
      meeting_note: 'Amanhã às 10h',
      meeting_scheduled_at: ARGS.meetingAt,
      meeting_link: 'https://meet.google.com/x',
      calendar_event_id: 'evt-1',
    })
    expect(state.contactUpdates).toContainEqual({ email: 'lead@example.com' })
    const texts = h.engineSendText.mock.calls.map((c) => c[0].text)
    expect(texts.some((t) => t.includes('https://meet.google.com/x'))).toBe(true)
    // Primeira marcação e ficha sem site/Instagram: manda a pergunta de fechamento.
    expect(texts).toContain(CLOSING_QUESTION)
    // Primeira marcação não cancela nada.
    expect(h.deleteEventForAccount).not.toHaveBeenCalled()
  })

  it('pula a pergunta de fechamento quando a ficha já tem Instagram ou site', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: null },
      dealRow: { meeting_link: null, meeting_scheduled_at: null, notes: 'Cargo: \nInstagram: @minhaempresa\nFaturamento: R$100 mil' },
    })
    await ensureMeetingScheduled(db as never, ARGS)
    const texts = h.engineSendText.mock.calls.map((c) => c[0].text)
    expect(texts.some((t) => t.includes('meet.google.com'))).toBe(true)
    expect(texts).not.toContain(CLOSING_QUESTION)
  })

  it('does not overwrite an existing contact e-mail', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({ stageRow: { id: 'stage-meeting' }, contactRow: { email: 'already@example.com' } })
    await ensureMeetingScheduled(db as never, ARGS)
    expect(state.contactUpdates).toHaveLength(0)
  })

  it('returns completed:false, dealId set and never resends when the Calendar event creation fails', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    h.createEventForAccount.mockRejectedValue(new Error('calendar down'))
    const { db } = makeDb({ stageRow: { id: 'stage-meeting' }, contactRow: { email: 'x@example.com' } })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    // dealId is still set here: the stage WAS resolved and the deal's
    // stage/note fields WERE written, even though the Calendar event
    // itself failed -- callers that gate on dealId (e.g. reminder
    // scheduling) should still proceed, matching the pre-extraction
    // behavior where reminders didn't depend on event creation
    // succeeding.
    expect(result).toEqual({ completed: false, dealId: 'deal-1', reason: 'event_creation_failed' })
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('returns reason:no_calendar (not event_creation_failed) when the account simply has no Calendar connected', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    // createEventForAccount resolves to null (no calendar_configs row)
    // rather than throwing -- see src/lib/calendar/google.ts's
    // createEventForAccount doc comment: "Never throws for 'not
    // connected'; does throw ... for a real API failure with a
    // connection that exists." This must NOT be confused with
    // event_creation_failed: no_calendar is permanent (nobody connected
    // Calendar), event_creation_failed is plausibly transient.
    h.createEventForAccount.mockResolvedValue(null)
    const { db, state } = makeDb({ stageRow: { id: 'stage-meeting' }, contactRow: { email: 'x@example.com' } })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: false, dealId: 'deal-1', reason: 'no_calendar' })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(state.dealUpdates[0]).not.toHaveProperty('meeting_link')
  })

  it('returns completed:true immediately, without recreating the Calendar event or resending any message, when the deal already has a meeting_link for this exact meetingAt', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: 'already@example.com' },
      dealRow: { meeting_link: 'https://meet.google.com/already-exists', meeting_scheduled_at: ARGS.meetingAt },
    })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: true, dealId: 'deal-1', reason: 'completed' })
    expect(h.createEventForAccount).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(state.dealUpdates).toHaveLength(0)
    expect(state.contactUpdates).toHaveLength(0)
  })

  it('does NOT short-circuit -- creates a new event, updates the deal, and resends the link -- when the deal has a meeting_link but for a DIFFERENT meetingAt (a real reschedule)', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: 'already@example.com' },
      // Previously scheduled for a different time than ARGS.meetingAt.
      dealRow: { meeting_link: 'https://meet.google.com/old-time', meeting_scheduled_at: '2026-10-13T10:00:00.000Z' },
    })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: true, dealId: 'deal-1', reason: 'completed' })
    expect(h.createEventForAccount).toHaveBeenCalledTimes(1)
    expect(state.dealUpdates[0]).toMatchObject({
      stage_id: 'stage-meeting',
      meeting_scheduled_at: ARGS.meetingAt,
      meeting_link: 'https://meet.google.com/x',
      calendar_event_id: 'evt-1',
    })
    const texts = h.engineSendText.mock.calls.map((c) => c[0].text)
    expect(texts.some((t) => t.includes('https://meet.google.com/x'))).toBe(true)
    // Remarcação: cancela o evento antigo (achado pelo link do Meet) e NÃO repete a pergunta de fechamento.
    expect(h.deleteEventForAccount).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      expect.objectContaining({ meetLink: 'https://meet.google.com/old-time' }),
    )
    expect(texts).not.toContain(CLOSING_QUESTION)
  })

  it('remarcação: usa o id do evento quando o FuseHub o criou, e uma falha ao cancelar não derruba a remarcação', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    h.deleteEventForAccount.mockRejectedValue(new Error('google down'))
    const { db } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: 'already@example.com' },
      dealRow: { meeting_link: 'https://meet.google.com/old', meeting_scheduled_at: '2026-10-13T10:00:00.000Z', calendar_event_id: 'evt-old' },
    })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: true, dealId: 'deal-1', reason: 'completed' })
    expect(h.deleteEventForAccount).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      expect.objectContaining({ eventId: 'evt-old' }),
    )
  })

  it('remarcação: se o evento novo falhar, o antigo NÃO é cancelado', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    h.createEventForAccount.mockRejectedValue(new Error('calendar down'))
    const { db } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: 'already@example.com' },
      dealRow: { meeting_link: 'https://meet.google.com/old', meeting_scheduled_at: '2026-10-13T10:00:00.000Z' },
    })
    await ensureMeetingScheduled(db as never, ARGS)
    expect(h.deleteEventForAccount).not.toHaveBeenCalled()
  })

  it('short-circuits on the same instant even when the stored meeting_scheduled_at is a Postgres-style offset string and meetingAt is a toISOString()-style one', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: 'already@example.com' },
      // Same instant as ARGS.meetingAt ('2026-10-12T13:00:00.000Z'),
      // but shaped the way PostgREST actually returns a timestamptz --
      // a raw "===" string comparison would wrongly treat these as
      // different and recreate the event / resend the link.
      dealRow: { meeting_link: 'https://meet.google.com/already-exists', meeting_scheduled_at: '2026-10-12T13:00:00+00:00' },
    })
    const result = await ensureMeetingScheduled(db as never, ARGS)
    expect(result).toEqual({ completed: true, dealId: 'deal-1', reason: 'completed' })
    expect(h.createEventForAccount).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(state.dealUpdates).toHaveLength(0)
    expect(state.contactUpdates).toHaveLength(0)
  })

  it('marks the intent resolved via the idempotency short-circuit when a non-null intentId is passed', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({
      stageRow: { id: 'stage-meeting' },
      contactRow: { email: 'already@example.com' },
      // Same instant as ARGS.meetingAt ('2026-10-12T13:00:00.000Z'),
      // shaped the way PostgREST actually returns a timestamptz, while
      // the requested meetingAt below is toISOString()-style -- same
      // "same instant, different string" scenario as the short-circuit
      // test above, but this time with intentId set, since this is
      // exactly the path the daily reconciliation job will hit most
      // often (revisiting an intent whose meeting already succeeded).
      dealRow: { meeting_link: 'https://meet.google.com/already-exists', meeting_scheduled_at: '2026-10-12T13:00:00+00:00' },
    })
    const result = await ensureMeetingScheduled(db as never, { ...ARGS, intentId: 'intent-x' })
    expect(result).toEqual({ completed: true, dealId: 'deal-1', reason: 'completed' })
    expect(state.intentUpdates).toHaveLength(1)
    expect(state.intentUpdates[0]).toMatchObject({ id: 'intent-x', resolution: 'completed' })
  })

  it('does not touch ai_meeting_intents when a non-null intentId is passed but the outcome is completed:false (no deal)', async () => {
    h.findOpenDealForContact.mockResolvedValue(null)
    const { db, state } = makeDb({})
    const result = await ensureMeetingScheduled(db as never, { ...ARGS, intentId: 'intent-x' })
    expect(result).toEqual({ completed: false, dealId: null, reason: 'no_deal' })
    expect(state.intentUpdates).toHaveLength(0)
  })

  it('does not touch ai_meeting_intents when a non-null intentId is passed but the outcome is completed:false (no stage)', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    const { db, state } = makeDb({ stageRow: null })
    const result = await ensureMeetingScheduled(db as never, { ...ARGS, intentId: 'intent-x' })
    expect(result).toEqual({ completed: false, dealId: null, reason: 'no_stage' })
    expect(state.intentUpdates).toHaveLength(0)
  })

  it('does not touch ai_meeting_intents when a non-null intentId is passed but Calendar event creation fails', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    h.createEventForAccount.mockRejectedValue(new Error('calendar down'))
    const { db, state } = makeDb({ stageRow: { id: 'stage-meeting' }, contactRow: { email: 'x@example.com' } })
    const result = await ensureMeetingScheduled(db as never, { ...ARGS, intentId: 'intent-x' })
    expect(result).toEqual({ completed: false, dealId: 'deal-1', reason: 'event_creation_failed' })
    expect(state.intentUpdates).toHaveLength(0)
  })

  it('does not touch ai_meeting_intents when a non-null intentId is passed but there is no Calendar connected', async () => {
    h.findOpenDealForContact.mockResolvedValue({ id: 'deal-1', pipeline_id: 'pipe-1', title: 'X' })
    h.createEventForAccount.mockResolvedValue(null)
    const { db, state } = makeDb({ stageRow: { id: 'stage-meeting' }, contactRow: { email: 'x@example.com' } })
    const result = await ensureMeetingScheduled(db as never, { ...ARGS, intentId: 'intent-x' })
    expect(result).toEqual({ completed: false, dealId: 'deal-1', reason: 'no_calendar' })
    expect(state.intentUpdates).toHaveLength(0)
  })
})

describe('hasSiteOrInstagram', () => {
  it('detecta Instagram, Link do perfil ou Site preenchidos e ignora campos vazios', () => {
    expect(hasSiteOrInstagram('Cargo: \nInstagram: @x')).toBe(true)
    expect(hasSiteOrInstagram('Link do perfil: https://x.com')).toBe(true)
    expect(hasSiteOrInstagram('Site: exemplo.com.br')).toBe(true)
    expect(hasSiteOrInstagram('Instagram: \nLink do perfil:\nCargo: dono')).toBe(false)
    expect(hasSiteOrInstagram(null)).toBe(false)
  })
})
