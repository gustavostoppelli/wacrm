// Plano B para saber que um lead veio de anúncio quando o canal (UAZAPI)
// não repassa a referência do anúncio: a conta cadastra a(s) frase(s) que
// abrem a conversa no anúncio (mensagem pré-preenchida) em
// `accounts.feature_flags.ad_message_markers` (lista de textos). Se a 1ª
// mensagem do lead contém uma delas, o negócio nasce como Tráfego Pago.
// Compara sem acento, sem diferença de maiúsculas e ignorando espaços extras.

function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function readAdMessageMarkers(featureFlags: unknown): string[] {
  if (typeof featureFlags !== 'object' || featureFlags === null) return []
  const raw = (featureFlags as Record<string, unknown>).ad_message_markers
  if (!Array.isArray(raw)) return []
  return raw.filter((m): m is string => typeof m === 'string' && m.trim() !== '')
}

export function matchesAdMessageMarker(text: string | null | undefined, markers: string[]): boolean {
  if (!text || markers.length === 0) return false
  const t = norm(text)
  return markers.some((m) => {
    const n = norm(m)
    return n !== '' && t.includes(n)
  })
}
