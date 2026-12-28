import { catalog } from './catalog.ts'
import { index, normalize, shelf, type Show } from './model.ts'
import { chineseNumber } from '../player/episode.ts'
import releases from './releases.json' with { type: 'json' }

export const searchPageSize = 20

// Compact multilingual index shared by ordinary search and the AI worker.
// Keep names, formats and scheduled broadcasts distinct from live ratings,
// episode counts, availability and verified sequel relations.
export const titles = new Map<number, string[]>()
const broadcast = new Map<number, { date: string; kind: string }>()
for (const [id, date, kind, ...names] of releases as [number, string, string, ...string[]][]) {
  titles.set(id, names)
  broadcast.set(id, { date, kind })
}

export function indexedRelease(id: number): Show | undefined {
  const known = index.get(id)
  if (known) return known
  const entry = broadcast.get(id)
  const names = titles.get(id)
  const explicit = names?.find(t => partMarker.test(t) && marker.test(t))
  const translated = /\b\d+(?:st|nd|rd|th) season\b/i.test(names?.[0] ?? '') && names?.find(t => marker.test(t))
  const title = explicit ?? names?.find(t => partMarker.test(t)) ?? (translated || names?.[0])
  if (!entry || !title) return
  return { id, title, ...entry, original: '', tags: [], cover: '', eps: 0 }
}
const aliases = new Map<string, Set<number>>()
function add(name: string, id: number) {
  const key = normalize(name)
  if (key.length < 2) return
  if (!aliases.has(key)) aliases.set(key, new Set())
  aliases.get(key)!.add(id)
}
for (const [id, names] of titles) for (const name of names) add(name, id)
for (const [i, show] of shelf.entries()) {
  add(show.title, show.id)
  add(show.original, show.id)
  const item = catalog[i]
  // Keep English phrases intact. Single common words like "the" are not aliases.
  for (const name of item.alias.match(/[a-z0-9@!-]+(?: +[a-z0-9@!-]+)*|[^\sA-Za-z0-9]+/gi) ?? [])
    add(name, show.id)
}

const marker = /第\s*([0-9一二三四五六七八九十两兩]+)\s*[季期]|(?<![a-z])(?:s|season)\s*(\d{1,2})(?!\d)/i
function splitSeason(title: string, query = false) {
  const text = title.normalize('NFKC').trim()
  const m = marker.exec(text)
  if (/^\d+$/.test(text)) return { base: text, season: 0 }
  if (query && !m && !aliases.has(normalize(text))) {
    const suffix = /^(.{2,}?)\s*([1-9])$/.exec(text)
    if (suffix) {
      const key = normalize(suffix[1])
      if (aliases.get(key)?.size === 1 || (!aliases.has(key) && completeTitle(key)))
        return { base: suffix[1].trim(), season: Number(suffix[2]) }
    }
  }
  if (query && m && !/^[)\s]*$/.test(text.slice(m.index + m[0].length)))
    return { base: text, season: 0 }
  const base = m && text.slice(0, m.index).replace(/[\s(·:「-]+$/, '')
  if (!m || !base) return { base: text, season: 0 }
  return { base, season: chineseNumber(m[1] || m[2]) }
}
function primary(id: number) {
  return index.get(id)?.title || titles.get(id)?.[0]
}

// A partial title may have one omission between two real phrases. Never
// stitch isolated characters together or use edit distance to change a title.
function containsTitle(name: string, key: string) {
  if (name.includes(key)) return true
  if (key.length < 4 || key.length > 40 || name.length <= key.length ||
      !name.includes(key.slice(0, 2)) || !/[\p{Script=Han}\p{Script=Katakana}]/u.test(key)) return false
  for (let i = 2; i <= key.length - 2; i++) {
    const head = key.slice(0, i)
    for (let pos = name.indexOf(head); pos >= 0; pos = name.indexOf(head, pos + 1)) {
      const start = pos + i
      const next = name.indexOf(key.slice(i), start)
      if (next > start && next - start <= Math.min(key.length, 6)) return true
    }
  }
  return false
}

export function titleForms(id: number) {
  const local = index.get(id)
  return [...new Set([...(local ? [local.title, local.original] : []), ...(titles.get(id) ?? [])].filter(Boolean))]
}

