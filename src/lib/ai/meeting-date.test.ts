import { describe, expect, it } from 'vitest'
import { reconcileMeetingAt } from './meeting-date'

const TZ = 'America/Sao_Paulo'
// quinta, 03/12/2026, 15:36 em Brasília
const NOW = new Date('2026-12-03T18:36:00.000Z')

describe('reconcileMeetingAt', () => {
  it('corrige "segunda" gravada na terça: 08/12 vira 07/12, mesmo horário', () => {
    const out = reconcileMeetingAt('2026-12-08T18:00:00.000Z', 'Segunda às 15h', NOW, TZ)
    expect(out).toBe('2026-12-07T18:00:00.000Z')
  })

  it('só o dia da semana: puxa pra PRÓXIMA ocorrência (terça 15/12 vira terça 08/12)', () => {
    expect(reconcileMeetingAt('2026-12-15T13:00:00.000Z', 'Terça às 10h', NOW, TZ)).toBe('2026-12-08T13:00:00.000Z')
    expect(reconcileMeetingAt('2026-12-22T18:00:00.000Z', 'Segunda às 15h', NOW, TZ)).toBe('2026-12-07T18:00:00.000Z')
  })

  it('respeita "que vem", "próxima" e data explícita: não puxa a semana', () => {
    expect(reconcileMeetingAt('2026-12-15T13:00:00.000Z', 'Terça que vem às 10h', NOW, TZ)).toBe('2026-12-15T13:00:00.000Z')
    expect(reconcileMeetingAt('2026-12-15T13:00:00.000Z', 'Próxima terça às 10h', NOW, TZ)).toBe('2026-12-15T13:00:00.000Z')
    expect(reconcileMeetingAt('2026-12-15T13:00:00.000Z', 'Terça, 15/12, às 10h', NOW, TZ)).toBe('2026-12-15T13:00:00.000Z')
    expect(reconcileMeetingAt('2026-12-15T13:00:00.000Z', 'Terça dia 15 às 10h', NOW, TZ)).toBe('2026-12-15T13:00:00.000Z')
  })

  it('mantém quando o dia da semana já bate', () => {
    expect(reconcileMeetingAt('2026-12-07T18:00:00.000Z', 'Segunda às 15h', NOW, TZ)).toBe('2026-12-07T18:00:00.000Z')
  })

  it('corrige "amanhã" quando a data não é a de amanhã', () => {
    // modelo gravou dia 5 (sábado), mas o lead leu "Amanhã às 10h" (sexta, 04/12)
    expect(reconcileMeetingAt('2026-12-05T13:00:00.000Z', 'Amanhã às 10h', NOW, TZ)).toBe('2026-12-04T13:00:00.000Z')
  })

  it('"depois de amanhã" não é tratado como "amanhã"', () => {
    expect(reconcileMeetingAt('2026-12-05T13:00:00.000Z', 'Depois de amanhã às 10h', NOW, TZ)).toBe('2026-12-05T13:00:00.000Z')
  })

  it('aceita acento e "-feira"', () => {
    expect(reconcileMeetingAt('2026-12-09T13:00:00.000Z', 'terça-feira às 10h', NOW, TZ)).toBe('2026-12-08T13:00:00.000Z')
  })

  it('nunca joga a reunião no passado', () => {
    // hoje é quinta; "quarta" gravada como quinta 03/12 passada: vai pra quarta 09/12
    const out = reconcileMeetingAt('2026-12-03T22:00:00.000Z', 'Quarta às 19h', NOW, TZ)
    expect(out).toBe('2026-12-09T22:00:00.000Z')
  })

  it('rótulo sem dia nem "amanhã" não mexe na data; dois dias da semana também não', () => {
    expect(reconcileMeetingAt('2026-12-08T18:00:00.000Z', 'às 15h', NOW, TZ)).toBe('2026-12-08T18:00:00.000Z')
    expect(reconcileMeetingAt('2026-12-08T18:00:00.000Z', 'segunda ou terça às 15h', NOW, TZ)).toBe('2026-12-08T18:00:00.000Z')
  })

  it('entradas vazias ou inválidas passam sem erro', () => {
    expect(reconcileMeetingAt(null, 'segunda', NOW, TZ)).toBeNull()
    expect(reconcileMeetingAt('lixo', 'segunda', NOW, TZ)).toBe('lixo')
    expect(reconcileMeetingAt('2026-12-08T18:00:00.000Z', null, NOW, TZ)).toBe('2026-12-08T18:00:00.000Z')
  })
})
