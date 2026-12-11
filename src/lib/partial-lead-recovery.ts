// ============================================================
// Recuperação de lead parcial — quem preencheu o contato no formulário
// do site e NÃO escolheu horário. Diferente do SDR frio (contato que
// nunca nos procurou): este lead pediu o diagnóstico, então o tom é
// "vi que você começou e não terminou".
//
//   msg1  ≥ 10 min parado        → Primeiro Contato
//   msg2  1 dia depois da msg1   → Segundo Contato
//   msg3  3 dias depois da msg1  → Terceiro Contato
//   esgota 2 dias depois da msg3 → Lead Frio Esgotado (nada é enviado)
//
// Se o lead responde, a cadência sai de cena e a IA assume (ela já tem
// o contexto pelas Notes do negócio). Se agenda (mesmo em outro negócio),
// sai também. Estado = tags no contato (a linha única é o "lock").
// Opt-in por conta: accounts.partial_lead_recovery_enabled.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendInteractiveButtons, engineSendText } from '@/lib/flows/meta-send'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { resolveDefaultChannelForAccount } from '@/lib/whatsapp/resolve-channel'
import { findOrCreateConversationForChannel } from '@/lib/sdr-ia/send'
import { resolveOrCreateTagId } from '@/lib/sdr-ia/tags'
import { moveSdrDealStage } from '@/lib/sdr-ia/cadence'
import { displayNameFor } from '@/lib/sdr-ia/display-name'

const MIN = 60_000
const DAY = 24 * 60 * MIN

export const RECOVERY = {
  /** Parado há quanto tempo antes da 1ª mensagem (evita falar com quem ainda preenche). */
  idleMinutes: 10,
  /** Dias desde a msg1 até a msg2 / msg3. */
  msg2AfterDays: 1,
  msg3AfterDays: 3,
  /** Dias desde a msg3 até esgotar. */
  exhaustAfterDays: 2,
  /** Só começa por leads criados nos últimos N dias (não dispara em lead antigo no deploy). */
  maxLeadAgeDays: 3,
  /** Janela de envio (America/Sao_Paulo): 24h, quem atende é a IA. */
  hoursStart: 0,
  hoursEnd: 24,
} as const

export const RECOVERY_TAGS = {
  msg1: 'Recuperação - tentativa 1',
  msg2: 'Recuperação - tentativa 2',
  msg3: 'Recuperação - tentativa 3',
  exhausted: 'Recuperação - esgotado',
} as const

/** Marca escrita pelo formulário nas Notes do negócio parcial. */
export const PARTIAL_MARKER = 'ainda não escolheu horário'
/** Marca escrita pelo formulário quando o lead não bate o ICP mínimo. */
export const OFF_ICP_MARKER = 'não bateu o critério de ICP'

export type RecoveryStep = 'msg1' | 'msg2' | 'msg3' | 'exhaust'

export interface RecoveryState {
  now: Date
  /** Quando o negócio parcial ficou parado (updated_at). */
  idleSince: Date
  /** Quando o negócio foi criado. */
  createdAt: Date
  t1At: Date | null
  t2At: Date | null
  t3At: Date | null
  exhaustedAt: Date | null
}

/** Decisão pura: qual passo (se algum) está devido para este lead. */
export function dueRecoveryStep(s: RecoveryState): RecoveryStep | null {
  if (s.exhaustedAt) return null
  const since = (d: Date) => s.now.getTime() - d.getTime()
  if (s.t3At) return since(s.t3At) >= RECOVERY.exhaustAfterDays * DAY ? 'exhaust' : null
  if (s.t2At && s.t1At) {
    return since(s.t1At) >= RECOVERY.msg3AfterDays * DAY ? 'msg3' : null
  }
  if (s.t1At) return since(s.t1At) >= RECOVERY.msg2AfterDays * DAY ? 'msg2' : null
  if (since(s.createdAt) > RECOVERY.maxLeadAgeDays * DAY) return null
  return since(s.idleSince) >= RECOVERY.idleMinutes * MIN ? 'msg1' : null
}

export interface RecoveryLead {
  firstName: string
  empresa: string
  gargalo: string
}

/** Dor que o lead marcou no formulário → como falar dela e o que a Fuse faz. */
const PAIN: Record<string, { dor: string; foco: string }> = {
  'poucos clientes chegando': {
    dor: 'estão chegando poucos clientes',
    foco: 'campanhas desenhadas para atrair quem tem perfil de compra',
  },
  'chega gente, mas a venda não acontece': {
    dor: 'chega gente, mas a venda não fecha',
    foco: 'resposta rápida, follow-up automático e um funil para nenhum lead se perder',
  },
  'falta controle dos números': {
    dor: 'falta controle dos números',
    foco: 'mostrar a origem de cada venda e quanto custa cada cliente',
  },
  'equipe presa em tarefas manuais': {
    dor: 'a equipe está presa em tarefas manuais',
    foco: 'colocar IA nas tarefas repetitivas para a equipe focar em vender',
  },
  'não sei por onde começar': {
    dor: 'você ainda não sabe por onde começar',
    foco: 'mapear onde a IA gera resultado primeiro na sua operação',
  },
}