// Require a boundary after the base name. A shared first word alone is
// insufficient evidence for grouping two different series.
function familyTest(id: number) {
  const keys = titleForms(id).map(normalize).filter(s => s.length >= 2 &&
    (aliases.get(s)?.size === 1 || s === normalize(primary(id)!) || s === normalize(index.get(id)?.original ?? '')))
  return (name: string) => {
    const label = name.normalize('NFKC').toLowerCase().trim().replace(/^(?:剧场版|劇場版|电影版|[续続]\s+)\s*/, '')
    const parts = label.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    const key = parts.join('')
    return keys.some(root => {
      if (!key.includes(root)) return false
      if (root === key || (key.startsWith(root) &&
        /^(?:第|剧场版|劇場版|外传|外傳|ova|oad|s\d)/.test(key.slice(root.length)))) return true
      for (let i = 0; i < parts.length; i++) {
        let fragment = ''
        for (let j = i; j < parts.length && fragment.length < root.length; j++) fragment += parts[j]
        if (fragment === root && (!i || root.length >= 4)) return true
      }
      return false
    })
  }
}

// Some translations insert a possessive 的. Try the compact spelling
// only for long phrases with an interior particle and a unique family.
function compactSpelling(key: string) {
  return key.length >= 6 ? key.replace(/(\p{Script=Han})的(?=\p{Script=Han})/u, '$1') : key
}

function completeTitle(key: string) {
  if (key.length < 4 || key.length > 40 || !/\p{L}/u.test(key)) return
  const candidates = new Set<number>()
  for (const [name, ids] of aliases) {
    if (!containsTitle(name, key)) continue
    for (const id of ids) candidates.add(id)
    if (candidates.size > 40) return
  }
  // Resolve only when one real base title explains every matching ID.
  // Generic terms, conflicting translations and unrelated suffixes stay literal.
  let match: number | undefined
  for (const id of candidates) {
    const name = primary(id)
    if (!name || splitSeason(name).season || /^(剧场版|劇場版|电影版|[续続]\s+)/.test(name)) continue
    const forms = titleForms(id)
    if (!forms.some(t => {
      const n = normalize(t)
      return containsTitle(n, key) && (candidates.size > 1 || (key.length >= 5 && key.length * 2 >= n.length))
    })) continue
    const same = familyTest(id)
    if (![...candidates].every(other => id === other || titleForms(other).some(same))) continue
    if (match) return
    match = id
  }
  return match
}

// A typo is a suggestion only. Never silently substitute an approximate title.
function suggestion(key: string) {
  if (key.length < 4 || key.length > 40) return
  const hits = new Set<string>()
  for (const [name, ids] of aliases) {
    if (name.length !== key.length) continue
    let errors = 0
    for (let i = 0; i < key.length && errors < 2; i++) if (key[i] !== name[i]) errors++
    if (errors !== 1) continue
    for (const id of ids) {
      const title = primary(id)
      if (title) hits.add(title)
    }
    if (hits.size > 1) return
  }
  return hits.values().next().value
}

export function searchIntent(term: string) {
  const { base, season } = splitSeason(term, true)
  const key = normalize(base)
  const ids = aliases.get(key)
  // Several adaptations can have identical titles. A known TV title can
  // anchor the timeline without hiding another adaptation or overriding a
  // genuinely ambiguous nickname. Leading math symbols may distinguish titles.
  const anchor = ids && [...ids].filter(id => {
    const show = index.get(id)
    return show && [show.title, show.original].some(t => normalize(t) === key)
  })
  const single = ids?.size === 1 ? ids.values().next().value : undefined
  // With no shelf, an OVA or movie can share the exact name of the TV
  // adaptation. Only choose the TV anchor when the title itself agrees.
  const variants = ids && !single ? [...ids] : []
  const sameTitle = new Set(variants.map(id => normalize(primary(id)!))).size === 1
  const tv = sameTitle ? variants.filter(id => broadcast.get(id)?.kind === 'TV') : []
  const exact = anchor?.length === 1 ? anchor[0] : single ?? (tv.length === 1 ? tv[0] : undefined)
  const symbol = exact && primary(exact)?.match(/^\p{Sm}/u)?.[0]
  const guess = !ids ? suggestion(key) : undefined
  const compact = compactSpelling(key)
  const completion = !ids && !guess && !/[?？]/.test(base)
    ? completeTitle(key) ?? (compact !== key ? completeTitle(compact) : undefined) : undefined
  const id = symbol && !base.startsWith(symbol) && key.length <= 3 ? undefined : exact ?? completion
  const keyword = (!/^\d+$/.test(base) && id && primary(id)) || base
  // The catalogue can return the user's spelling under a different release ID.
  return { keyword, aliasKey: keyword !== base ? key : undefined, season, id, suggestion: guess, fragment: completion ? key : undefined }
}

type Intent = ReturnType<typeof searchIntent>
export type SearchPage = { total: number; items: Show[] }
type TitleResult = { keyword: string; page: SearchPage }
type Attempt = TitleResult | { error: unknown }

