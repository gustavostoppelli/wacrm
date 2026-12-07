import { describe, expect, it } from 'vitest'
import { aggregateByTag, diffTagIds, filterDealsByTags, resolveTagNames } from './tags'

describe('diffTagIds', () => {
  it('separa o que adicionar e remover', () => {
    expect(diffTagIds(['a', 'b'], ['b', 'c'])).toEqual({ add: ['c'], remove: ['a'] })
  })
  it('não duplica e ignora repetidos', () => {
    expect(diffTagIds([], ['a', 'a'])).toEqual({ add: ['a'], remove: [] })
  })
})

describe('resolveTagNames', () => {
  const tags = [
    { id: '1', name: 'Plano Premium' },
    { id: '2', name: 'Consultoria avançada' },
  ]
  it('casa sem diferenciar caixa nem acento', () => {
    expect(resolveTagNames(['plano premium', 'CONSULTORIA AVANCADA'], tags)).toEqual({ ids: ['1', '2'], unknown: [] })
  })
  it('devolve os nomes que não existem', () => {
    expect(resolveTagNames(['Plano Premium', 'Xyz'], tags)).toEqual({ ids: ['1'], unknown: ['Xyz'] })
  })
  it('ignora entrada que não é lista de texto', () => {
    expect(resolveTagNames('Plano Premium', tags)).toEqual({ ids: [], unknown: [] })
    expect(resolveTagNames([1, null, '  '], tags)).toEqual({ ids: [], unknown: [] })
  })
})

describe('aggregateByTag', () => {
  it('conta por etiqueta e soma ganho', () => {
    const rows = aggregateByTag([
      { status: 'won', value: 1000, tags: [{ id: '1', name: 'A' }] },
      { status: 'open', value: 500, tags: [{ id: '1', name: 'A' }, { id: '2', name: 'B' }] },
      { status: 'lost', value: 200, tags: [] },
    ])
    const a = rows.find((r) => r.tagId === '1')!
    expect(a).toMatchObject({ total: 2, open: 1, won: 1, lost: 0, wonValue: 1000 })
    expect(rows.find((r) => r.tagId === '2')).toMatchObject({ total: 1, open: 1 })
    expect(rows.find((r) => r.tagId === null)).toMatchObject({ total: 1, lost: 1 })
  })
  it('ordena por total decrescente', () => {
    const rows = aggregateByTag([
      { status: 'open', value: 0, tags: [{ id: '2', name: 'B' }] },
      { status: 'open', value: 0, tags: [{ id: '1', name: 'A' }] },
      { status: 'open', value: 0, tags: [{ id: '1', name: 'A' }] },
    ])
    expect(rows[0].tagId).toBe('1')
  })
})

describe('filterDealsByTags', () => {
  const deals = [
    { id: 'x', tags: [{ id: '1' }] },
    { id: 'y', tags: [{ id: '2' }] },
    { id: 'z' },
  ]
  it('lista vazia devolve todos', () => {
    expect(filterDealsByTags(deals, [])).toHaveLength(3)
  })
  it('filtra por qualquer etiqueta', () => {
    expect(filterDealsByTags(deals, ['1', '2']).map((d) => d.id)).toEqual(['x', 'y'])
  })
})
