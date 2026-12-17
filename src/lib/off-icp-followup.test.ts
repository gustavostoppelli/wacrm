import { describe, it, expect } from 'vitest'
import { offIcpPostDecision, OFF_ICP_POST_TEXT } from './off-icp-followup'
import { parseGeneration } from './ai/generate'

const t0 = new Date('2026-12-17T15:00:00Z')
const plus = (min: number) => new Date(t0.getTime() + min * 60_000)

describe('offIcpPostDecision', () => {
  it('espera antes de 5 min, envia entre 5 min e 24 h, expira depois', () => {
    expect(offIcpPostDecision(t0, plus(4))).toBe('wait')
    expect(offIcpPostDecision(t0, plus(5))).toBe('send')
    expect(offIcpPostDecision(t0, plus(60 * 23))).toBe('send')
    expect(offIcpPostDecision(t0, plus(60 * 25))).toBe('expire')
  })
})

describe('texto do post', () => {
  it('leva o link limpo e o perfil, sem travessão nem a palavra agência', () => {
    expect(OFF_ICP_POST_TEXT).toContain('https://www.instagram.com/reel/DhBoHEfPuCv/')
    expect(OFF_ICP_POST_TEXT).not.toContain('utm_')
    expect(OFF_ICP_POST_TEXT).toContain('@gustavostoppelli')
    expect(OFF_ICP_POST_TEXT).not.toMatch(/[—–]|agência/i)
  })
})

describe('[[FORA_ICP]] no parser da IA', () => {
  it('remove a tag, marca offIcp e closed', () => {
    const r = parseGeneration('Oi, Maria! Obrigado. [[FORA_ICP]]')
    expect(r.text).toBe('Oi, Maria! Obrigado.')
    expect(r.offIcp).toBe(true)
    expect(r.closed).toBe(true)
  })
  it('[[CLOSE]] sozinho não vira offIcp', () => {
    const r = parseGeneration('Tudo bem. [[CLOSE]]')
    expect(r.closed).toBe(true)
    expect(r.offIcp).toBeUndefined()
  })
})
