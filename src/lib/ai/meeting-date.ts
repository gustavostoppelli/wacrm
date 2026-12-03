// Corrige a data de uma reunião quando o modelo erra a conta do dia da semana.
//
// Bug real (03/12/2026, quinta): o lead pediu "Segunda às 15h", o agente
// confirmou "segunda" mas gravou 08/12, que é terça. O rótulo humano que o
// próprio modelo escreve ("Segunda às 15h", "Amanhã às 10h") é a verdade que
// o lead leu; se o dia da semana ou o "amanhã/hoje" do rótulo não bate com a
// data gravada, a data é deslocada pro dia certo, mantendo o horário.

const DAY_MS = 24 * 60 * 60_000

const WEEKDAYS: Array<[RegExp, number]> = [
  [/\bdomingo\b/, 0],
  [/\bsegunda\b/, 1],
  [/\bterca\b/, 2],
  [/\bquarta\b/, 3],
  [/\bquinta\b/, 4],
  [/\bsexta\b/, 5],
  [/\bsabado\b/, 6],
]

/** O lead disse a semana ou a data de forma explícita ("próxima terça", "dia 15", "15/12"). */
const SEMANA_OU_DATA_EXPLICITA = /proxim|que vem|seguinte|\bdia\s*\d|\d{1,2}\s*\/\s*\d{1,2}/

function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

/** Ano/mês/dia e dia da semana (0=domingo) de um instante, no fuso dado. */
function localParts(d: Date, timeZone: string): { y: number; m: number; day: number; dow: number } {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  })
  const parts = Object.fromEntries(f.formatToParts(d).map((p) => [p.type, p.value]))
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return { y: +parts.year, m: +parts.month, day: +parts.day, dow: dowMap[parts.weekday] }
}

function dayNumber(p: { y: number; m: number; day: number }): number {
  return Math.round(Date.UTC(p.y, p.m - 1, p.day) / DAY_MS)
}

export function reconcileMeetingAt(
  meetingAtIso: string | null | undefined,
  label: string | null | undefined,
  now: Date,
  timeZone: string,
): string | null {
  if (!meetingAtIso) return meetingAtIso ?? null
  const at = new Date(meetingAtIso)
  if (Number.isNaN(at.getTime()) || !label) return meetingAtIso
  const text = norm(label)
  const meet = localParts(at, timeZone)
  const today = localParts(now, timeZone)
  const diffToday = dayNumber(meet) - dayNumber(today)

  let shiftDays = 0
  if (/\bdepois de amanha\b/.test(text)) {
    shiftDays = 2 - diffToday
  } else if (/\bamanha\b/.test(text)) {
    shiftDays = 1 - diffToday
  } else if (/\bhoje\b/.test(text)) {
    shiftDays = 0 - diffToday
  } else {
    const hits = WEEKDAYS.filter(([re]) => re.test(text))
    if (hits.length === 1) {
      const target = hits[0][1]
      if (!SEMANA_OU_DATA_EXPLICITA.test(text)) {
        // Só o dia da semana ("Terça às 10h"): o lead quer a PRÓXIMA terça, a
        // mais perto de hoje. Bug real (03/12/2026, quinta): o modelo gravou
        // terça 15/12 em vez de 08/12 (dia da semana certo, semana errada).
        const aFrente = (target - today.dow + 7) % 7 || 7 // 1..7 dias a partir de hoje
        shiftDays = aFrente - diffToday
      } else {
        // "terça que vem", "próxima terça", "dia 15", "15/12": respeita a semana/data
        // que o modelo escolheu e só conserta o dia da semana trocado.
        // desvio mínimo (-3..+3) até o dia da semana pedido, perto da data do modelo
        let delta = ((target - meet.dow + 7 + 3) % 7) - 3
        // nunca no passado: se cair antes de hoje, vai pra semana seguinte
        if (diffToday + delta < 0) delta += 7
        shiftDays = delta
      }
    }
  }
  if (shiftDays === 0) return meetingAtIso
  return new Date(at.getTime() + shiftDays * DAY_MS).toISOString()
}
