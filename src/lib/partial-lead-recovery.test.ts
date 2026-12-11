import { describe, expect, it } from 'vitest'
import {
  dueRecoveryStep,
  gargaloFromNotes,
  isWithinSendWindow,
  recoveryText,
  RECOVERY_BUTTONS,
  RECOVERY_REPLY_HINT,
} from './partial-lead-recovery'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const now = new Date('2026-12-14T15:00:00Z') // 12h em São Paulo
const ago = (ms: number) => new Date(now.getTime() - ms)

const fresh = {
  now,
  idleSince: ago(30 * MIN),
  createdAt: ago(30 * MIN),
  t1At: null,
  t2At: null,
  t3At: null,
  exhaustedAt: null,
}

describe('dueRecoveryStep', () => {
  it('não fala com quem ainda está preenchendo (parado há menos de 10 min)', () => {
    expect(dueRecoveryStep({ ...fresh, idleSince: ago(5 * MIN) })).toBeNull()
  })
  it('msg1 depois de 10 min parado', () => {
    expect(dueRecoveryStep({ ...fresh, idleSince: ago(11 * MIN) })).toBe('msg1')
  })
  it('não começa por lead criado há mais de 3 dias (lead antigo no deploy)', () => {
    expect(dueRecoveryStep({ ...fresh, createdAt: ago(4 * DAY), idleSince: ago(4 * DAY) })).toBeNull()
  })
  it('msg2 um dia depois da msg1, não antes', () => {
    const t1At = ago(0.9 * DAY)
    expect(dueRecoveryStep({ ...fresh, t1At })).toBeNull()
    expect(dueRecoveryStep({ ...fresh, t1At: ago(1.1 * DAY) })).toBe('msg2')
  })
  it('lead antigo que já está na cadência segue até o fim (sem limite de 3 dias)', () => {
    expect(
      dueRecoveryStep({ ...fresh, createdAt: ago(10 * DAY), t1At: ago(1.1 * DAY) }),
    ).toBe('msg2')
  })
  it('msg3 três dias depois da msg1', () => {
    const base = { ...fresh, t1At: ago(2.9 * DAY), t2At: ago(1.9 * DAY) }
    expect(dueRecoveryStep(base)).toBeNull()
    expect(dueRecoveryStep({ ...base, t1At: ago(3.1 * DAY) })).toBe('msg3')
  })
  it('esgota dois dias depois da msg3, sem enviar nada', () => {
    const base = { ...fresh, t1At: ago(6 * DAY), t2At: ago(5 * DAY), t3At: ago(1.9 * DAY) }
    expect(dueRecoveryStep(base)).toBeNull()
    expect(dueRecoveryStep({ ...base, t3At: ago(2.1 * DAY) })).toBe('exhaust')
  })
  it('lead já esgotado é ignorado', () => {
    expect(dueRecoveryStep({ ...fresh, exhaustedAt: ago(DAY) })).toBeNull()
  })
})

describe('isWithinSendWindow (America/Sao_Paulo)', () => {
  it('sem restrição de horário: 12h, 22h e 3h SP estão dentro', () => {
    expect(isWithinSendWindow(new Date('2026-12-14T15:00:00Z'))).toBe(true)
    expect(isWithinSendWindow(new Date('2026-12-15T01:00:00Z'))).toBe(true)
    expect(isWithinSendWindow(new Date('2026-12-14T06:00:00Z'))).toBe(true)
  })
})

describe('gargaloFromNotes', () => {
  it('lê a linha "Maior gargalo" das Notes do formulário', () => {
    const notes = 'Contato: Maria\nMaior gargalo: Chega gente, mas a venda não acontece\nReunião nº X'
    expect(gargaloFromNotes(notes)).toBe('Chega gente, mas a venda não acontece')
  })
  it('vazio quando não há', () => {
    expect(gargaloFromNotes('Contato: Maria')).toBe('')
    expect(gargaloFromNotes(null)).toBe('')
  })
})

describe('recoveryText', () => {
  const lead = {
    firstName: 'Maria',
    empresa: 'Clínica Bela',
    gargalo: 'Chega gente, mas a venda não acontece',
  }
  it('msg1 cita a empresa e a dor que o lead marcou', () => {
    const t = recoveryText('msg1', lead)
    expect(t).toContain('Oi, Maria!')
    expect(t).toContain('diagnóstico de Clínica Bela')
    expect(t).toContain('chega gente, mas a venda não fecha')
    expect(t).toContain('follow-up automático')
  })
  it('sem dados cai em texto genérico sem buracos', () => {
    const t = recoveryText('msg1', { firstName: '', empresa: '', gargalo: '' })
    expect(t).toMatch(/^Oi! /)
    expect(t).toContain('diagnóstico da sua empresa')
    expect(t).not.toMatch(/undefined|null|\{\{/)
  })
  it('msg2 reforça o ganho do diagnóstico e msg3 se despede', () => {
    expect(recoveryText('msg2', lead)).toContain('plano do que fazer primeiro')
    expect(recoveryText('msg3', lead)).toContain('Vou parar de te chamar')
  })
  it('msg1 diz que o diagnóstico não foi terminado (captura antecipada)', () => {
    expect(recoveryText('msg1', lead)).toContain('começou o diagnóstico')
    expect(recoveryText('msg1', lead)).toContain('não chegou a terminar')
  })
  it('botões: dois, com título curto, e a dica 1 ou 2 sem travessão', () => {
    expect(RECOVERY_BUTTONS.map((b) => b.title)).toEqual(['Quero agendar', 'Não tenho interesse'])
    for (const b of RECOVERY_BUTTONS) expect(b.title.length).toBeLessThanOrEqual(20)
    expect(RECOVERY_REPLY_HINT).toContain('1 para agendar')
    expect(RECOVERY_REPLY_HINT).toContain('2 se não tiver interesse')
    expect(RECOVERY_REPLY_HINT).not.toMatch(/[—–]|agência/i)
  })
  it('nenhum texto usa travessão nem a palavra agência', () => {
    for (const step of ['msg1', 'msg2', 'msg3'] as const) {
      const t = recoveryText(step, lead)
      expect(t).not.toMatch(/[—–]|agência/i)
    }
  })
})
