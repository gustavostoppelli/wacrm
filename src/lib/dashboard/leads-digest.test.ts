import { describe, expect, it } from 'vitest'
import { formatLeadsDigest, formatWaiting, startOfBrazilDay, startOfBrazilMonth } from './leads-digest'

const base = {
  leadsToday: 8,
  contactedToday: 6,
  leadsMonth: 41,
  meetingsToday: 1,
  meetingsMonth: 4,
  secondContactDays: 3,
  secondPending: [{ name: 'Ana', waitingMs: 80 * 3600000 }],
  secondDoneToday: 2,
  waiting: [
    { name: 'Maria Luiza', waitingMs: 3 * 3600000 },
    { name: 'Carlos Pedro', waitingMs: 5 * 3600000 },
  ],
}

describe('formatLeadsDigest', () => {
  it('monta o resumo com título, números e lista de quem espera (mais antigo primeiro)', () => {
    const t = formatLeadsDigest({ title: 'Resumo do dia — Clínica X', ymd: '2026-12-10', data: base })
    expect(t).toContain('*Resumo do dia — Clínica X*')
    expect(t).toContain('10/12/2026')
    expect(t).toContain('apenas de leads de tráfego pago')
    expect(t).toContain('*Leads novos hoje:* 8')
    expect(t).toContain('*Já contatados por uma pessoa:* 6 de 8')
    expect(t).toContain('*Consultas agendadas hoje:* 1')
    expect(t.indexOf('Carlos Pedro')).toBeLessThan(t.indexOf('Maria Luiza'))
    expect(t).toContain('Carlos Pedro (há 5h)')
    expect(t).toContain('prazo: 3 dias após a entrada):* 1')
    expect(t).toContain('Ana (entrou há 3 dias)')
    expect(t).toContain('2º contato feito hoje: 2')
    expect(t).toContain('Leads de tráfego pago: 41')
    expect(t).toContain('Consultas agendadas: 4')
  })
  it('sem ninguém esperando, avisa que todos foram contatados', () => {
    const t = formatLeadsDigest({ title: 'T', ymd: '2026-12-10', data: { ...base, waiting: [] } })
    expect(t).toContain('Todos os leads já foram contatados')
    expect(t).not.toContain('Vale falar')
  })
  it('sem pendência de 2º contato, avisa que está tudo feito', () => {
    const t = formatLeadsDigest({ title: 'T', ymd: '2026-12-10', data: { ...base, secondPending: [] } })
    expect(t).toContain('Nenhum lead com o 2º contato atrasado')
  })
  it('limita a lista e conta o resto', () => {
    const waiting = Array.from({ length: 12 }, (_, i) => ({ name: `L${i}`, waitingMs: i * 3600000 }))
    const t = formatLeadsDigest({ title: 'T', ymd: '2026-12-10', data: { ...base, waiting }, maxListed: 10 })
    expect(t).toContain('… e mais 2')
  })
})

describe('datas e tempo de espera', () => {
  it('início do dia e do mês em horário de Brasília', () => {
    expect(startOfBrazilDay('2026-12-10')).toBe('2026-12-10T03:00:00.000Z')
    expect(startOfBrazilMonth('2026-12-10')).toBe('2026-12-01T03:00:00.000Z')
  })
  it('formata a espera', () => {
    expect(formatWaiting(10 * 60000)).toBe('há menos de 1h')
    expect(formatWaiting(5 * 3600000)).toBe('há 5h')
    expect(formatWaiting(25 * 3600000)).toBe('há 1 dia')
    expect(formatWaiting(72 * 3600000)).toBe('há 3 dias')
  })
})

import { formatSecondContactAlert } from './leads-digest'

describe('formatSecondContactAlert', () => {
  it('lista os leads com 2º contato vencido, mais antigos primeiro', () => {
    const t = formatSecondContactAlert({
      title: 'Clínica X',
      ymd: '2026-12-11',
      days: 3,
      leads: [
        { name: 'Ana', waitingMs: 80 * 3600000 },
        { name: 'Bia', waitingMs: 120 * 3600000 },
      ],
    })
    expect(t).toContain('*2º contato de hoje — Clínica X*')
    expect(t).toContain('completaram o prazo de 3 dias')
    expect(t.indexOf('Bia')).toBeLessThan(t.indexOf('Ana'))
    expect(t).toContain('Bia (entrou há 5 dias)')
  })
})
