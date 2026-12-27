import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Clapperboard, Disc3, Play, Search, Star } from 'lucide-react'
import { localSearch, normalize, type Show } from '../data/model.ts'
import { useView } from '../data/navigation.ts'
import { useData } from '../data/request.ts'
import { extendSeries, searchHits, searchIntent, searchPageSize as limit, searchSeries, type SeriesEntry } from '../data/search.ts'
import { useLibrary, usePrefs, watches } from '../data/store.ts'
import { useCompactSearch } from './search.tsx'
import { Cover, Empty, Favorite, href, Load, Poster, resumeLink } from './shared.tsx'

type Page = { total: number; items: Show[] }
type Batch = { key: string; items: Show[]; offset: number; keyword: string }
type Props = {
  term: string
  timeline?: Show[]
  sort: string
  tags: string[]
  facets: Record<string, string>
  kind: string
  setKind: (kind: string) => void
  setKinds: (kinds: string[]) => void
}

function TimelineLabel({ label, format }: Pick<SeriesEntry, 'label' | 'format'>) {
  if (!format) return <span>{label}</span>
  const movie = format === '剧场版' || format === '电影'
  const disc = format === 'OVA' || format === 'OAD'
  const badge = movie ? '剧场版' : disc && /\bOAD\b/i.test(label) ? 'OAD' : format
  const name = movie ? label.replace(/劇場版|剧场版|^电影$/, '').trim()
    : disc ? label.replace(/\b(?:OVA|OAD)\b/gi, '').trim() : label === format ? '' : label
  return <>
    <em className="release-type" data-type={movie ? 'movie' : disc ? 'disc' : 'other'}>
      {movie ? <Clapperboard aria-hidden /> : disc && <Disc3 aria-hidden />}
      {badge}
    </em>
    {name && <span>{name}</span>}
  </>
}

function Timeline({ rows, current, select }: {
  rows: SeriesEntry[]
  current: SeriesEntry
  select: (id: number) => void
}) {
  const compact = useCompactSearch()
  const track = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; page: number } | null>(null)
  const [page, setPage] = useState(0)
  const long = rows.some(e => e.label.length > 5)
  const capacity = long ? (compact ? 3 : 4) : 5
  const pages = Math.ceil(rows.length / capacity)
  // Balance the pages so a long series doesn't end in a single isolated dot.
  const start = (index: number) => Math.ceil(index * rows.length / pages)
  const previous = useRef<{ rows: SeriesEntry[]; pages: number; selected: number } | null>(null)
  useLayoutEffect(() => {
    const el = track.current!
    const last = previous.current
    let anchor = current
    if (last && last.selected === current.show.id && rows.length > last.rows.length) {
      // A viewer may be browsing a different page from the selected show.
      // Keep that page's first visible release in view as earlier films arrive.
      const before = Math.ceil(page * last.rows.length / last.pages)
      const after = Math.ceil((page + 1) * last.rows.length / last.pages)
      const visible = last.rows.slice(before, after)
      if (!visible.some(e => e.show.id === current.show.id))
        anchor = rows.find(e => e.show.id === visible[0]?.show.id) ?? current
    }
    previous.current = { rows, pages, selected: current.show.id }
    const target = Math.floor(rows.indexOf(anchor) * pages / rows.length)
    el.scrollTo({ left: target * el.clientWidth, behavior: 'instant' })
    setPage(target)
  }, [current.show.id, rows.length, pages, compact])
  function move(target: number) {
    const el = track.current!
    el.scrollTo({ left: target * el.clientWidth })
  }
  return (
    <>
      <div className="season-links" ref={track} role="group" aria-label="系列时间轴"
        onPointerDown={e => {
          if (pages > 1 && e.pointerType === 'mouse' && e.button === 0)
            drag.current = { x: e.clientX, page }
        }}
        onPointerMove={e => {
          if (!drag.current || e.pointerType !== 'mouse' || !(e.buttons & 1)) return
          const dx = drag.current.x - e.clientX
          const el = e.currentTarget
          // Capture only a real drag, so a normal click still reaches the node.
          if (!el.hasPointerCapture(e.pointerId)) {
            if (Math.abs(dx) < 6) return
            el.setPointerCapture(e.pointerId)
            el.dataset.dragging = ''
          }
          el.scrollLeft = drag.current.page * el.clientWidth + dx
        }}
        onPointerUp={e => {
          const el = e.currentTarget
          if (drag.current && el.hasPointerCapture(e.pointerId)) {
            const dx = drag.current.x - e.clientX
            delete el.dataset.dragging
            move(drag.current.page + (Math.abs(dx) > 45 ? Math.sign(dx) : 0))
          }
          drag.current = null
        }}
        onLostPointerCapture={e => {
          delete e.currentTarget.dataset.dragging
          drag.current = null
        }}
        onPointerLeave={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) drag.current = null
        }}
        onScroll={e => {
          const el = e.currentTarget
          setPage(Math.max(0, Math.min(pages - 1, Math.round(el.scrollLeft / el.clientWidth))))
        }}>
        {Array.from({ length: pages }, (_, i) => (
          <div className="season-page" key={i}>
            {rows.slice(start(i), start(i + 1)).map(({ show, label, format }) => (
              <button key={show.id} type="button" title={show.title} onClick={() => select(show.id)}
                aria-pressed={current.show.id === show.id}>
                <TimelineLabel label={label} format={format} />
                <i aria-hidden />
                <small>{show.date.slice(0, 7).replace('-', '.') || '待定'}</small>
              </button>
            ))}
          </div>
        ))}
      </div>
      {pages > 1 && <div className="timeline-pages">
        <button className="icon" type="button" aria-label="时间轴上一页" disabled={!page} onClick={() => move(page - 1)}>
          <ChevronLeft />
        </button>
        <small aria-live="polite">{page + 1} / {pages}</small>
        <button className="icon" type="button" aria-label="时间轴下一页" disabled={page === pages - 1} onClick={() => move(page + 1)}>
          <ChevronRight />
        </button>
      </div>}
    </>
  )
}

