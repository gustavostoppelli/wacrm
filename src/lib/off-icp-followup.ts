// ============================================================
// Lead fora do perfil: encerramento carinhoso em DUAS mensagens.
// A 1ª sai pela IA (que termina com [[FORA_ICP]]); a 2ª, com o post do
// Instagram, sai daqui ~5 min depois, pelo cron. Estado = duas tags no
// contato (a linha única da tag é o lock, igual à recuperação de lead parcial).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'
import { engineSendText } from '@/lib/flows/meta-send'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { resolveDefaultChannelForAccount } from '@/lib/whatsapp/resolve-channel'
import { findOrCreateConversationForChannel } from '@/lib/sdr-ia/send'
import { resolveOrCreateTagId } from '@/lib/sdr-ia/tags'

const MIN = 60_000

export const OFF_ICP_POST = {
  /** Espera entre a 1ª mensagem e o post. */
  delayMinutes: 5,
  /** Passou disso (ex.: servidor parado), não envia mais: só encerra o controle. */
  maxAgeHours: 24,
  tagPending: 'Fora do ICP - post pendente',
  tagSent: 'Fora do ICP - post enviado',
} as const

/** 2ª mensagem. Trocar o post = editar o link aqui. Sem travessão, sem "agência". */
export const OFF_ICP_POST_TEXT =
  'Separei um post que pode te ajudar nessa fase do seu negócio: https://www.instagram.com/reel/DhBoHEfPuCv/\n\n' +
  'Dá uma olhada com calma, tem coisa ali que dá para aplicar já. E se gostar, segue a gente por lá para acompanhar os próximos conteúdos: @gustavostoppelli\n\n' +
  'Quando o negócio estiver mais estruturado, é só me chamar aqui que a gente conversa com toda a atenção.'

/** Chamado pela IA ao encerrar um lead fora do perfil: agenda o post. */
export async function markOffIcpPostPending(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; ownerUserId: string },
): Promise<void> {
  const tagId = await resolveOrCreateTagId(db, args.accountId, args.ownerUserId, OFF_ICP_POST.tagPending)
  await addContactTagIfAbsent(db, { accountId: args.accountId, contactId: args.contactId, tagId })
}

export type OffIcpPostDecision = 'wait' | 'send' | 'expire'

export function offIcpPostDecision(pendingAt: Date, now: Date): OffIcpPostDecision {
  const age = now.getTime() - pendingAt.getTime()
  if (age < OFF_ICP_POST.delayMinutes * MIN) return 'wait'
  if (age > OFF_ICP_POST.maxAgeHours * 60 * MIN) return 'expire'
  return 'send'
}

async function findTagId(db: SupabaseClient, accountId: string, name: string): Promise<string | null> {
  const { data } = await db.from('tags').select('id').eq('account_id', accountId).ilike('name', name).maybeSingle()
  return (data?.id as string | undefined) ?? null
}

/** Uma passada para uma conta. Retorna quantos posts enviou. */
export async function runOffIcpPostDrain(
  db: SupabaseClient,
  args: { accountId: string; ownerUserId: string; now: Date },
): Promise<number> {
  const { accountId, ownerUserId, now } = args
  const pendingTagId = await findTagId(db, accountId, OFF_ICP_POST.tagPending)
  if (!pendingTagId) return 0 // conta que nunca usou: nada a fazer

  const { data: pending } = await db
    .from('contact_tags')
    .select('contact_id, created_at')
    .eq('tag_id', pendingTagId)
    .order('created_at', { ascending: true })
    .limit(100)
  if (!pending || pending.length === 0) return 0

  const sentTagId = await resolveOrCreateTagId(db, accountId, ownerUserId, OFF_ICP_POST.tagSent)
  const contactIds = pending.map((p) => p.contact_id as string)
  const { data: already } = await db
    .from('contact_tags')
    .select('contact_id')
    .eq('tag_id', sentTagId)
    .in('contact_id', contactIds)
  const done = new Set((already ?? []).map((r) => r.contact_id as string))

  let sent = 0
  for (const row of pending) {
    const contactId = row.contact_id as string
    if (done.has(contactId)) continue
    const decision = offIcpPostDecision(new Date(row.created_at as string), now)
    if (decision === 'wait') continue

    // A linha única da tag "enviado" é o lock: se outra passada já pegou, sai.
    const claimed = await addContactTagIfAbsent(db, { accountId, contactId, tagId: sentTagId })
    if (!claimed || decision === 'expire') continue

    try {
      const channel = await resolveDefaultChannelForAccount(db, accountId)
      if (!channel) continue
      const conversationId = await findOrCreateConversationForChannel(db, accountId, ownerUserId, contactId, channel.id)
      await engineSendText({
        accountId,
        userId: ownerUserId,
        conversationId,
        contactId,
        text: OFF_ICP_POST_TEXT,
        aiGenerated: true,
      })
      sent++
    } catch (err) {
      console.error('[off-icp-followup] send failed:', contactId, err)
    }
  }
  return sent
}
