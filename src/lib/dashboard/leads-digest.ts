// Resumo diário "de leads" (em vez do ranking por vendedor), enviado às 18h
// para as contas que ativam `feature_flags.daily_digest_format = 'leads'`.
// Pensado para clínicas com uma secretária só: quantos leads chegaram, quantos
// já tiveram contato de uma pessoa, quem está esperando e quantas consultas
// foram agendadas.

import type { SupabaseClient } from '@supabase/supabase-js'

export const TRAFFIC_SOURCE = 'Tráfego Pago (Meta/Google Ads)'

export interface WaitingLead {
  name: string
  waitingMs: number
}

export interface LeadsDigestData {
  leadsToday: number
  contactedToday: number
  leadsMonth: number
  meetingsToday: number
  meetingsMonth: number
  waiting: WaitingLead[]
  /** Prazo (dias após a entrada do lead) para o 2º contato. */
  secondContactDays: number
  /** Em "Primeiro Contato", entraram há pelo menos `secondContactDays` dias e sem mensagem de uma pessoa hoje. */
  secondPending: WaitingLead[]
  /** Negócios que entraram em "Segundo Contato" hoje. */
  secondDoneToday: number
}

const DAY_MS = 24 * 3600 * 1000

/** Início do dia (America/Sao_Paulo, sem horário de verão desde 2019) em ISO UTC. */
export function startOfBrazilDay(ymd: string): string {
  return new Date(`${ymd}T00:00:00-03:00`).toISOString()
}

export function startOfBrazilMonth(ymd: string): string {
  return new Date(`${ymd.slice(0, 7)}-01T00:00:00-03:00`).toISOString()
}

export function formatWaiting(ms: number): string {
  const h = Math.floor(ms / 3600000)
  if (h < 1) return 'há menos de 1h'
  if (h < 24) return `há ${h}h`
  const d = Math.floor(h / 24)
  return d === 1 ? 'há 1 dia' : `há ${d} dias`
}

export function formatLeadsDigest(args: {
  title: string
  ymd: string
  data: LeadsDigestData
  maxListed?: number
}): string {
  const { title, ymd, data } = args
  const max = args.maxListed ?? 10
  const [yyyy, mm, dd] = ymd.split('-')
  const lines: string[] = [
    `📊 *${title}*`,
    `${dd}/${mm}/${yyyy} (dados até as 18h)`,
    '',
    '_Todos os números abaixo são apenas de leads de tráfego pago._',
    '',
    `*Leads novos hoje:* ${data.leadsToday}`,
    `*Já contatados por uma pessoa:* ${data.contactedToday} de ${data.leadsToday}`,
    `*Consultas agendadas hoje:* ${data.meetingsToday}`,
    '',
    `*Sem 1º contato (aguardando resposta):* ${data.waiting.length}`,
  ]
  if (data.waiting.length === 0) {
    lines.push('Todos os leads já foram contatados. 👏')
  } else {
    const sorted = [...data.waiting].sort((a, b) => b.waitingMs - a.waitingMs)
    for (const w of sorted.slice(0, max)) lines.push(`• ${w.name} (${formatWaiting(w.waitingMs)})`)
    if (sorted.length > max) lines.push(`… e mais ${sorted.length - max}`)
    lines.push('', '⚠️ Esses leads estão esperando. Vale falar com eles ainda hoje.')
  }
  lines.push('', `*2º contato vencido e ainda não feito (prazo: ${data.secondContactDays} dias após a entrada):* ${data.secondPending.length}`)
  if (data.secondPending.length === 0) {
    lines.push('Nenhum lead com o 2º contato atrasado. 👏')
  } else {
    const sortedSecond = [...data.secondPending].sort((a, b) => b.waitingMs - a.waitingMs)
    for (const w of sortedSecond.slice(0, max)) lines.push(`• ${w.name} (entrou ${formatWaiting(w.waitingMs)})`)
    if (sortedSecond.length > max) lines.push(`… e mais ${sortedSecond.length - max}`)
  }
  lines.push(`2º contato feito hoje: ${data.secondDoneToday}`)
  lines.push(
    '',
    '📅 *Acumulado no mês*',
    `Leads de tráfego pago: ${data.leadsMonth}`,
    `Consultas agendadas: ${data.meetingsMonth}`,
  )
  return lines.join('\n')
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
  return out
}

