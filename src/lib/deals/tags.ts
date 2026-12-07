// Lógica pura de etiquetas em negócios (sem Supabase) para ser testável.

export function diffTagIds(current: string[], next: string[]): { add: string[]; remove: string[] } {
  const cur = new Set(current)
  const nxt = new Set(next)
  return {
    add: [...nxt].filter((id) => !cur.has(id)),
    remove: [...cur].filter((id) => !nxt.has(id)),
  }
}

function normalize(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase()
}

export function resolveTagNames(
  names: unknown,
  accountTags: { id: string; name: string }[],
): { ids: string[]; unknown: string[] } {
  if (!Array.isArray(names)) return { ids: [], unknown: [] }
  const byName = new Map(accountTags.map((t) => [normalize(t.name), t.id]))
  const ids: string[] = []
  const unknown: string[] = []
  for (const raw of names) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const id = byName.get(normalize(raw))
    if (id) {
      if (!ids.includes(id)) ids.push(id)
    } else {
      unknown.push(raw.trim())
    }
  }
  return { ids, unknown }
}

export interface TagReportDeal {
  status: string | null
  value: number | null
  tags: { id: string; name: string }[]
}

export interface TagReportRow {
  tagId: string | null
  name: string | null
  total: number
  open: number
  won: number
  lost: number
  wonValue: number
}

export function aggregateByTag(deals: TagReportDeal[]): TagReportRow[] {
  const map = new Map<string, TagReportRow>()
  const bump = (tagId: string | null, name: string | null, d: TagReportDeal) => {
    const key = tagId ?? ''
    let row = map.get(key)
    if (!row) {
      row = { tagId, name, total: 0, open: 0, won: 0, lost: 0, wonValue: 0 }
      map.set(key, row)
    }
    row.total += 1
    if (d.status === 'won') {
      row.won += 1
      row.wonValue += d.value ?? 0
    } else if (d.status === 'lost') row.lost += 1
    else row.open += 1
  }
  for (const d of deals) {
    if (d.tags.length === 0) bump(null, null, d)
    else for (const t of d.tags) bump(t.id, t.name, d)
  }
  return [...map.values()].sort((a, b) => b.total - a.total)
}

export function filterDealsByTags<T extends { tags?: { id: string }[] }>(deals: T[], tagIds: string[]): T[] {
  if (tagIds.length === 0) return deals
  const wanted = new Set(tagIds)
  return deals.filter((d) => (d.tags ?? []).some((t) => wanted.has(t.id)))
}
