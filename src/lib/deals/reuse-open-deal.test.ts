import { describe, expect, it } from 'vitest'
import { findReusableOpenDeal, REUSE_WINDOW_HOURS } from './reuse-open-deal'

function stubDb(result: { data: unknown; error: unknown }, calls: Array<[string, unknown[]]>) {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'gte', 'is', 'order', 'limit']) {
    chain[m] = (...args: unknown[]) => {
      calls.push([m, args])
      return chain
    }
  }
  chain.maybeSingle = () => Promise.resolve(result)
  return { from: () => chain } as never
}

describe('findReusableOpenDeal', () => {
  it('procura o negócio ABERTO do mesmo contato e da mesma origem, criado na janela de 12h', async () => {
    const calls: Array<[string, unknown[]]> = []
    const deal = { id: 'd1', title: 'X', notes: null, campaign: null, stage_id: 's1' }
    const now = new Date('2026-12-03T20:00:00.000Z')
    const out = await findReusableOpenDeal(stubDb({ data: deal, error: null }, calls), 'acct', 'contact', 'Formulário do Site', now)
    expect(out).toEqual(deal)
    expect(calls).toContainEqual(['eq', ['account_id', 'acct']])
    expect(calls).toContainEqual(['eq', ['contact_id', 'contact']])
    expect(calls).toContainEqual(['eq', ['status', 'open']])
    expect(calls).toContainEqual(['eq', ['source', 'Formulário do Site']])
    const since = new Date(now.getTime() - REUSE_WINDOW_HOURS * 3600_000).toISOString()
    expect(calls).toContainEqual(['gte', ['created_at', since]])
  })

  it('sem origem, só reaproveita negócio também sem origem', async () => {
    const calls: Array<[string, unknown[]]> = []
    await findReusableOpenDeal(stubDb({ data: null, error: null }, calls), 'acct', 'contact', null)
    expect(calls).toContainEqual(['is', ['source', null]])
  })

  it('não encontrou ou deu erro: devolve null (e a API cria um negócio novo)', async () => {
    expect(await findReusableOpenDeal(stubDb({ data: null, error: null }, []), 'a', 'c', 's')).toBeNull()
    expect(await findReusableOpenDeal(stubDb({ data: { id: 'x' }, error: { message: 'boom' } }, []), 'a', 'c', 's')).toBeNull()
  })
})
