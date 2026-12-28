import { index, normalize, type Show } from '../../src/data/model.ts'
import { continuation, type FollowUp } from '../../src/data/continuation.ts'
import { indexedRelease, localReleases, searchHits, searchIntent, searchSeries, titleForms } from '../../src/data/search.ts'
import type { Turn } from '../ask-api.ts'
import { publicCatalog } from '../hosting.ts'
import { metadata } from '../metadata.ts'
import { compilation, seriesFor, type Lookup, type Series } from './series.ts'
import { matches, project, recommend, retrieve, type Candidate, type Query } from './retrieve.ts'

type Episode = { ep?: number; sort: number; airdate?: string }
type Schedule = { latest?: string; next?: string }
type Context = { rows: Candidate[]; offline: boolean; subject?: string; schedule?: Schedule; ambiguous?: boolean; series?: Series; missingSeason?: number; followUp?: FollowUp }
export function today() {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}
export function scheduleOf(episodes: Episode[], day: string): Schedule {
  const dates = episodes.filter(e => e.airdate && /^\d{4}-\d{2}-\d{2}$/.test(e.airdate) &&
    Number.isFinite(e.ep ?? e.sort)).sort((a, b) => a.airdate!.localeCompare(b.airdate!))
  const label = (e?: Episode) => e ? '第 ' + (e.ep ?? e.sort) + ' 集 · ' + e.airdate : undefined
  return {
    latest: label(dates.findLast(e => e.airdate! <= day)),
    next: label(dates.find(e => e.airdate! > day)),
  }
}
function row(s: Show, n: number): Candidate {
  const show = project(s)
  return { show, source: show, evidence: 'E' + n }
}

// Answer the common follow-up from real, already aired indexed entries.
// An unnumbered branch, future date or uncertain reference needs a fresh lookup.
export function indexedContinuation(query: Query, history: Turn[], signal: AbortSignal): Context | undefined {
  signal.throwIfAborted()
  const previous = history.findLast(t => t.items.length)?.items
  const id = query.title ? searchIntent(query.title).id : previous?.find(s => s.id === query.subjectId)?.id
  const ref = id && indexedRelease(id)
  if (!ref || !['TV', 'WEB'].includes(ref.kind) || compilation(ref)) return
  const intent = parentOf(ref) ?? searchIntent(ref.title)
  if (!intent.id) return
  const entries = searchSeries(searchHits(localReleases(intent), intent, 'match'), intent)
    .filter(e => !e.format && !compilation(e.show))
  const selected = entries.find(e => query.season ? e.season === query.season : e.show.id === ref.id)
  if (!selected?.season || !selected.show.date) return
  const next = entries.filter(e => e.season === selected.season + 1)
  const first = next[0]?.show
  if (!first?.date || first.date > today() || first.date <= selected.show.date) return
  const facts = continuation(selected.show, entries, [first])
  return { subject: selected.show.title, followUp: facts, rows: [row(first, 1)], offline: false }
}

function parentOf(subject: Show) {
  for (const name of [subject.title, ...titleForms(subject.id)]) {
    const marker = /第\s*[\d一二三四五六七八九十]+\s*[季期]/.exec(name)
    if (!marker) continue
    const intent = searchIntent(name.slice(0, marker.index).trim())
    if (intent.id && intent.id !== subject.id) return intent
  }
}

