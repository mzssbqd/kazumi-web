import { index, normalize, shelf, type Show } from '../../src/data/model.ts'
import { firstSearchPage, indexedRelease, indexedTitles, searchHits, searchIntent, searchPageSize, searchSeries, titles, type SearchPage } from '../../src/data/search.ts'
import { release, type Release } from '../../src/data/continuation.ts'
import { publicCatalog } from '../hosting.ts'
import { cache, metadata } from '../metadata.ts'
import { indexedSeasons, project } from './retrieve.ts'

type Entry = { show: Show; season: number }
export type Series = { main: Entry[]; extras: Show[]; seasonCount: number; partial: boolean; related?: Release[] }
type Relation = Show & { relation: string }
const serial = (show: Show) => show.kind === 'TV' || show.kind === 'WEB'
export const compilation = (s: Show) => [s.title, s.original, ...(titles.get(s.id) ?? [])].some(t =>
  /总集篇|総集編|特[别別][編编][集辑輯]|特别篇|特別篇|特別編|回顾篇|\bRecap\b/i.test(t))
const valid = (s: Show) => Number.isSafeInteger(s.id) && s.id > 0 && !!s.title

// A shared title establishes a family, not a release order or direct link.
// Keep unnumbered arcs available to the conversation without counting them as seasons.
function relatedReleases(intent: ReturnType<typeof searchIntent>, shows: Show[], skip: Set<number>) {
  const rows = searchSeries(searchHits(shows, intent, 'match'), intent)
    .filter(e => !e.format).map(e => e.show)
  const result = new Map<number, Release>()
  const add = (s: Show) => {
    if (skip.has(s.id) || result.has(s.id) || compilation(s) ||
        /剧场版|劇場版|番外|外传|外傳|小剧场|短篇|广告|コラボ|×|\b(?:OVA|OAD|SP|PV|CM|Recap)\b/i.test(s.title)) return
    if (s.kind && !serial(s)) return
    result.set(s.id, release(s))
  }
  for (const show of rows) add(show)
  if (intent.id) {
    const catalog = new Map(shows.map(s => [s.id, s]))
    for (const { id } of indexedTitles(intent)) {
      const show = catalog.get(id) ?? indexedRelease(id)
      if (show) add(show)
    }
  }
  return [...result.values()].slice(0, 8)
}

type Preview = {
  ordinary: Show[]
  keyword: string
  candidates: Show[]
  total: number
  next?: Promise<Show[] | undefined>
  searchDeadline: AbortSignal
  timeout: AbortSignal
}