// Expanding an alias improves most searches. If the catalogue stalls, give
// the original spelling a chance without making every search cost two calls.
// Only the winning page supplies the keyword for subsequent pagination.
export async function firstSearchPage(
  term: string, intent: Intent, signal: AbortSignal,
  load: (keyword: string, signal: AbortSignal) => Promise<SearchPage>,
): Promise<TitleResult> {
  const { keyword } = intent
  signal.throwIfAborted()
  // When the exact title itself stalls, a verified alternate spelling can
  // still reach the same record. Never use a model suggestion for this.
  const alternate = term !== keyword ? term : intent.id && titleForms(intent.id).find(t =>
    normalize(t) !== normalize(keyword) && aliases.get(normalize(t))?.size === 1)
  if (!term || !alternate) return { keyword, page: await load(keyword, signal) }
  const pending = new AbortController()
  const stop = () => pending.abort()
  signal.addEventListener('abort', stop, { once: true })
  async function read(q: string): Promise<Attempt> {
    try {
      return { keyword: q, page: await load(q, pending.signal) }
    } catch (error) {
      return { error }
    }
  }
  function matches(r: TitleResult) {
    return searchHits(r.page.items, intent, 'match').some(h => h.matches)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const primary = read(keyword)
    const slow = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1200) })
    const early = await Promise.race([primary, slow])
    signal.throwIfAborted()
    if (early && 'page' in early && matches(early)) return early
    if (early && 'error' in early) {
      const err = early.error as { status?: number; message?: string } | undefined
      // Do not duplicate a rejected request or a rate-limited upstream call.
      if ((err?.status && err.status < 500) || /\b429\b/.test(err?.message ?? '')) throw early.error
    }
    const original = read(alternate)
    if (!early) {
      const first = await Promise.race([primary, original])
      if ('page' in first && matches(first)) return first
    }
    const [a, b] = await Promise.all([primary, original])
    signal.throwIfAborted()
    if ('page' in a && matches(a)) return a
    if ('page' in b && b.page.items.length) return b
    if ('page' in a) return a
    if ('page' in b) return b
    throw a.error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    stop()
  }
}

// Reuse normalized keys for the scan. Only inspect original punctuation for
// the short list of candidate IDs. Keep airing order stable across platforms.
export function indexedTitles(intent: Intent) {
  const key = normalize(intent.keyword)
  if (key.length < 2 || /^\d+$/.test(key) && !intent.id) return []
  const same = intent.id ? familyTest(intent.id) : undefined
  const roots = intent.id ? titleForms(intent.id).map(normalize).filter(n => n.length >= 2) : []
  const ids = new Set<number>()
  if (intent.id) ids.add(intent.id)
  for (const [name, subjects] of aliases) {
    if (same ? !roots.some(root => name.includes(root)) : !containsTitle(name, key)) continue
    for (const id of subjects) {
      if (ids.has(id)) continue
      if (same && !titleForms(id).some(same)) continue
      ids.add(id)
      if (ids.size >= 40) break
    }
    if (ids.size >= 40) break
  }
  return [...ids].map(id => ({ id, title: primary(id)! }))
}

export function localReleases(intent: Intent) {
  return indexedTitles(intent).flatMap(row => indexedRelease(row.id) ?? [])
}

type Hit = { show: Show; season: number; exact: boolean; matches: boolean }
const serial = (s: Show) => s.kind === 'TV' || s.kind === 'WEB'
const special = /总集篇|総集編|[编編]集版|剪辑版|特别篇|特別篇|番外|短篇|特典|外传|外傳|小剧场|迷你剧场|特辑|纪念动画|特别映像|\b(?:OVA|OAD|SP|Recap)\b/i
const extra = (s: Show) => special.test(s.title) || s.tags.some(t => special.test(t))
const partMarker = /第\s*[\d一二三四五六七八九十]+\s*部分|[前后後]半部分|\bpart\.?\s*\d+/i

