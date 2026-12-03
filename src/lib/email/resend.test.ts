import { describe, it, expect, vi } from 'vitest'
import { parseEmailList, sendEmail, alertTextToHtml, isEmailConfigured } from './resend'

const env = { RESEND_API_KEY: 'k', EMAIL_FROM: 'A <a@b.com>' } as unknown as NodeJS.ProcessEnv

describe('parseEmailList', () => {
  it('separa, normaliza, remove duplicados e inválidos', () => {
    expect(parseEmailList('A@x.com, b@y.com; a@x.com  lixo')).toEqual(['a@x.com', 'b@y.com'])
    expect(parseEmailList(null)).toEqual([])
  })
})

describe('alertTextToHtml', () => {
  it('escapa html, negrito e links', () => {
    const h = alertTextToHtml('*Oi* <b> https://x.com/a\nfim')
    expect(h).toContain('<strong>Oi</strong>')
    expect(h).toContain('&lt;b&gt;')
    expect(h).toContain('<a href="https://x.com/a">')
    expect(h).toContain('<br>')
  })
})

describe('sendEmail', () => {
  it('não configurado: não chama a API', async () => {
    const f = vi.fn()
    expect(isEmailConfigured({} as NodeJS.ProcessEnv)).toBe(false)
    const r = await sendEmail({ to: ['a@b.com'], subject: 's', text: 't' }, f as never, {} as NodeJS.ProcessEnv)
    expect(r.ok).toBe(false)
    expect(f).not.toHaveBeenCalled()
  })
  it('envia ao Resend', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true })
    const r = await sendEmail({ to: ['a@b.com'], subject: 's', text: 't' }, f as never, env)
    expect(r.ok).toBe(true)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('https://api.resend.com/emails')
    expect(JSON.parse(init.body).to).toEqual(['a@b.com'])
  })
  it('erro HTTP devolve ok:false', async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 403, text: async () => 'domain' })
    const r = await sendEmail({ to: ['a@b.com'], subject: 's', text: 't' }, f as never, env)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('403')
  })
})