// Use the same title matching as ordinary search. Named arcs need a real sequel relationship.
// Never assign a season number to an unnumbered arc just because it aired later.
export async function seriesFor(title: string, signal: AbortSignal, load = publicCatalog,
  preview?: Preview): Promise<Series | undefined> {
  const intent = searchIntent(title)
  const numberedTitles = [...indexedSeasons(intent.keyword)]
  const local = indexedRelease(intent.id ?? -1)
  const timeout = preview?.timeout ?? AbortSignal.timeout(3200)
  let partial = false
  async function read<T>(action: string, args: Record<string, unknown>): Promise<T | undefined> {
    const deadline = preview && action === 'search' ? preview.searchDeadline : timeout
    const fetch = () => metadata(action, args, {}, (url, init) =>
      load(url, { ...init, signal: AbortSignal.any([signal, deadline]) }))
    try {
      return await (load === publicCatalog ? cache('series:' + action + JSON.stringify(args), fetch) : fetch()) as T
    } catch {
      // A parallel page may settle before the relation walk. Propagate
      // cancellation when joining both results in lookupSeries.
      if (!preview) signal.throwIfAborted()
      partial = true
    }
  }
  const query = { q: intent.keyword, sort: 'match', limit: preview ? searchPageSize : 60 }
  const firstPage = async () => {
    const deadline = AbortSignal.any([signal, preview?.searchDeadline ?? timeout])
    try {
      const first = await firstSearchPage(title, intent, deadline, async (q, pending) => {
        const args = { ...query, q }
        const fetch = () => metadata('search', args, {}, (url, init) =>
          load(url, { ...init, signal: AbortSignal.any([pending, deadline]) })) as Promise<SearchPage>
        return (load === publicCatalog ? cache('series:search' + JSON.stringify(args), fetch) : fetch()) as Promise<SearchPage>
      })
      query.q = first.keyword
      if (preview) preview.keyword = first.keyword
      return first.page
    } catch {
      signal.throwIfAborted()
      partial = true
    }
  }
  const found = await firstPage()
  const page = found?.items ?? []
  preview?.ordinary.push(...page.slice(0, searchPageSize).filter(valid))
  const byId = new Map(page.filter(valid).map(s => [s.id, s]))
  if (local) {
    const fresh = byId.get(local.id)
    byId.set(local.id, fresh ? { ...fresh, summary: local.summary, tags: [...new Set([...local.tags, ...fresh.tags])] } : local)
  }
  const hits = searchHits([...byId.values()], intent, 'match')
  if (preview) {
    preview.total = found?.total ?? 0
    preview.candidates.push(...hits.filter(h => h.matches).map(h => h.show))
    // The catalogue caps search pages at 20. Fetch one more page alongside
    // the relation walk only when most of the first page matched the title.
    if (found && found.total > searchPageSize && preview.candidates.length >= searchPageSize / 2)
      preview.next = read<{ items: Show[] }>('search', { ...query, offset: searchPageSize }).then(next =>
        next && searchHits(next.items.filter(valid), intent, 'match').filter(h => h.matches).map(h => h.show))
  }
  const root = hits.find(h => h.exact && h.show.id === intent.id) ??
    hits.find(h => h.exact && serial(h.show)) ?? hits.find(h => h.season === 1) ?? hits.find(h => h.exact)
  if (!root || !serial(root.show)) return

  const main = new Map<number, Entry>()
  const extras = new Map<number, Show>()
  const add = (show: Show, season: number) => {
    if (!main.has(show.id)) main.set(show.id, { show: project(show), season })
    extras.delete(show.id)
  }
  add(root.show, root.season)
  for (const hit of hits) {
    if (hit.matches && compilation(hit.show) && hit.show.id !== root.show.id) extras.set(hit.show.id, project(hit.show))
    else if (hit.season) add(hit.show, hit.season)
    else if (hit.matches && /^(剧场版|OVA|OAD|SP|特别篇|电影)$/.test(hit.show.kind))
      extras.set(hit.show.id, project(hit.show))
  }
  for (const { id, season } of numberedTitles) {
    if (main.has(id) || [...main.values()].some(m => m.season === season)) continue
    const show = byId.get(id) ?? indexedRelease(id)
    if (!show || !serial(show) || compilation(show)) continue
    // A part may be marketed as a new season under one of its aliases.
    if (searchHits([show], intent, 'match')[0]?.season !== season) continue
    if (!byId.has(id)) partial = true
    add(show, season)
  }

  const details = async (id: number) => {
    const show = await read<Show>('detail', { id })
    if (show && show.id === id && valid(show)) return show
  }
  const fill = async (entry: Entry) => {
    const show = await details(entry.show.id)
    if (show && serial(show)) entry.show = project(show)
  }
  const first = main.get(root.show.id)!
  const synopsis = first.show.summary ? undefined : fill(first)
  // Numbered series rarely need a crawl. Check the latest part for a sequel missing from search.
  const numbered = [...main.values()].filter(e => e.season).sort((a,b) => b.season - a.season)
  const queue = [...new Set([first.show.id, numbered[0]?.show.id ?? first.show.id])]
  const seen = new Set<number>()
  // Walk bounded TV/WEB links, including titles without numeric season markers.
  // Numbered seasons from the catalogue remain available even if the graph is incomplete.
  let detailBudget = 6
  while (queue.length && seen.size < 12 && !timeout.aborted) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const linked = await read<Relation[]>('relations', { id })
    if (!linked) break
    const adjacent = linked.filter(r => valid(r) && !seen.has(r.id) && !main.has(r.id) &&
      (r.relation === '续集' || (r.relation === '前传' && id === first.show.id)))
    await Promise.all(adjacent.slice(0, 4).map(async r => {
      let show = byId.get(r.id) ?? index.get(r.id)
      if (!show && !main.has(r.id) && detailBudget-- > 0) show = await details(r.id)
      if (show && serial(show) && !compilation(show)) {
        const part = searchHits([show], intent, 'match')[0]
        add(show, part.season)
      }
      else if (show && !main.has(r.id)) extras.set(r.id, project(show))
      if (main.has(r.id) && !seen.has(r.id)) queue.push(r.id)
    }))
    for (const r of linked) {
      if (!valid(r) || main.has(r.id) || !['番外篇', '外传', '总集篇', '特别篇'].includes(r.relation)) continue
      const show = byId.get(r.id) ?? r
      if (show.kind !== 'MV' && !/official music video/i.test(show.title)) extras.set(r.id, project(show))
    }
  }
  await synopsis
  signal.throwIfAborted()
  const entries = [...main.values()]
  if (!first.season && !entries.some(r => r.season === 1) && entries.some(r => r.season === 2))
    first.season = 1
  const byDate = (a: Show, b: Show) => (a.date || '9999').localeCompare(b.date || '9999') || a.id - b.id
  entries.sort((a, b) => (a.season && b.season ? a.season - b.season : 0) || byDate(a.show, b.show))
  for (const entry of entries) {
    if (entry.season) continue
    const parent = entries.find(r => r.season && entry.show.title.startsWith(r.show.title + ' ') &&
      /^(Part\.?\s*\d+|完结篇|完結編)/i.test(entry.show.title.slice(r.show.title.length).trim()))
    if (parent) entry.season = parent.season
  }
  const named = entries.some(e => e.season > 1 && !/第\s*[\d一二三四五六七八九十]+\s*[季期]|season/i.test(e.show.title))
  const seasonCount = !named && entries.every(r => r.season) ? new Set(entries.map(r => r.season)).size : 0
  const related = relatedReleases(intent, [...byId.values()], new Set([...main.keys(), ...extras.keys()]))
  return {
    main: entries, seasonCount, extras: [...extras.values()].sort(byDate),
    ...(related.length && { related }),
    partial: partial || queue.length > 0 || entries.some(r => !r.show.kind),
  }
}