export async function contextFor(query: Query, history: Turn[], signal: AbortSignal, load = publicCatalog, overview = false, lookup?: Lookup): Promise<Context> {
  const empty = { rows: [], offline: false }
  if (query.intent === 'chat') return empty
  const search = !query.intent || query.intent === 'search'
  const previous = history.findLast(turn => turn.items.length)?.items ?? []
  const reference = previous.find(item => item.id === query.subjectId) ??
    (query.title ? previous.find(item => normalize(item.title) === normalize(query.title!)) :
      previous.length === 1 ? previous[0] : undefined)
  const seen = new Set(history.flatMap(turn => turn.items.map(item => item.id)))
  if (search && !overview && !query.title && !query.season) return retrieve(query, signal, load, seen)
  const anchor = query.intent === 'similar'
    ? { title: query.title, season: query.season, tags: [], clues: [], related: [] } : query
  if (!reference && !query.title && previous.length > 1) return { ...empty, ambiguous: true }
  const fetchPublic: typeof load = (url, init) => load(url, {
    ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
  })
  const detail = async (id: number) => {
    const s = await metadata('detail', { id }, {}, fetchPublic) as Show
    if (s.id !== id || !s.title) throw Error('unexpected subject')
    return s
  }
  let current: Context = empty
  try {
    // Rebuild facts from the catalogue, never from a title, URL or date supplied by chat history.
    let prior: Show | undefined = reference && !query.title ? index.get(reference.id) : undefined
    if (reference && !query.title && !prior) {
      if (query.intent === 'sequel') prior = indexedRelease(reference.id)
      prior ??= await detail(reference.id)
    }
    const title = query.title || prior?.title
    const series = lookup ? lookup.series : title && (overview || search || query.season ||
        ((query.intent === 'discuss' || query.intent === 'sequel') && query.title))
      ? await seriesFor(title, signal, load) : undefined
    if (series) {
      const targets = query.season ? series.main.filter(entry => entry.season === query.season)
        : [series.main.find(entry => entry.show.id === prior?.id) ?? series.main[0]]
      const rows = targets.filter(entry => matches(entry.show, anchor)).slice(0, 5)
        .map(({ show, season }, i) => ({ ...row(show, i + 1), season: season || undefined }))
      current = { rows, offline: series.partial, series }
      if (!targets.length) return { ...current, missingSeason: query.season }
      if (search || overview || query.intent === 'discuss') return current
    } else if (lookup?.candidates.length && !query.season) {
      const matchesQuery = lookup.candidates.filter(s => matches(s, query))
      // Include the original show in the five verifiable cards even if the
      // tag search ranked newer releases ahead of it.
      const key = normalize(title ?? '')
      const first = matchesQuery.find(s => s.kind === 'TV' && normalize(s.title).endsWith(key) && index.has(s.id))
      const cards = first ? [first, ...matchesQuery.filter(s => s.id !== first.id)] : matchesQuery
      return { rows: cards.slice(0, 5).map((s, i) => row(s, i + 1)), offline: false }
    } else if (prior && !query.season) {
      current = { rows: [row(prior, 1)], offline: false }
    } else if (search) {
      return retrieve(query, signal, load)
    } else {
      current = await retrieve(anchor, signal, load)
    }
    const subject = current.rows[0]?.show
    if (!subject || query.intent === 'discuss') return current
    current = { ...current, subject: subject.title, rows: [current.rows[0]] }
    if (query.intent === 'similar') {
      seen.add(subject.id)
      const result = await recommend(query, signal, load, seen, subject)
      return { ...result, subject: subject.title, offline: current.offline || result.offline }
    } else if (query.intent === 'sequel') {
      let incomplete = false
      let linked: Show[] = []
      try {
        const relations = await metadata('relations', { id: subject.id }, {}, fetchPublic) as (Show & { relation: string })[]
        const ids = new Set(relations.filter(s => s.relation === '续集' && s.id !== subject.id).map(s => s.id))
        const results = await Promise.allSettled([...ids].slice(0, 3).map(detail))
        for (const result of results) {
          if (result.status === 'rejected') { incomplete = true; continue }
          const s = result.value
          if (['TV', 'WEB'].includes(s.kind) && !compilation(s)) linked.push(s)
        }
      } catch {
        incomplete = true
      }
      signal.throwIfAborted()
      // Recover the parent even when the previous answer selected a named
      // season or the detail endpoint is down. Never trust history text.
      const parent = parentOf(subject)
      const family = series ?? (!linked.length ? await seriesFor(parent?.keyword ?? subject.title, signal, load) : undefined)
      const entries = family?.main ?? []
      const anchor = entries.find(e => e.show.id === subject.id)?.show ?? subject
      const facts = continuation(anchor, entries, linked)
      if (!linked.length) linked = entries.filter(e => facts.next.some(s => s.id === e.show.id)).map(e => e.show)
      if (!facts.next.length && !facts.related.length && family?.related)
        facts.related = family.related.filter(s => s.id !== subject.id &&
          (!s.date || !anchor.date || s.date > anchor.date)).slice(0, 4)
      return {
        subject: subject.title, followUp: facts, rows: linked.map((s, i) => row(s, i + 1)),
        offline: incomplete || current.offline || !!family?.partial,
      }
    } else if (query.intent === 'airing') {
      const page = (offset: number) => metadata('episodes', { id: subject.id, type: 0, limit: 100, offset },
        {}, fetchPublic) as Promise<{ total: number; data: Episode[] }>
      const first = await page(0)
      const last = first.total > 100 ? await page(first.total - 100) : first
      current.schedule = scheduleOf(last.data, today())
    }
    return current
  } catch {
    signal.throwIfAborted()
    return { ...current, offline: true }
  }
}