function classify(show: Show, intent: Intent, same?: (title: string) => boolean): Hit {
  const key = normalize(intent.keyword)
  if (!key) return { show, exact: false, matches: false, season: 0 }
  const names = [show.title, show.original, ...(titles.get(show.id) ?? []), ...(show.aliases ?? [])]
  const exact = intent.id === show.id || String(show.id) === intent.keyword || names.some(t => {
    const title = normalize(t)
    if (/^\p{Sm}/u.test(t) && !intent.keyword.startsWith(t[0])) return false
    return title === key || title === intent.aliasKey
  })
  const words = intent.keyword.split(/\s+/).map(normalize).filter(Boolean)
  const matches = exact || (same && names.some(same)) || names.some(t => {
    const title = normalize(t)
    return containsTitle(title, key) || (!!intent.fragment && containsTitle(title, intent.fragment)) ||
      (words.length > 1 && words.every(word => title.includes(word)))
  })
  let season = 0
  if (matches && key.length >= 2 && serial(show) && !extra(show)) {
    // A split cour can be marketed as a new season under a streaming alias.
    if (partMarker.test(show.title) && !marker.test(show.title)) return { show, exact, matches, season }
    for (const name of names) {
      const part = splitSeason(name)
      if (!part.season) continue
      const stem = normalize(part.base)
      // A translated subtitle can sit between the series title and its season number.
      if (stem === key || normalize(part.base.split('~')[0]) === key ||
        (intent.id && (aliases.get(stem)?.has(intent.id) || compactSpelling(stem) === compactSpelling(key)))) {
        season = part.season
        break
      }
    }
  }
  return { show, exact, matches, season }
}

export function searchHits(items: Show[], intent: Intent, sort: string) {
  const same = intent.id ? familyTest(intent.id) : undefined
  const rows = [...new Map(items.map(s => [s.id, s])).values()].map(s => classify(s, intent, same))
  // Only infer a first season when a matching numbered sequel exists.
  if (!rows.some(r => r.season === 1) && rows.some(r => r.season === 2)) {
    const candidates = rows.filter(r => r.matches && !r.season && serial(r.show) && !extra(r.show)
      && !partMarker.test(r.show.title)).sort(byDate)
    const key = normalize(intent.keyword)
    const first = candidates.find(r => r.exact) ?? candidates.find(r => normalize(stem(r.show.title)) === key)
    if (first) first.season = 1
  }
  function relevance(r: Hit) {
    if (intent.season && r.season === intent.season) return 0
    if (r.exact) return 1
    if (r.season) return 2
    if (r.matches) return 3
    return 4
  }
  if (sort === 'match') rows.sort((a, b) => relevance(a) - relevance(b) || a.season - b.season)
  if (sort === 'new' || sort === 'old') rows.sort((a, b) => {
    const x = a.show.date, y = b.show.date
    if (!x || !y) return Number(!x) - Number(!y)
    return (sort === 'new' ? -1 : 1) * x.localeCompare(y)
  })
  return rows
}

export type SeriesEntry = { show: Show; season: number; label: string; format: string }
const byDate = (a: { show: Show }, b: { show: Show }) =>
  (a.show.date || '9999').localeCompare(b.show.date || '9999') || a.show.id - b.show.id

function stem(title: string) {
  return splitSeason(title).base.split(/[~～]/)[0].replace(/[!?！？\s]+$/, '')
}

// A short query needs evidence in the results: an actual base title and a
// matching family. Don't turn a generic word shared by several shows into a series.
function seriesRoot(hits: Hit[], intent: Intent) {
  const key = normalize(intent.keyword)
  if (key.length < 2 || (/^\d+$/.test(key) && !intent.id)) return
  const matches = hits.filter(h => h.matches)
  const shows = matches.filter(h => serial(h.show) && !extra(h.show)).sort(byDate)
  const exact = shows.find(h => h.show.id === intent.id) ?? shows.find(h => h.exact)
  if (exact) return stem(exact.show.title)
  const numbered = shows.find(h => h.season)
  if (numbered) return intent.keyword
  if (key.length < 3) return
  // Movie collections and named arcs can have a shared prefix without a standalone title.
  const prefixes = matches.filter(h => {
    const prefix = h.show.title.split(/[：:/之]/, 1)[0]
    return prefix !== h.show.title && normalize(prefix) === key
  })
  if (prefixes.length >= 3 && prefixes.length > matches.length / 2) return intent.keyword
  const titles = shows.map(h => stem(h.show.title))
  // A shorter, unrelated title can precede a whole run of numbered sequels.
  // Count identical series stems before accepting looser prefix evidence.
  const counts = new Map<string, number>()
  for (const title of titles) counts.set(normalize(title), (counts.get(normalize(title)) ?? 0) + 1)
  const dominant = titles.find(t => counts.get(normalize(t))! > Math.max(1, titles.length / 2))
  if (dominant) return dominant
  const root = titles.sort((a, b) => a.length - b.length)[0]
  if (!root) return
  const family = titles.filter(t => normalize(t).startsWith(normalize(root)))
  if (family.length >= 2 && family.length > titles.length / 2) return root
}