function painFor(gargalo: string) {
  return PAIN[gargalo.trim().toLowerCase()] ?? null
}

/** Lê "Maior gargalo: ..." das Notes do negócio (escritas pelo formulário). */
export function gargaloFromNotes(notes: string | null | undefined): string {
  const m = /^Maior gargalo:\s*(.+)$/im.exec(notes ?? '')
  return m ? m[1].trim() : ''
}

/** Botões da mensagem de recuperação (título com no máximo 20 caracteres). */
export const RECOVERY_BUTTONS = [
  { id: 'quero_agendar', title: 'Quero agendar' },
  { id: 'sem_interesse', title: 'Não tenho interesse' },
]
/** Vai junto do texto sempre: se o aparelho não mostrar os botões, a pessoa responde 1 ou 2. */
export const RECOVERY_REPLY_HINT = 'Se preferir, responda 1 para agendar ou 2 se não tiver interesse.'

/**
 * Envia a mensagem de recuperação com dois botões. O texto leva sempre a dica "1 ou 2" e,
 * se o canal recusar o envio interativo, cai para texto puro com a mesma dica. A IA entende
 * o toque no botão ("Quero agendar" / "Não tenho interesse") e também 1 ou 2.
 */
export async function sendRecoveryMessage(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  text: string
}): Promise<void> {
  const body = `${args.text}

${RECOVERY_REPLY_HINT}`
  try {
    await engineSendInteractiveButtons({
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      bodyText: body,
      buttons: RECOVERY_BUTTONS,
    })
  } catch (err) {
    console.error('[partial-lead-recovery] botões indisponíveis, enviando texto:', err)
    await engineSendText({
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      text: body,
      aiGenerated: true,
    })
  }
}

export function recoveryText(step: 'msg1' | 'msg2' | 'msg3', lead: RecoveryLead): string {
  const oi = lead.firstName ? `Oi, ${lead.firstName}!` : 'Oi!'
  // "o diagnóstico da Clínica X" / "o diagnóstico da sua empresa" (sem artigo no nome)
  const daEmpresa = lead.empresa ? `de ${lead.empresa}` : 'da sua empresa'
  const pain = painFor(lead.gargalo)

  if (step === 'msg1') {
    const abertura = `${oi} Aqui é da Fuse Growth. Vi que você começou o diagnóstico ${daEmpresa} e não chegou a terminar.`
    const gancho = pain
      ? ` Você contou que ${pain.dor}. É exatamente isso que a gente resolve: ${pain.foco}.`
      : ' Nele a gente mostra onde o seu negócio perde venda e por onde começar.'
    return `${abertura}${gancho} Quer que eu te passe os horários?`
  }
  if (step === 'msg2') {
    const meio = pain
      ? `No diagnóstico a gente olha como ${pain.foco} e você sai com um plano do que fazer primeiro.`
      : 'No diagnóstico você sai com um plano claro do que fazer primeiro para vender mais.'
    return `${oi} ${meio} Ainda dá tempo de marcar. Me diz um dia que fica bom e eu agendo por aqui.`
  }
  return `${oi} Vou parar de te chamar pra não incomodar. Se ainda quiser o plano ${daEmpresa}, me responde aqui e eu encontro um horário. Se não for o momento, sem problema.`
}

/** Hora cheia (0-23) em America/Sao_Paulo. */
export function brazilHour(now: Date): number {
  return (
    Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(now),
    ) % 24
  )
}

export function isWithinSendWindow(now: Date): boolean {
  const h = brazilHour(now)
  return h >= RECOVERY.hoursStart && h < RECOVERY.hoursEnd
}

const STAGE_FOR_STEP = {
  msg1: 'Primeiro Contato',
  msg2: 'Segundo Contato',
  msg3: 'Terceiro Contato',
  exhaust: 'Lead Frio Esgotado',
} as const

async function tagTimes(db: SupabaseClient, tagId: string, contactIds: string[]): Promise<Map<string, Date>> {
  if (contactIds.length === 0) return new Map()
  const { data } = await db
    .from('contact_tags')
    .select('contact_id, created_at')
    .eq('tag_id', tagId)
    .in('contact_id', contactIds)
  return new Map(
    ((data ?? []) as Array<{ contact_id: string; created_at: string }>).map((r) => [
      r.contact_id,
      new Date(r.created_at),
    ]),
  )
}

/**
 * Uma passada para uma conta. Envia no máximo UMA mensagem por passada
 * (o cron roda a cada poucos minutos, isso espaça os envios). Esgotar um
 * lead não envia nada, então roda mesmo fora do horário.
 * Retorna se enviou alguma mensagem.
 */
