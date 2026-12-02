import { describe, expect, it } from 'vitest'
import { formatMeetingWhen } from './meeting-time'

describe('formatMeetingWhen', () => {
  it('mostra o horário de Brasília, não o do servidor (UTC)', () => {
    // 18:00 UTC = 15:00 em Brasília
    expect(formatMeetingWhen('2026-12-03T18:00:00+00:00', 'America/Sao_Paulo')).toContain('15:00')
    expect(formatMeetingWhen('2026-12-03T18:00:00+00:00', 'America/Sao_Paulo')).toContain('03/12')
  })

  it('usa Brasília quando a conta não tem fuso', () => {
    expect(formatMeetingWhen('2026-12-03T18:00:00+00:00', null)).toContain('15:00')
  })

  it('respeita outro fuso configurado', () => {
    // Manaus é UTC-4: 18:00 UTC = 14:00
    expect(formatMeetingWhen('2026-12-03T18:00:00+00:00', 'America/Manaus')).toContain('14:00')
  })

  it('não quebra com fuso inválido nem com data ausente', () => {
    expect(formatMeetingWhen('2026-12-03T18:00:00+00:00', 'Fuso/Invalido')).toContain('15:00')
    expect(formatMeetingWhen(null, 'America/Sao_Paulo')).toBe('')
    expect(formatMeetingWhen('lixo', 'America/Sao_Paulo')).toBe('')
  })
})