function titlePattern(base: string) {
  // Match across punctuation changes, keeping the original subtitle for display.
  const letters = [...normalize(base)].join(String.raw`[^\p{L}\p{N}]*`)
  return new RegExp(String.raw`(^|[^\p{L}\p{N}]|剧场版|劇場版|电影|总集篇)${letters}`, 'iu')
}

function subtitle(title: string, pattern: RegExp, corroborated: boolean) {
  const text = title.normalize('NFKC')
  const match = pattern.exec(text)
  if (!match) return
  const suffix = text.slice(match.index + match[0].length)
  if (!corroborated && /^[\p{L}\p{N}]/u.test(suffix) &&
    !/^(?:第|之|剧场版|劇場版|大?电影|外传|特别篇|总集篇|OVA|OAD|SP|[A-Z\d]+(?:[^\p{L}\p{N}]|$)|[改超]$)/u.test(suffix)) return
  const prefix = text.slice(0, match.index) + match[1]
  return (prefix + ' ' + suffix).replace(/剧场版|劇場版|大?电影|[《『]\s*[》』]/g, '')
    .replace(/^[\s·:\/之～~!?.'°\-]+|[\s~\-]+$/g, '').replace(/\s+/g, ' ')
}

function entryLabel(show: Show, season: number, name: string) {
  const number = '第 ' + season + ' 季'
  const part = show.title.match(partMarker)?.[0]
  if (season && /[~～].+[~～]/.test(show.title)) return number + (part ? ' ' + part : '')
  if (!season && part && /[~～]/.test(name)) return part
  if (!season && !normalize(name)) return serial(show) ? '本篇' : show.kind
  if (season) {
    const variant = name.replace(marker, '').trim()
    if (part) return number + ' ' + part
    if (!normalize(variant) || /^[一二三四五六七八九十叁肆伍陆柒参续S]+$/.test(variant)) return number
    if (marker.test(name) && /^\d+-\d+集$/.test(variant)) return number + ' ' + variant
    if (marker.test(name) && marker.exec(name)?.index === 0) return variant
  }
  return name || (serial(show) ? '本篇' : show.kind)
}

export function searchSeries(hits: Hit[], intent: Intent): SeriesEntry[] {
  const root = seriesRoot(hits, intent)
  if (!root || normalize(root).length < 2) return []
  const key = normalize(root)
  const pattern = titlePattern(root)
  const family = key === normalize(intent.keyword)
    ? hits : searchHits(hits.map(h => h.show), searchIntent(root), 'match')
  const base = family.find(h => serial(h.show) && normalize(h.show.title) === key)
  const originalKey = base && normalize(base.show.original)
  const tagged = new Set(family.filter(h => h.matches).flatMap(h => h.show.tags))
  const hasTV = family.some(h => h.matches && h.show.kind === 'TV')
  const entries: SeriesEntry[] = []
  for (const { show, season } of [...family].sort(byDate)) {
    const movie = /^(剧场版|电影)$/.test(show.kind)
    if (!serial(show) && !movie && !/^(OVA|OAD|SP|特别篇)$/.test(show.kind)) continue
    // Some translations join the sequel subtitle directly to the series title.
    const corroborated = !!originalKey && originalKey !== key &&
      normalize(show.original.replace(/^劇場版/, '')).startsWith(originalKey)
    const name = subtitle(show.title, pattern, corroborated)
    const taggedTitle = tagged.has(show.title) && normalize(show.title).endsWith(key)
    if (name === undefined && !season && !taggedTitle) continue
    const short = hasTV && show.tags.includes('泡面番')
    const format = movie ? '剧场版' : serial(show) && !extra(show) && !short ? '' : show.kind
    const label = entryLabel(show, season, name ?? (season ? '' : show.title))
    entries.push({ show, season, label, format })
  }
  return entries.length >= 2 ? entries : []
}

// Preserve ordinary matches and their season evidence. AI may add verified
// catalogue entries, but never supplies labels, season numbers or dates.
export function extendSeries(family: SeriesEntry[], hits: Hit[], intent: Intent, timeline?: Show[]) {
  if (!timeline?.length) return family
  const existing = new Map(hits.map(h => [h.show.id, h.show]))
  const rows = new Map(family.map(e => [e.show.id, e]))
  const pattern = titlePattern(intent.keyword)
  for (const candidate of timeline) {
    if (rows.has(candidate.id)) continue
    const show = existing.get(candidate.id) ?? candidate
    const { season } = classify(show, intent)
    const name = subtitle(show.title, pattern, true) || show.title
    const label = entryLabel(show, season, name)
    const format = serial(show) && !extra(show) ? '' : show.kind
    rows.set(show.id, { show, label, season, format })
  }
  if (rows.size === family.length) return family
  return [...rows.values()].sort(byDate)
}
