// Mescla o resumo de qualificação escrito pela IA com as anotações que o
// negócio já tem, em vez de sobrescrever.
//
// Bug real (02/12/2026): recordQualificationNotes trocava as notas inteiras
// pelo resumo da IA. Como o agente não via a ficha do formulário, o resumo
// dele apagou faturamento, verba, gargalo e o horário agendado de um lead
// do site. Agora: linhas "Campo: valor" do resumo atualizam o campo
// correspondente (ou entram no fim), e todo o resto da ficha é mantido.

function normKey(k: string): string {
  return k
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function splitField(line: string): { key: string; value: string } | null {
  const i = line.indexOf(':')
  if (i <= 0) return null
  return { key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() }
}

export function mergeLeadNotes(existing: string | null | undefined, incoming: string): string {
  const incomingLines = incoming
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const base = (existing ?? '').split('\n').map((l) => l.replace(/\s+$/, ''))
  const hasExisting = base.some((l) => l.trim())
  if (!hasExisting) return incomingLines.join('\n')

  const out = [...base]
  const indexByKey = new Map<string, number>()
  out.forEach((l, i) => {
    const f = splitField(l)
    if (f && !indexByKey.has(normKey(f.key))) indexByKey.set(normKey(f.key), i)
  })

  const appended: string[] = []
  for (const line of incomingLines) {
    const f = splitField(line)
    if (!f) {
      if (!out.some((l) => l.trim() === line) && !appended.includes(line)) appended.push(line)
      continue
    }
    if (!f.value) continue // campo vazio do resumo nunca apaga nada
    const idx = indexByKey.get(normKey(f.key))
    if (idx !== undefined) {
      out[idx] = `${f.key}: ${f.value}`
    } else if (!appended.includes(`${f.key}: ${f.value}`)) {
      appended.push(`${f.key}: ${f.value}`)
    }
  }
  return [...out.filter((_, i, a) => !(i === a.length - 1 && !a[i].trim())), ...appended].join('\n')
}
