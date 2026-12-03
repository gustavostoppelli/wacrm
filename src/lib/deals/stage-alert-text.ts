// Texto do aviso por WhatsApp quando um negócio entra numa etapa com
// `notify_phone`. Pra etapa de reunião agendada (stage_role = meeting_scheduled)
// o aviso traz o que o time comercial precisa pra agir sem abrir o CRM:
// quem é, telefone, quando é a reunião, link e as respostas de qualificação.

import { formatMeetingWhenLong } from '@/lib/ai/meeting-time'

export interface StageAlertInput {
  stageName: string
  stageRole: string | null
  contactName: string
  contactPhone: string | null
  dealTitle: string
  meetingAt: string | null
  meetingLink: string | null
  notes: string | null
  timeZone: string | null
}

/** Linhas da ficha que ajudam a preparar a conversa (ignora o resto e os campos vazios). */
const QUALIFICACAO = /faturamento|verba|gargalo|especialidade|segmento|desafio/i
const MAX_QUALIFICACAO = 4

export function qualificationLines(notes: string | null): string[] {
  if (!notes) return []
  return notes
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => {
      const i = l.indexOf(':')
      return i > 0 && l.slice(i + 1).trim() !== '' && QUALIFICACAO.test(l.slice(0, i))
    })
    .slice(0, MAX_QUALIFICACAO)
}

export function buildStageEntryAlert(i: StageAlertInput): string {
  if (i.stageRole === 'meeting_scheduled' && i.meetingAt) {
    const quando = formatMeetingWhenLong(i.meetingAt, i.timeZone)
    const linhas = [`📅 Reunião agendada!`, '']
    linhas.push(i.dealTitle && i.dealTitle !== i.contactName ? `${i.contactName} (${i.dealTitle})` : i.contactName)
    if (i.contactPhone) linhas.push(`WhatsApp: +${i.contactPhone.replace(/^\+/, '')}`)
    if (quando) linhas.push(`Quando: ${quando}`)
    const q = qualificationLines(i.notes)
    if (q.length) linhas.push('', ...q.map((l) => `• ${l}`))
    if (i.meetingLink) linhas.push('', `Link: ${i.meetingLink}`)
    return linhas.join('\n')
  }
  return `🔔 Novo lead: ${i.contactName} entrou em "${i.stageName}"`
}