function indexedFamily(prefix: string, minimum = 3) {
  let count = 0
  const key = prefix.toLowerCase()
  for (const names of titles.values())
    if (names.some(name => name.toLowerCase().startsWith(key)) && ++count >= minimum) return true
  return false
}

// A short franchise name also needs independent evidence in the public title index.
export function knownSeriesTitle(title: string) {
  const key = normalize(title)
  if (searchIntent(title).id) return true
  // A shared slash-delimited title (e.g. Fate/…) is stronger than a word prefix.
  if (/^[a-z0-9]{3,}$/i.test(title) && indexedFamily(key + '/')) return true
  const matches = shelf.filter(s => normalize(s.title).endsWith(key))
  return matches.length === 1 && indexedFamily(matches[0].title)
}

export const timelineBatchSize = 40
export type Lookup = {
  series?: Series
  candidates: Show[]
  ordinary: Show[]
  more?: (signal: AbortSignal) => AsyncGenerator<Show[]>
}

// Inline title searches can use a franchise tag for renamed works. Only the
// literal user title and the existing local alias index can initiate a lookup.
export async function lookupSeries(title: string, signal: AbortSignal, load = publicCatalog): Promise<Lookup> {
  const intent = searchIntent(title)
  // Allow slow first connections without extending the follow-up crawl.
  const known = intent.id && indexedTitles(intent).length >= 2
  const budget = known ? 1150 : 4500
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(budget)])
  const preview: Preview = {
    candidates: [], ordinary: [], keyword: intent.keyword, total: 0, searchDeadline: bounded, timeout: AbortSignal.timeout(Math.min(budget, 2400)),
  }
  const tag = title.trim()
  let tagTotal = 0
  const tagQuery = { q: '', sort: 'heat', tags: [tag], limit: searchPageSize }
  const key = normalize(tag)
  const stem = key.replace(/系列$/, '')
  const tagMatches = (s: Show) => valid(s) && (intent.id || (stem.length >= 2 && normalize(s.title).includes(stem)) ||
    s.tags.some(t => normalize(t) === key))
  const byTag = async () => {
    if (intent.season) return []
    // An exact match can still have sequels released under a different name.
    if (intent.id && !/系列$/.test(tag) && !indexedFamily(intent.keyword, 2)) return []
    const fetch = () => metadata('search', tagQuery, {}, (url, init) =>
      load(url, { ...init, signal: bounded })) as Promise<{ items: Show[] }>
    try {
      const page = await (load === publicCatalog ? cache('series:tag:' + tag, fetch) : fetch()) as { items: Show[]; total: number }
      tagTotal = page.total
      return page.items.filter(tagMatches)
    } catch {
      signal.throwIfAborted()
      return []
    }
  }
  const [series, tagged] = await Promise.all([
    seriesFor(title, signal, load, preview),
    byTag(),
  ])
  const second = await preview.next
  signal.throwIfAborted()
  const linked = series ? [...series.main.map(e => e.show), ...series.extras] : []
  // Crossover ads can be classified as TV or OVA by the catalogue.
  // Keep symbols that belong to the series name itself (e.g. SPY×FAMILY).
  const crossover = /×|\s+x\s+|(?<![a-z])vs(?![a-z])/i
  const namedWithCross = crossover.test(intent.keyword) || crossover.test(tag)
  const eligible = (rows: Show[]) => [...new Map(rows
    .filter(s => valid(s) && /^(TV|WEB|OVA|OAD|剧场版|电影|SP|特别篇)$/.test(s.kind))
    .filter(s => !/广告|廣告|\bCollab\b/i.test(s.title) && !s.tags.some(t => /^(广告|廣告|CM|联动|コラボ)$/i.test(t)) &&
      (namedWithCross || !crossover.test(s.title) || normalize(s.title) === normalize(intent.keyword)))
    .map(s => [s.id, project(s)])).values()]
  const entries = eligible([...linked, ...tagged, ...preview.candidates, ...(second ?? [])])
  // A timed-out prefetch leaves page two for the background reader.
  const titleOffset = searchPageSize * (second ? 2 : 1)
  const sources = [
    { query: { q: preview.keyword, sort: 'match', limit: searchPageSize }, offset: titleOffset, total: preview.total },
    { query: tagQuery, offset: searchPageSize, total: tagTotal },
  ].filter(s => s.offset < s.total)

  // Start after the first response. Interleave the title and tag indexes,
  // keeping overflow from the first lookup and never re-submitting an ID.
  async function* remaining(signal: AbortSignal) {
    const seen = new Set(entries.map(s => s.id))
    const pending = entries.slice(timelineBatchSize)
    let failed = false
    while (sources.length || pending.length) {
      signal.throwIfAborted()
      if (pending.length >= timelineBatchSize || !sources.length) {
        yield pending.splice(0, timelineBatchSize)
        continue
      }
      const source = sources.shift()!
      const args = { ...source.query, offset: source.offset }
      const fetch = () => metadata('search', args, {}, (url, init) =>
        load(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) }))
      try {
        const page = await (load === publicCatalog ? cache('series:search' + JSON.stringify(args), fetch) : fetch()) as { items: Show[] }
        signal.throwIfAborted()
        const matches = source.query === tagQuery ? page.items.filter(tagMatches)
          : searchHits(page.items.filter(valid), intent, 'match').filter(h => h.matches).map(h => h.show)
        for (const show of eligible(matches)) {
          if (seen.has(show.id)) continue
          seen.add(show.id)
          pending.push(show)
        }
        source.offset += searchPageSize
        if (page.items.length && source.offset < source.total) sources.push(source)
      } catch {
        signal.throwIfAborted()
        failed = true
      }
      // Publish sparse pages too, without waiting to fill a whole batch.
      yield pending.splice(0, timelineBatchSize)
    }
    if (failed) throw Error('incomplete catalogue')
  }
  return {
    series, candidates: entries.slice(0, timelineBatchSize), ordinary: preview.ordinary,
    more: entries.length > timelineBatchSize || sources.length ? remaining : undefined,
  }
}

export function timelineChoices(title: string, lookup: Lookup) {
  const { candidates } = lookup
  if (candidates.length < 2) return []
  const intent = searchIntent(title)
  const ordinary = searchSeries(searchHits(lookup.ordinary, intent, 'match'), intent)
  // No extra model work when ordinary search already groups the whole set.
  const grouped = new Set(ordinary.map(e => e.show.id))
  if (candidates.every(s => grouped.has(s.id))) return []
  return candidates
}
