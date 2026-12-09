import { describe, expect, it } from 'vitest'
import { matchesAdMessageMarker, readAdMessageMarkers } from './ad-message-markers'

describe('ad message markers', () => {
  const markers = ['Olá, vim pelo anúncio']
  it('casa sem acento, caixa ou espaços extras', () => {
    expect(matchesAdMessageMarker('ola,  VIM pelo anuncio e quero saber mais', markers)).toBe(true)
  })
  it('não casa mensagem comum', () => {
    expect(matchesAdMessageMarker('Boa tarde, quanto custa?', markers)).toBe(false)
  })
  it('sem marcadores ou sem texto nunca casa', () => {
    expect(matchesAdMessageMarker('qualquer', [])).toBe(false)
    expect(matchesAdMessageMarker(null, markers)).toBe(false)
  })
  it('lê a lista do feature_flags e ignora lixo', () => {
    expect(readAdMessageMarkers({ ad_message_markers: ['a', '', 3, ' b '] })).toEqual(['a', ' b '])
    expect(readAdMessageMarkers(null)).toEqual([])
    expect(readAdMessageMarkers({ deal_tags: true })).toEqual([])
  })
})