function SeriesFeature({ entries, requested }: { entries: SeriesEntry[]; requested: number }) {
  const [selected, select] = useView('selectedSeason', 0)
  const initial = useRef<number>(0)
  const current = entries.find(s => s.show.id === selected)
    ?? (requested ? entries.find(s => s.season === requested) : undefined)
    ?? entries.find(s => s.show.id === initial.current)
    ?? entries.find(s => !s.format) ?? entries[0]
  useLayoutEffect(() => { initial.current = current.show.id }, [current.show.id])
  const { show } = current
  const prefs = usePrefs()
  const library = useLibrary()
  const recent = !prefs.privateMode && watches(library).find(w => w.show.id === show.id && !w.complete)
  const canPlay = !!recent || (show.date ? show.date <= new Date().toISOString().slice(0, 10) : show.eps > 0)
  const start = Math.max(0, Math.min(entries.indexOf(current) - 1, entries.length - 3))
  const nearby = entries.slice(start, start + 3).filter(s => s !== current)
  const tags = show.tags.filter(t => !/^\d{4}/.test(t)).slice(0, 2)
  return (
    <article className="series-feature" aria-label="系列作品">
      <div className="season-deck">
        {[...nearby, current].map(({ show: entry }, i) => (
          <div key={entry.id} className={'season-cover ' + (entry === show ? 'front' : i ? 'right' : 'left')}>
            <Cover show={entry} priority />
            {entry === show
              ? <a className="series-art" href={href(show)} aria-label={show.title + ' 详情'} />
              : <button type="button" tabIndex={-1} aria-label={entry.title} onClick={() => select(entry.id)} />}
          </div>
        ))}
      </div>
      <div className="series-info" aria-live="polite">
        <h2><a href={href(show)}>{show.title}</a></h2>
        {show.original && show.original !== show.title && <p>{show.original}</p>}
        <div className="facts">
          {prefs.ratings && canPlay && !!show.score && <b><Star size={17} fill="currentColor" />{show.score.toFixed(1)}</b>}
          <span>{[show.kind, show.eps > 0 && show.eps + ' 集', ...tags].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
      <div className="series-picker">
        <Timeline rows={entries} current={current} select={select} />
      </div>
      <div className="hero-controls">
        {canPlay && <a className="btn primary" href={recent ? resumeLink(recent) : '#/play/' + show.id}>
          <Play fill="currentColor" />{recent ? '继续观看' : '播放'}
        </a>}
        <a className={'btn ' + (canPlay ? 'secondary' : 'primary')} href={href(show)}>详情<ChevronRight /></a>
        <Favorite show={show} />
      </div>
    </article>
  )
}

function Cards({ rows }: { rows: ReturnType<typeof searchHits> }) {
  if (!rows.length) return null
  return (
    <div className="poster-grid">
      {rows.map(({ show, season }) => (
        <Poster key={show.id} show={show} caption={[
          season ? '第 ' + season + ' 季' : show.kind,
          show.date.slice(0, 4),
          show.eps > 1 && show.eps + ' 集',
        ].filter(Boolean).join(' · ')} />
      ))}
    </div>
  )
}

export default function Results({ term, timeline, sort, tags, facets, kind, setKind, setKinds }: Props) {
  const [batch, setBatch] = useView<Batch | null>('batch', null)
  const intent = useMemo(() => searchIntent(term), [term])
  const query = { tags, sort: ['new', 'old'].includes(sort) ? 'match' : sort, ...facets, limit }
  const key = JSON.stringify([term, query])
  const current = batch?.key === key ? batch : null
  const offset = current?.offset ?? 0
  const keyword = current?.offset ? current.keyword : intent.keyword
  const primary = useData<Page>('search', { ...query, q: keyword, offset })
  // Only retry an expanded title when the first page contains no title match.
  const retryTerm = !offset && keyword !== term && !!primary.data &&
    !searchHits(primary.data.items, intent, sort).some(hit => hit.matches)
  const original = useData<Page>('search', { ...query, q: term, offset: 0 }, retryTerm)
  const result = retryTerm && (original.loading || original.error || original.data?.items.length) ? original : primary
  const filtered = !!tags.length || Object.values(facets).some(Boolean)
  const hits = useMemo(() => {
    const items = [...(current?.items ?? []), ...(result.data?.items ?? [])]
    // A local preview must not displace the server's ranked results or bypass its filters.
    if (!items.length && normalize(term) && !filtered && !result.loading && (result.error || !result.data?.total))
      items.push(...localSearch(intent.keyword))
    return searchHits(items, intent, sort)
  }, [current, result.data, result.error, result.loading, filtered, intent, sort, term])
  const ordinary = useMemo(() => searchSeries(hits, intent), [hits, intent])
  // Remote filters apply to the search page only. Never inject unfiltered AI results into them.
  const family = useMemo(() => filtered ? ordinary : extendSeries(ordinary, hits, intent, timeline),
    [filtered, ordinary, hits, intent, timeline])
  useEffect(() => {
    setKinds([...new Set([...hits, ...family].map(r => r.show.kind).filter(Boolean))])
  }, [hits, family, setKinds])
  const series = kind ? family.filter(e => e.show.kind === kind) : family
  const featured = series.length > 1
  const added = family !== ordinary && series.some(e => !ordinary.includes(e))
  const ids = new Set(featured ? series.map(e => e.show.id) : [])
  const candidates = hits.filter(r => (!kind || r.show.kind === kind) && !ids.has(r.show.id))
  if (!featured && added && !candidates.some(r => r.show.id === series[0].show.id))
    candidates.unshift({ ...series[0], matches: true, exact: false })
  const matches = candidates.filter(r => r.matches)
  const others = candidates.filter(r => !r.matches)
  const collapsed = !current && (featured || matches.length > 0) && others.length > 0 && !result.error
  const shown = collapsed ? matches : [...matches, ...others]
  const hasResults = featured || !!shown.length
  const local = !offset && !result.loading && !result.data?.total && hits.length > 0
  const more = collapsed || (!!result.data && offset + limit < result.data.total)
  function loadMore() {
    setBatch({
      key,
      keyword: result === original ? term : keyword,
      items: collapsed ? [] : hits.map(r => r.show),
      offset: collapsed ? 0 : offset + limit,
    })
  }
  return (
    <>
      {intent.suggestion && (
        <div className="search-hint">
          <Search size={16} aria-hidden />
          <span>你是不是想找 <a className="link" href={'#/search?q=' + encodeURIComponent(intent.suggestion)}>{intent.suggestion}</a></span>
        </div>
      )}
      {added && <p className="hint">AI 整理 · 按首播日期排列</p>}
      {featured && <SeriesFeature entries={series} requested={intent.season} />}
      {local && !added && <p className="hint">本地片单</p>}
      {intent.season > 0 && ![...series, ...shown].some(r => r.season === intent.season) && !result.loading && !result.error && hasResults &&
        <p className="hint">当前结果未确认第 {intent.season} 季，以下是其他候选作品。</p>}
      <Cards rows={shown} />
      <Load {...result}>
        {!hasResults && <Empty title={kind ? '当前结果没有这种类型' : '没有找到番剧'}>
          {kind ? <button className="link" onClick={() => setKind('')}>查看全部类型</button> : '试试其他片名或移除筛选条件'}
        </Empty>}
        {more && <div className="paginator">
          <button onClick={loadMore}>
            加载更多 <ChevronDown size={17} />
          </button>
        </div>}
      </Load>
    </>
  )
}
