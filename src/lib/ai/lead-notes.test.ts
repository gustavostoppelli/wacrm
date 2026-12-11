import { describe, expect, it } from 'vitest'
import { extractLeadName, isPlaceholderName, mergeLeadNotes } from './lead-notes'

const ficha = [
  'Contato: Ana',
  'Cargo: ',
  'Especialidade: Serviços profissionais',
  'Faturamento estimado: R$100 mil a R$300 mil',
  'Maior gargalo: Poucos leads chegando',
  'Diagnóstico agendado: Qui, 3 de Dez às 16:00 — 17:00',
].join('\n')

describe('mergeLeadNotes', () => {
  it('mantém a ficha do formulário e acrescenta o que a IA aprendeu', () => {
    const out = mergeLeadNotes(ficha, 'Decisão: decide sozinha\nCapacidade: tem espaço na agenda')
    expect(out).toContain('Faturamento estimado: R$100 mil a R$300 mil')
    expect(out).toContain('Diagnóstico agendado: Qui, 3 de Dez às 16:00')
    expect(out).toContain('Decisão: decide sozinha')
    expect(out).toContain('Capacidade: tem espaço na agenda')
  })

  it('atualiza o campo existente em vez de duplicar (ignora acento e caixa)', () => {
    const out = mergeLeadNotes(ficha, 'maior gargalo: Leads que não compram')
    expect(out).toContain('maior gargalo: Leads que não compram')
    expect(out).not.toContain('Poucos leads chegando')
    expect(out.match(/gargalo/gi)).toHaveLength(1)
  })

  it('campo vazio no resumo nunca apaga o que já existe', () => {
    const out = mergeLeadNotes(ficha, 'Faturamento estimado: ')
    expect(out).toContain('Faturamento estimado: R$100 mil a R$300 mil')
  })

  it('sem notas anteriores, usa o resumo como está', () => {
    expect(mergeLeadNotes(null, 'Função: dona\nGargalo: leads')).toBe('Função: dona\nGargalo: leads')
    expect(mergeLeadNotes('   ', 'Função: dona')).toBe('Função: dona')
  })

  it('repetir o mesmo resumo não duplica linhas', () => {
    const once = mergeLeadNotes(ficha, 'Decisão: decide sozinha')
    expect(mergeLeadNotes(once, 'Decisão: decide sozinha')).toBe(once)
  })
})

describe('extractLeadName / isPlaceholderName', () => {
  it('lê o nome informado no resumo', () => {
    expect(extractLeadName(['Nome: Maria Souza', 'Cidade: Niterói'].join('\n'))).toBe('Maria Souza')
    expect(extractLeadName('nome completo:  Ana   Lima ')).toBe('Ana Lima')
  })
  it('ignora ausência, telefone e e-mail', () => {
    expect(extractLeadName('Cidade: Niterói')).toBeNull()
    expect(extractLeadName('Nome: +55 21 99999-8888')).toBeNull()
    expect(extractLeadName('Nome: a@b.com')).toBeNull()
    expect(extractLeadName(null)).toBeNull()
  })
  it('reconhece título de reserva', () => {
    expect(isPlaceholderName('5521998310310')).toBe(true)
    expect(isPlaceholderName('+55 21 99831-0310')).toBe(true)
    expect(isPlaceholderName('Lead sem nome')).toBe(true)
    expect(isPlaceholderName('Maria Souza')).toBe(false)
  })
})