interface DealRow {
  id: string
  title: string | null
  source: string | null
  status: string
  created_at: string
  contact_id: string | null
  contact: { name: string | null } | { name: string | null }[] | null
}

export async function loadLeadsDigest(
  db: SupabaseClient,
  accountId: string,
  ymd: string,
  now: Date = new Date(),
  stageNames: { first: RegExp; second: RegExp } = { first: /^primeiro contato/i, second: /^segundo contato/i },
  secondContactDays = 3,
): Promise<LeadsDigestData> {
  const dayStart = startOfBrazilDay(ymd)
  const monthStart = startOfBrazilMonth(ymd)
  const lookback = new Date(now.getTime() - 14 * DAY_MS).toISOString()
  const fetchFrom = monthStart < lookback ? monthStart : lookback

  const { data: dealsData, error } = await db
    .from('deals')
    .select('id, title, source, status, created_at, contact_id, contact:contacts(name)')
    .eq('account_id', accountId)
    .eq('source', TRAFFIC_SOURCE) // o resumo é só de tráfego pago
    .gte('created_at', fetchFrom)
    .order('created_at', { ascending: false })
    .limit(1000)
  if (error) throw error
  const deals = (dealsData ?? []) as unknown as DealRow[]

  // Quem já teve ao menos uma mensagem escrita por uma pessoa da clínica
  // (a resposta automática da IA não conta).
  const contactIds = [...new Set(deals.map((d) => d.contact_id).filter((x): x is string => !!x))]
  const convByContact = new Map<string, string[]>()
  for (const part of chunk(contactIds, 100)) {
    const { data } = await db.from('conversations').select('id, contact_id').eq('account_id', accountId).in('contact_id', part)
    for (const c of (data ?? []) as { id: string; contact_id: string }[]) {
      const list = convByContact.get(c.contact_id) ?? []
      list.push(c.id)
      convByContact.set(c.contact_id, list)
    }
  }
  const humanConvs = new Set<string>()
  const allConvIds = [...convByContact.values()].flat()
  for (const part of chunk(allConvIds, 100)) {
    const { data } = await db
      .from('messages')
      .select('conversation_id')
      .eq('sender_type', 'agent')
      .eq('ai_generated', false)
      .in('conversation_id', part)
      .limit(1000)
    for (const m of (data ?? []) as { conversation_id: string }[]) humanConvs.add(m.conversation_id)
  }
  const contacted = (d: DealRow): boolean =>
    !!d.contact_id && (convByContact.get(d.contact_id) ?? []).some((id) => humanConvs.has(id))

  const today = deals.filter((d) => d.created_at >= dayStart)
  const month = deals.filter((d) => d.created_at >= monthStart)

  const waiting: WaitingLead[] = deals
    .filter((d) => d.status === 'open' && d.created_at >= lookback && !contacted(d))
    .map((d) => {
      const contact = Array.isArray(d.contact) ? d.contact[0] : d.contact
      return {
        name: contact?.name?.trim() || d.title?.trim() || 'Lead sem nome',
        waitingMs: now.getTime() - new Date(d.created_at).getTime(),
      }
    })

  // Consultas agendadas: negócios que entraram na etapa com função
  // "meeting_scheduled" no dia / no mês.
  const { data: pipelines } = await db.from('pipelines').select('id').eq('account_id', accountId)
  const pipelineIds = ((pipelines ?? []) as { id: string }[]).map((p) => p.id)
  let meetingsToday = 0
  let meetingsMonth = 0
  let secondPending: WaitingLead[] = []
  let secondDoneToday = 0
  if (pipelineIds.length > 0) {
    // 2º contato: quem está em "Primeiro Contato" desde antes de hoje e não
    // recebeu mensagem de uma pessoa hoje ainda; e quem entrou em "Segundo
    // Contato" hoje. Casa pelo nome da etapa (configurável na chamada).
    const { data: allStages } = await db.from('pipeline_stages').select('id, name').in('pipeline_id', pipelineIds)
    const stageList = (allStages ?? []) as { id: string; name: string }[]
    const firstIds = stageList.filter((st) => stageNames.first.test(st.name.trim())).map((st) => st.id)
    const secondIds = stageList.filter((st) => stageNames.second.test(st.name.trim())).map((st) => st.id)
    if (firstIds.length > 0) {
      const { data: inFirst } = await db
        .from('deals')
        .select('id, title, contact_id, created_at, contact:contacts(name)')
        .eq('account_id', accountId)
        .eq('source', TRAFFIC_SOURCE)
        .eq('status', 'open')
        .in('stage_id', firstIds)
        .lte('created_at', new Date(now.getTime() - secondContactDays * DAY_MS).toISOString())
      const firstDeals = (inFirst ?? []) as unknown as DealRow[]
      // Quem já recebeu mensagem de uma pessoa HOJE (consulta própria, porque
      // esses negócios podem ser mais antigos que a janela acima).
      const firstContactIds = [...new Set(firstDeals.map((d) => d.contact_id).filter((x): x is string => !!x))]
      const convToContact = new Map<string, string>()
      for (const part of chunk(firstContactIds, 100)) {
        const { data } = await db.from('conversations').select('id, contact_id').eq('account_id', accountId).in('contact_id', part)
        for (const c of (data ?? []) as { id: string; contact_id: string }[]) convToContact.set(c.id, c.contact_id)
      }
      const contactedToday = new Set<string>()
      for (const part of chunk([...convToContact.keys()], 100)) {
        const { data } = await db
          .from('messages')
          .select('conversation_id')
          .eq('sender_type', 'agent')
          .eq('ai_generated', false)
          .gte('created_at', dayStart)
          .in('conversation_id', part)
          .limit(1000)
        for (const m of (data ?? []) as { conversation_id: string }[]) {
          const cid = convToContact.get(m.conversation_id)
          if (cid) contactedToday.add(cid)
        }
      }
      secondPending = firstDeals
        .filter((d) => !d.contact_id || !contactedToday.has(d.contact_id))
        .map((d) => {
          const contact = Array.isArray(d.contact) ? d.contact[0] : d.contact
          return {
            name: contact?.name?.trim() || d.title?.trim() || 'Lead sem nome',
            waitingMs: now.getTime() - new Date(d.created_at).getTime(),
          }
        })
    }
    if (secondIds.length > 0) {
      const { count } = await db
        .from('deals')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('source', TRAFFIC_SOURCE)
        .in('stage_id', secondIds)
        .gte('stage_entered_at', dayStart)
      secondDoneToday = count ?? 0
    }

    const { data: stages } = await db
      .from('pipeline_stages')
      .select('id')
      .in('pipeline_id', pipelineIds)
      .eq('stage_role', 'meeting_scheduled')
    const stageIds = ((stages ?? []) as { id: string }[]).map((s) => s.id)
    if (stageIds.length > 0) {
      const { data: meet } = await db
        .from('deals')
        .select('stage_entered_at')
        .eq('account_id', accountId)
        .eq('source', TRAFFIC_SOURCE)
        .in('stage_id', stageIds)
        .gte('stage_entered_at', monthStart)
      const rows = (meet ?? []) as { stage_entered_at: string }[]
      meetingsMonth = rows.length
      meetingsToday = rows.filter((r) => r.stage_entered_at >= dayStart).length
    }
  }

  return {
    leadsToday: today.length,
    contactedToday: today.filter(contacted).length,
    leadsMonth: month.length,
    meetingsToday,
    meetingsMonth,
    waiting,
    secondContactDays,
    secondPending,
    secondDoneToday,
  }
}

