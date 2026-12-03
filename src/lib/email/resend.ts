// Envio de e-mail transacional via Resend (API REST, sem biblioteca extra).
// Configuração no servidor: RESEND_API_KEY e EMAIL_FROM (ex.: "FuseHub <avisos@seudominio.com>").

export function parseEmailList(raw: string | null | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,;\s]+/)) {
    const e = part.trim().toLowerCase()
    if (!e || seen.has(e)) continue
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) continue
    seen.add(e)
    out.push(e)
  }
  return out
}

export function isEmailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.RESEND_API_KEY && env.EMAIL_FROM)
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Converte o texto do aviso (mesmo do WhatsApp) em HTML simples. */
export function alertTextToHtml(text: string): string {
  const body = escapeHtml(text)
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')
    .replace(/\n/g, '<br>')
  return `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#111">${body}</div>`
}

export async function sendEmail(
  input: { to: string[]; subject: string; text: string },
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; error?: string }> {
  if (!isEmailConfigured(env)) return { ok: false, error: 'email not configured' }
  if (input.to.length === 0) return { ok: false, error: 'no recipients' }
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: input.to,
        subject: input.subject,
        text: input.text,
        html: alertTextToHtml(input.text),
      }),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      return { ok: false, error: `resend ${res.status}: ${detail.slice(0, 200)}` }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
