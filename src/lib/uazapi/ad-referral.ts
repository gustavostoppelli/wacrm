// Detecta, num evento de mensagem do UAZAPI, que o lead veio de um anúncio
// Click-to-WhatsApp. O WhatsApp anexa à 1ª mensagem um `contextInfo` com
// `externalAdReply` (título, id e URL do anúncio, `ctwaClid`) e
// `entryPointConversionSource` ("ctwa_ad"...). O UAZAPI pode repassar isso
// dentro de `content`; como o formato exato não está confirmado, a busca é
// em profundidade, só por esses nomes. Sem nenhum deles devolve null e o
// lead segue como "WhatsApp Direto".

export interface UazapiAdReferral {
  adId: string | null
  ctwaClid: string | null
  headline: string | null
  sourceUrl: string | null
  resolvedName: null
}

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** Primeiro valor de uma chave (qualquer caixa) em qualquer nível. */
function findKey(root: unknown, names: string[], depth = 0): unknown {
  if (depth > 6 || root === null || typeof root !== 'object') return undefined
  if (Array.isArray(root)) {
    for (const item of root) {
      const r = findKey(item, names, depth + 1)
      if (r !== undefined) return r
    }
    return undefined
  }
  const wanted = names.map((n) => n.toLowerCase())
  for (const [k, v] of Object.entries(root as Obj)) {
    if (wanted.includes(k.toLowerCase()) && v !== null && v !== undefined && v !== '') return v
  }
  for (const v of Object.values(root as Obj)) {
    const r = findKey(v, names, depth + 1)
    if (r !== undefined) return r
  }
  return undefined
}

export function extractUazapiAdReferral(message: unknown): UazapiAdReferral | null {
  if (!isObj(message)) return null

  const ad = findKey(message, ['externalAdReply'])
  const entry = str(findKey(message, ['entryPointConversionSource']))
  const clid = str(findKey(message, ['ctwaClid']))

  const fromEntry = !!entry && entry.toLowerCase().startsWith('ctwa')
  const adObj = isObj(ad) ? ad : null
  const sourceType = adObj ? str(adObj.sourceType) : null
  const fromAd = !!adObj && (sourceType === null || sourceType.toLowerCase() === 'ad')
  if (!fromEntry && !clid && !fromAd) return null

  return {
    adId: adObj ? str(adObj.sourceId) ?? str(adObj.sourceID) : null,
    ctwaClid: clid ?? (adObj ? str(adObj.ctwaClid) : null),
    headline: adObj ? str(adObj.title) : null,
    sourceUrl: adObj ? str(adObj.sourceUrl) : null,
    resolvedName: null,
  }
}
