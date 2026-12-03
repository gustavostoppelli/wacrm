// Reaproveitar o negócio aberto de um lead que volta a ser enviado.
//
// O formulário do site agora envia o lead assim que a pessoa informa o contato
// (antes de escolher o horário), pra ninguém que desistiu na agenda se perder.
// Se depois ela confirmar o horário, o segundo envio deve ATUALIZAR esse mesmo
// negócio (etapa, reunião, anotações), não criar um segundo.
//
// Só acontece quando quem chama pede (`reuse_open_deal: true` em
// POST /api/v1/deals): o comportamento padrão da API continua sendo criar.

import type { SupabaseClient } from '@supabase/supabase-js'

/** Janela em que um negócio aberto ainda conta como "o mesmo lead". */
export const REUSE_WINDOW_HOURS = 12

export interface ReusableDeal {
  id: string
  title: string | null
  notes: string | null
  campaign: string | null
  stage_id: string
}

export async function findReusableOpenDeal(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  source: string | null,
  now: Date = new Date(),
): Promise<ReusableDeal | null> {
  const since = new Date(now.getTime() - REUSE_WINDOW_HOURS * 60 * 60_000).toISOString()
  let query = db
    .from('deals')
    .select('id, title, notes, campaign, stage_id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('status', 'open')
    .gte('created_at', since)
  query = source ? query.eq('source', source) : query.is('source', null)
  const { data, error } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (error || !data) return null
  return data as ReusableDeal
}
