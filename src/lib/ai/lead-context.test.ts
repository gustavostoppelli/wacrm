import { describe, expect, it } from 'vitest'
import { formatLeadContextBlock } from './lead-context'

const deal = {
  title: 'Clínica X',
  source: 'Formulário do Site — Diagnóstico',
  notes:
    'Contato: Ana\nCargo: \nCidade/UF: \nEspecialidade: Serviços profissionais\nFaturamento estimado: R$100 mil a R$300 mil\nMaior gargalo: Poucos leads chegando\nDetalhes adicionais: Verba mensal de anúncios: R$1.500 a R$5.000',
  meeting_scheduled_at: '2026-12-04T17:00:00+00:00',
  meeting_link: 'https://meet.google.com/abc',
}

describe('formatLeadContextBlock', () => {
  it('traz segmento, verba, e-mail e a reunião no fuso certo, sem campos vazios', () => {
    const b = formatLeadContextBlock({
      contactName: 'Ana',
      contactEmail: 'ana@x.com',
      deal,
      timezone: 'America/Sao_Paulo',
    })!
    expect(b).toContain('E-mail: ana@x.com')
    expect(b).toContain('Especialidade: Serviços profissionais')
    expect(b).toContain('Verba mensal de anúncios: R$1.500 a R$5.000')
    expect(b).toContain('Reunião já marcada: 04/12, 14:00') // 17:00 UTC = 14:00 em Brasília
    expect(b).not.toContain('Cargo:') // linha vazia da ficha é descartada
  })

  it('manda pedir o e-mail quando não há e-mail', () => {
    const b = formatLeadContextBlock({ contactName: 'Ana', contactEmail: null, deal, timezone: null })!
    expect(b).toContain('não informado, peça antes de confirmar')
  })

  it('não gera bloco quando não há nada útil', () => {
    expect(
      formatLeadContextBlock({ contactName: 'Ana', contactEmail: null, deal: null, timezone: null }),
    ).toBeNull()
  })
})
