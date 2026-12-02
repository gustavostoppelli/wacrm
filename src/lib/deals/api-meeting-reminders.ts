// ============================================================
// Lembretes de reunião para negócios criados pela API pública.
//
// Até aqui, só reuniões marcadas pela IA numa conversa de WhatsApp
// (auto-reply.ts / meeting-reconciliation.ts) agendavam os lembretes
// de véspera e de 1h antes (tabela deal_meeting_reminders). Um negócio
// criado por `POST /api/v1/deals` com `meeting_scheduled_at` (ex.: o
// formulário de diagnóstico do site, que agenda direto na Google
// Agenda) gravava a data mas nunca recebia lembrete, e o lead faltava
// sem aviso.
//
// Os lembretes são enviados DENTRO de uma conversa, então este helper
// acha ou cria a conversa do contato (mesma lógica de
// POST /api/v1/messages) e reaproveita scheduleMeetingReminders, o
// mesmo caminho da IA. Respeita a chave `meeting_reminders_enabled`
// da conta. Nunca lança: o chamador trata como best-effort.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { loadAiConfig } from '@/lib/ai/config'
import { scheduleMeetingReminders } from '@/lib/ai/auto-reply'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import { resolveAuditUserId } from '@/lib/api/v1/contacts'

export type ApiDealReminderOutcome =
  | 'scheduled'
  | 'no_meeting'
  | 'meeting_in_past'
  | 'reminders_disabled'

export async function scheduleRemindersForApiDeal(
  db: SupabaseClient,
  args: {
    accountId: string
    dealId: string
    meetingScheduledAt: string | null
    phone: string
    contactName?: string | null
  },
): Promise<ApiDealReminderOutcome> {
  const { accountId, dealId, meetingScheduledAt, phone, contactName } = args

  if (!meetingScheduledAt) return 'no_meeting'
  const meetingAt = new Date(meetingScheduledAt)
  if (Number.isNaN(meetingAt.getTime()) || meetingAt.getTime() <= Date.now()) {
    return 'meeting_in_past'
  }

  // Sem config ativa ou com lembretes desligados, a conta não quer isso.
  const config = await loadAiConfig(db, accountId)
  if (!config || !config.meetingRemindersEnabled) return 'reminders_disabled'

  const resolved = await resolveConversationByPhone(db, accountId, phone, contactName ?? null)
  const configOwnerUserId = await resolveAuditUserId(db, accountId)

  await scheduleMeetingReminders(db, {
    accountId,
    dealId,
    conversationId: resolved.conversationId,
    contactId: resolved.contactId,
    configOwnerUserId,
    meetingAt,
    config,
  })
  return 'scheduled'
}
