import { describe, expect, it } from 'vitest'
import { extractUazapiAdReferral } from './ad-referral'

describe('extractUazapiAdReferral', () => {
  it('detecta anúncio pelo externalAdReply dentro de content', () => {
    const r = extractUazapiAdReferral({
      messageid: 'x',
      content: {
        text: 'Oi',
        contextInfo: {
          entryPointConversionSource: 'ctwa_ad',
          externalAdReply: { title: 'Lifting facial', sourceType: 'ad', sourceId: '123', sourceUrl: 'https://fb.me/x', ctwaClid: 'abc' },
        },
      },
    })
    expect(r).toEqual({ adId: '123', ctwaClid: 'abc', headline: 'Lifting facial', sourceUrl: 'https://fb.me/x', resolvedName: null })
  })
  it('detecta só pelo entryPointConversionSource', () => {
    expect(extractUazapiAdReferral({ content: { contextInfo: { entryPointConversionSource: 'ctwa_ad' } } })).not.toBeNull()
  })
  it('mensagem comum não é anúncio', () => {
    expect(extractUazapiAdReferral({ messageid: 'x', text: 'Oi', content: 'Oi' })).toBeNull()
    expect(extractUazapiAdReferral({ content: { contextInfo: { entryPointConversionSource: 'contact_card' } } })).toBeNull()
  })
  it('externalAdReply de outro tipo não conta', () => {
    expect(extractUazapiAdReferral({ content: { contextInfo: { externalAdReply: { sourceType: 'post', title: 't' } } } })).toBeNull()
  })
})