export async function runPartialLeadRecovery(
  db: SupabaseClient,
  args: { accountId: string; ownerUserId: string; now: Date },
): Promise<boolean> {
  const { accountId, ownerUserId, now } = args
  const canSend = isWithinSendWindow(now)

  const { data: deals } = await db
    .from('deals')
    .select('id, contact_id, created_at, updated_at, notes')
    .eq('account_id', accountId)
    .eq('status', 'open')
    .is('meeting_scheduled_at', null)
    .ilike('notes', `%${PARTIAL_MARKER}%`)
    // Fora do ICP (pré-triagem do formulário): não gasta esforço de venda.
    .not('notes', 'ilike', `%${OFF_ICP_MARKER}%`)
    .not('contact_id', 'is', null)
    .order('created_at', { ascending: true })
    .limit(200)
  if (!deals || deals.length === 0) return false

  const contactIds = [...new Set(deals.map((d) => d.contact_id as string))]
  const tagIds = {
    msg1: await resolveOrCreateTagId(db, accountId, ownerUserId, RECOVERY_TAGS.msg1),
    msg2: await resolveOrCreateTagId(db, accountId, ownerUserId, RECOVERY_TAGS.msg2),
    msg3: await resolveOrCreateTagId(db, accountId, ownerUserId, RECOVERY_TAGS.msg3),
    exhausted: await resolveOrCreateTagId(db, accountId, ownerUserId, RECOVERY_TAGS.exhausted),
  }
  const [t1, t2, t3, ex] = await Promise.all([
    tagTimes(db, tagIds.msg1, contactIds),
    tagTimes(db, tagIds.msg2, contactIds),
    tagTimes(db, tagIds.msg3, contactIds),
    tagTimes(db, tagIds.exhausted, contactIds),
  ])

  let sent = false
  const seen = new Set<string>()
  for (const deal of deals) {
    const contactId = deal.contact_id as string
    if (seen.has(contactId)) continue
    seen.add(contactId)

    const step = dueRecoveryStep({
      now,
      idleSince: new Date(deal.updated_at as string),
      createdAt: new Date(deal.created_at as string),
      t1At: t1.get(contactId) ?? null,
      t2At: t2.get(contactId) ?? null,
      t3At: t3.get(contactId) ?? null,
      exhaustedAt: ex.get(contactId) ?? null,
    })
    if (!step) continue
    if (step !== 'exhaust' && (!canSend || sent)) continue

    // Já agendou (talvez em outro negócio): fora da cadência.
    const { count: booked } = await db
      .from('deals')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .not('meeting_scheduled_at', 'is', null)
    if ((booked ?? 0) > 0) continue

    // Conversa(s) do contato: se escreveu alguma vez depois do início da
    // cadência (ou em qualquer momento, antes da msg1), a IA/time assume.
    const { data: convs } = await db
      .from('conversations')
      .select('id, assigned_agent_id, ai_autoreply_disabled')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
    const convIds = (convs ?? []).map((c) => c.id as string)
    if ((convs ?? []).some((c) => c.assigned_agent_id || c.ai_autoreply_disabled)) continue
    if (convIds.length > 0) {
      let q = db
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .in('conversation_id', convIds)
        .eq('sender_type', 'customer')
      const t1At = t1.get(contactId)
      if (t1At) q = q.gt('created_at', t1At.toISOString())
      const { count: replies } = await q
      if ((replies ?? 0) > 0) continue
    }

    if (step === 'exhaust') {
      await addContactTagIfAbsent(db, { accountId, contactId, tagId: tagIds.exhausted })
      await moveSdrDealStage(db, accountId, contactId, STAGE_FOR_STEP.exhaust)
      continue
    }

    const { data: contact } = await db
      .from('contacts')
      .select('name, phone, company')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!contact?.phone) continue

    const channel = await resolveDefaultChannelForAccount(db, accountId)
    if (!channel) continue

    // Claim antes de enviar (a linha única da tag é o lock).
    const claimed = await addContactTagIfAbsent(db, { accountId, contactId, tagId: tagIds[step] })
    if (!claimed) continue
    try {
      const conversationId = await findOrCreateConversationForChannel(
        db,
        accountId,
        ownerUserId,
        contactId,
        channel.id,
      )
      await sendRecoveryMessage({
        accountId,
        userId: ownerUserId,
        conversationId,
        contactId,
        text: recoveryText(step, {
          firstName: firstNameFrom(contact.name as string | null),
          empresa: String(contact.company ?? '').trim(),
          gargalo: gargaloFromNotes(deal.notes as string | null),
        }),
      })
      await moveSdrDealStage(db, accountId, contactId, STAGE_FOR_STEP[step])
      sent = true
    } catch (err) {
      console.error('[partial-lead-recovery] send failed:', contactId, err)
    }
  }
  return sent
}

function firstNameFrom(name: string | null): string {
  const n = displayNameFor(name)
  if (!n || /^\+?[\d\s()-]{7,}$/.test(n)) return ''
  return n.split(/\s+/)[0]
}
