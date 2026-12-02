// ============================================================
// Contexto do lead pro agente de IA (leads que NÃO são da prospecção fria).
//
// O agente só enxerga as mensagens do chat. Sem isso ele não sabia o
// segmento, o faturamento, a verba, o e-mail nem a reunião marcada de um
// lead que veio do formulário do site, e então: repetia perguntas já
// respondidas, falava "paciente" com quem não é de saúde, confirmava
// remarcação sem ter o e-mail ("vou mandar o link" e o link nunca saía).
//
// Mesmo padrão do bloco da prospecção fria (sdr-ia/cadence.ts), agora
// alimentado pelo negócio aberto do contato.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import { formatMeetingWhen } from './meeting-time'

const MAX_NOTES_CHARS = 1800

export interface LeadContextInput {
  contactName: string | null
  contactEmail: string | null
  deal: {
    title: string | null
    source: string | null
    notes: string | null
    meeting_scheduled_at: string | null
    meeting_link: string | null
  } | null
  timezone: string | null
}

/** Mantém só as linhas "Campo: valor" que têm valor (a ficha do CRM traz muitos "Campo: " vazios). */
function usefulNotes(notes: string | null): string {
  if (!notes) return ''
  return notes
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/:\s*$/.test(l))
    .join('\n')
    .slice(0, MAX_NOTES_CHARS)
}

export function formatLeadContextBlock(input: LeadContextInput): string | null {
  const { contactName, contactEmail, deal, timezone } = input
  const notes = usefulNotes(deal?.notes ?? null)
  const when = formatMeetingWhen(deal?.meeting_scheduled_at ?? null, timezone)
  if (!notes && !contactEmail && !when) return null

  const lines = [
    '# CONTEXTO DESTE LEAD (do CRM, fonte oficial)',
    'Estas informações vêm do CRM (formulário do site ou outra origem). Use como verdade: não pergunte de novo o que já está aqui, adapte o vocabulário ao Segmento/Especialidade informado, e use o e-mail abaixo no convite.',
    `Nome do contato: ${contactName || '(desconhecido)'}`,
    `E-mail: ${contactEmail || '(não informado, peça antes de confirmar qualquer horário)'}`,
  ]
  if (deal?.source) lines.push(`Origem: ${deal.source}`)
  if (when) {
    lines.push(
      `Reunião já marcada: ${when}${deal?.meeting_link ? ' (o link do Meet já foi enviado no convite)' : ''}`,
    )
  }
  if (notes) lines.push('Anotações do negócio:', notes)
  return lines.join('\n')
}

/** Busca contato + negócio aberto mais recente e monta o bloco. Nunca lança. */
export async function buildLeadContextBlock(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  timezone: string | null,
): Promise<string | null> {
  try {
    const [contactRes, dealRes] = await Promise.all([
      db.from('contacts').select('name, email').eq('id', contactId).eq('account_id', accountId).maybeSingle(),
      db
        .from('deals')
        .select('title, source, notes, meeting_scheduled_at, meeting_link')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ])
    return formatLeadContextBlock({
      contactName: (contactRes.data?.name as string | null) ?? null,
      contactEmail: (contactRes.data?.email as string | null) ?? null,
      deal: (dealRes.data as LeadContextInput['deal']) ?? null,
      timezone,
    })
  } catch (err) {
    console.error('[ai lead-context] failed, continuing without it:', err)
    return null
  }
}
