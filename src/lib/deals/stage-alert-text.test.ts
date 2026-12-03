import { describe, expect, it } from 'vitest'
import { buildStageEntryAlert, qualificationLines } from './stage-alert-text'

const base = {
  stageName: 'Reunião Agendada',
  stageRole: 'meeting_scheduled',
  contactName: 'Ana Souza',
  contactPhone: '5521999990000',
  dealTitle: 'Clínica Bella',
  meetingAt: '2026-12-08T13:00:00+00:00',
  meetingLink: 'https://meet.google.com/abc-defg-hij',
  notes: [
    'Contato: Ana Souza',
    'Cargo: ',
    'Canal de origem: Formulário do Site',
    'Especialidade: Serviços profissionais',
    'Faturamento estimado: R$100 mil a R$300 mil',
    'Verba mensal de anúncios: R$1.500 a R$5.000',
    'Maior gargalo: Poucos leads chegando',
    'Diagnóstico agendado: Ter, 8 de Dez às 10:00',
  ].join('\n'),
  timeZone: 'America/Sao_Paulo',
}

describe('buildStageEntryAlert', () => {
  it('reunião agendada: traz quem, telefone, quando (hora de Brasília), qualificação e link', () => {
    const t = buildStageEntryAlert(base)
    expect(t).toContain('📅 Reunião agendada!')
    expect(t).toContain('Ana Souza (Clínica Bella)')
    expect(t).toContain('WhatsApp: +5521999990000')
    expect(t).toMatch(/Quando: .*08\/12 às 10:00/) // 13:00 UTC = 10:00 em Brasília
    expect(t).toContain('• Faturamento estimado: R$100 mil a R$300 mil')
    expect(t).toContain('• Verba mensal de anúncios: R$1.500 a R$5.000')
    expect(t).toContain('• Maior gargalo: Poucos leads chegando')
    expect(t).toContain('Link: https://meet.google.com/abc-defg-hij')
    expect(t).not.toContain('Cargo') // campo vazio não entra
    expect(t).not.toContain('Canal de origem') // ruído fica de fora
  })

  it('outras etapas mantêm o aviso curto de sempre', () => {
    expect(buildStageEntryAlert({ ...base, stageRole: null, stageName: 'Novo Lead' })).toBe('🔔 Novo lead: Ana Souza entrou em "Novo Lead"')
  })

  it('etapa de reunião sem data cai no aviso curto (não inventa horário)', () => {
    expect(buildStageEntryAlert({ ...base, meetingAt: null })).toBe('🔔 Novo lead: Ana Souza entrou em "Reunião Agendada"')
  })

  it('sem telefone, sem link e sem ficha: aviso enxuto, sem linhas vazias soltas', () => {
    const t = buildStageEntryAlert({ ...base, contactPhone: null, meetingLink: null, notes: null, dealTitle: 'Ana Souza' })
    expect(t).not.toContain('WhatsApp')
    expect(t).not.toContain('Link')
    expect(t).toContain('Ana Souza\nQuando:')
  })
})

describe('qualificationLines', () => {
  it('limita a 4 linhas', () => {
    const notes = ['Faturamento: 1', 'Verba: 2', 'Gargalo: 3', 'Segmento: 4', 'Especialidade: 5'].join('\n')
    expect(qualificationLines(notes)).toHaveLength(4)
  })
})