/**
 * Leads de tráfego pago que estão em "Primeiro Contato" e já completaram o
 * prazo do 2º contato (`days` dias desde a entrada) sem mensagem de uma pessoa
 * hoje. Usado pelo aviso da manhã.
 */
export async function loadSecondContactDue(
  db: SupabaseClient,
  accountId: string,
  ymd: string,
  now: Date = new Date(),
  days = 3,
  firstStage: RegExp = /^primeiro contato/i,
): Promise<WaitingLead[]> {
  const dayStart = startOfBrazilDay(ymd)
  const { data: pipelines } = await db.from('pipelines').select('id').eq('account_id', accountId)
  const pipelineIds = ((pipelines ?? []) as { id: string }[]).map((p) => p.id)
  if (pipelineIds.length === 0) return []
  const { data: stages } = await db.from('pipeline_stages').select('id, name').in('pipeline_id', pipelineIds)
  const firstIds = ((stages ?? []) as { id: string; name: string }[])
    .filter((st) => firstStage.test(st.name.trim()))
    .map((st) => st.id)
  if (firstIds.length === 0) return []

  const { data } = await db
    .from('deals')
    .select('id, title, contact_id, created_at, contact:contacts(name)')
    .eq('account_id', accountId)
    .eq('source', TRAFFIC_SOURCE)
    .eq('status', 'open')
    .in('stage_id', firstIds)
    .lte('created_at', new Date(now.getTime() - days * DAY_MS).toISOString())
  const deals = (data ?? []) as unknown as DealRow[]

  const contactIds = [...new Set(deals.map((d) => d.contact_id).filter((x): x is string => !!x))]
  const convToContact = new Map<string, string>()
  for (const part of chunk(contactIds, 100)) {
    const { data: cv } = await db.from('conversations').select('id, contact_id').eq('account_id', accountId).in('contact_id', part)
    for (const c of (cv ?? []) as { id: string; contact_id: string }[]) convToContact.set(c.id, c.contact_id)
  }
  const contactedToday = new Set<string>()
  for (const part of chunk([...convToContact.keys()], 100)) {
    const { data: ms } = await db
      .from('messages')
      .select('conversation_id')
      .eq('sender_type', 'agent')
      .eq('ai_generated', false)
      .gte('created_at', dayStart)
      .in('conversation_id', part)
      .limit(1000)
    for (const m of (ms ?? []) as { conversation_id: string }[]) {
      const cid = convToContact.get(m.conversation_id)
      if (cid) contactedToday.add(cid)
    }
  }
  return deals
    .filter((d) => !d.contact_id || !contactedToday.has(d.contact_id))
    .map((d) => {
      const contact = Array.isArray(d.contact) ? d.contact[0] : d.contact
      return {
        name: contact?.name?.trim() || d.title?.trim() || 'Lead sem nome',
        waitingMs: now.getTime() - new Date(d.created_at).getTime(),
      }
    })
}

export function formatSecondContactAlert(args: {
  title: string
  ymd: string
  days: number
  leads: WaitingLead[]
  maxListed?: number
}): string {
  const max = args.maxListed ?? 15
  const [yyyy, mm, dd] = args.ymd.split('-')
  const sorted = [...args.leads].sort((a, b) => b.waitingMs - a.waitingMs)
  const lines = [
    `🔔 *2º contato de hoje — ${args.title}*`,
    `${dd}/${mm}/${yyyy}`,
    '',
    `Leads de tráfego pago que completaram o prazo de ${args.days} ${args.days === 1 ? 'dia' : 'dias'} desde a entrada e estão no 1º contato (${sorted.length}):`,
  ]
  for (const w of sorted.slice(0, max)) lines.push(`• ${w.name} (entrou ${formatWaiting(w.waitingMs)})`)
  if (sorted.length > max) lines.push(`… e mais ${sorted.length - max}`)
  lines.push('', 'Vale fazer o 2º contato com eles hoje.')
  return lines.join('\n')
}
