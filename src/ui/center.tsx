import { useEffect, useMemo, useState } from 'react'
import {
  CalendarDays, Check, ChevronLeft, ChevronRight, Cloud, Film, HardDriveDownload, Heart, History, Library,
  NotebookPen, Palette, Pencil, Play, Puzzle, Settings2, SlidersHorizontal, Star,
} from 'lucide-react'
import { account } from '../data/account.ts'
import { ServerBackup } from './server-backup.tsx'
import { PersonalCard } from './personal.tsx'
import { siteTitle } from '../data/brand.ts'
import { bundledCover, days, index, prettyTime, shelf, watchKey, type RecordItem, type Show, type Watch } from '../data/model.ts'
import { monthOverview, overview, profileContent } from '../data/overview.ts'
import { defaults } from '../data/prefs.ts'
import { updatePrefs, useLibrary, useLibraryBlocked, usePrefs } from '../data/store.ts'
import { Back, href, Modal, resumeLink } from './shared.tsx'
import { Review } from './collection.tsx'
import { Dav } from './sync.tsx'
import coast from './profile-coast.webp'
import night from './profile-night.webp'
import journal from './profile-journal.webp'
import './center.css'

const layouts = [
  { id: 'coast', name: '海风展柜', image: coast, description: '把喜欢的番剧摆在窗前' },
  { id: 'night', name: '屋顶放映室', image: night, description: '从上次停下的地方接着看' },
  { id: 'journal', name: '追番手帐', image: journal, description: '按日期翻看足迹和短评' },
] as const
const defaultLayout = layouts.find(item => item.id === defaults.profileLayout)!
type Content = ReturnType<typeof profileContent>
type Shelf = keyof Content['shelves']
const shortcuts = [
  ['shelf', '我的番单', Library],
  ['downloads', '离线缓存', HardDriveDownload],
  ['settings?tab=rules', '视频源', Puzzle],
  ['settings?tab=sync', '同步与备份', Cloud],
  ['settings?tab=storage', '缓存与隐私', SlidersHorizontal],
  ['settings', '设置', Settings2],
] as const

function Scene({ layout }: { layout: typeof layouts[number] }) {
  const [open, show] = useState(false)
  return (
    <div className="profile-scene">
      <img src={layout.image} alt="" fetchPriority="high" />
      <Back />
      <button className="profile-switch" onClick={() => show(true)}><Palette size={16} />主页样式</button>
      {open && <Modal title="主页样式" close={() => show(false)}>
        <div className="profile-layouts">
          {layouts.map(item => (
            <button key={item.id} aria-pressed={layout === item} onClick={() => {
              if (layout === item || updatePrefs({ profileLayout: item.id })) show(false)
            }}>
              <img src={item.image} alt="" />
              <span><b>{item.name}</b><small>{item.description}</small></span>
              {layout === item && <Check size={20} />}
            </button>
          ))}
        </div>
        <p className="hint">样式保存在此浏览器的当前账号下。</p>
      </Modal>}
    </div>
  )
}

// Only read a previously cached image. Opening a profile must not send viewing history to an image host.
function Art({ show }: { show: Show }) {
  const { cacheCovers, privateMode } = usePrefs()
  const poster = bundledCover(show.id)
  const [cached, set] = useState('')
  const [broken, fail] = useState('')
  const local = poster && broken !== poster ? poster : ''
  const lookup = !local && cacheCovers && !privateMode && show.cover
  useEffect(() => {
    set('')
    if (!lookup || !('caches' in window)) return
    let active = true, url = ''
    void caches.match(lookup, { cacheName: 'kazumi-posters-v1' }).then(async reply => {
      if (!reply?.ok || !reply.headers.get('content-type')?.startsWith('image/')) return
      const blob = await reply.blob()
      if (active) set(url = URL.createObjectURL(blob))
    }).catch(error => console.warn('海报缓存不可用', error.name))
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [lookup])
  const src = local || (lookup && cached)
  return (
    <span className="center-art" data-tone={Math.abs(show.id) % 5} aria-hidden="true">
      {src && broken !== src
        ? <img alt="" src={src} decoding="async" loading="lazy" onError={() => fail(src)} />
        : <span className="cover-type">
          <Film /><b data-initial={show.title.match(/[\p{L}\p{N}]/u)?.[0]}>{show.title}</b>
          <small>{show.date.slice(0, 4)}</small>
        </span>}
    </span>
  )
}

function episodeLabel({ entry }: Watch) {
  return !entry.special && /^\d{1,4}$/.test(entry.label) ? '第 ' + Number(entry.label) + ' 集' : entry.label
}

function Recent({ watch, stamp }: { watch: Watch; stamp?: 'date' | 'time' }) {
  const { show, entry, seconds, duration, complete } = watch
  const date = new Date(watch.at)
  const elapsed = prettyTime(seconds)
  const total = duration ? ' / ' + prettyTime(duration) : ''
  const label = stamp ? episodeLabel(watch) : entry.label
  return (
    <a className="center-record" href={resumeLink(watch)} title={stamp ? show.title + ' · ' + label : undefined}>
      <Art show={show} />
      <div className="record-text">
        <h3>{show.title}</h3>
        {stamp ? <>
          <p className="record-episode">
            <span>{label}</span>
            <time dateTime={date.toISOString()}>
              {stamp === 'time' ? date.toTimeString().slice(0, 5) : (date.getMonth() + 1) + '/' + date.getDate()}
            </time>
          </p>
          <p className={complete ? 'record-finished' : 'record-resume'}>
            {complete ? <><Check size={14} />已看完</> : <><Play size={11} fill="currentColor" />{elapsed}<span>{total}</span></>}
          </p>
        </> : <p>{entry.label} · {complete ? '已看完' : elapsed + total}</p>}
        {!!duration && <progress aria-label="播放进度" max={duration} value={complete ? duration : Math.min(seconds, duration)} />}
      </div>
      {!stamp && <span className="record-play"><Play aria-hidden size={15} fill="currentColor" /></span>}
    </a>
  )
}

function Showcase({ shelves, columns, diary }: Pick<Content, 'shelves'> & { columns: number; diary: boolean }) {
  const [chosen, choose] = useState<Shelf>()
  const [extra, expand] = useState(0)
  const limit = columns + extra
  const keys = (Object.keys(shelves) as Shelf[]).filter(name => shelves[name].length)
  if (!keys.length && !diary) return <div className="profile-empty profile-showcase">
    <Heart size={24} /><h2>我的收藏</h2>
    <p>给喜欢的番剧点一颗心，就能在这里看到它。</p>
    <a className="btn secondary" href="#/home">去发现番剧</a>
  </div>
  const current = chosen && keys.includes(chosen) ? chosen : keys[0]
  const items: Pick<RecordItem, 'show' | 'note' | 'rating'>[] = keys.length
    ? shelves[current]
    : shelf.slice(0, 4).map(show => ({ show }))
  return (
    <section className="profile-showcase">
      <div className="profile-heading">
        <h2><Heart fill="currentColor" />{keys.length ? '我的收藏' : '片单精选'}</h2>
        {keys.length ? <div className="shelf-choices" role="group" aria-label="收藏分类">
          {keys.map(name => (
            <button key={name} aria-pressed={current === name} onClick={() => { choose(name); expand(0) }}>
              {name}<small>{shelves[name].length}</small>
            </button>
          ))}
        </div> : <a href="#/home">去发现番剧<ChevronRight size={15} /></a>}
      </div>
      <div className="profile-posters" data-count={Math.min(items.length, 6)}>
        {items.slice(0, limit).map(({ show, rating, note }) => {
          const blurb = diary && items.length <= 2 ? index.get(show.id)?.summary : undefined
          return (
            <a key={show.id} href={href(show)} title={show.title}>
              <Art show={show} />
              <div className="poster-caption">
                <b>{show.title}</b>
                {diary && items.length > 2 && <small>{[show.date.slice(0, 4), ...show.tags.slice(0, 2)].filter(Boolean).join(' · ')}</small>}
                {items.length <= 2 && <>
                  <small>{[show.date.slice(0, 4), show.kind, show.eps ? show.eps + ' 集' : ''].filter(Boolean).join(' · ')}</small>
                  <small>{show.tags.slice(0, 3).join(' / ')}</small>
                  {!diary && note?.trim() && <p>{note}</p>}
                </>}
              </div>
              {blurb && <p className="poster-blurb">{blurb}</p>}
              {!!rating && <span className="my-score" aria-label={'我的评分 ' + rating + ' 分'}>
                <Star size={12} fill="currentColor" />{rating}
              </span>}
            </a>
          )
        })}
      </div>
      {items.length > columns && <button className="more-posters" onClick={() => expand(limit < items.length ? extra + 12 : 0)}>
        {limit < items.length ? '再看 ' + Math.min(12, items.length - limit) + ' 部' : '收起'}
      </button>}
    </section>
  )
}

function MonthSummary({ dates }: { dates: Map<number, Watch[]> }) {
  const stats = useMemo(() => monthOverview(dates), [dates])
  return (
    <div className="month-summary" title="按分集最后播放日期统计，同一集在当月只计一次">
      <span>看番 <b>{stats.days}</b> 天</span>
      <span><b>{stats.shows}</b> 部</span>
      <span><b>{stats.episodes}</b> 集</span>
    </div>
  )
}

function DayPreview({ entries, open }: { entries: Watch[]; open: () => void }) {
  const latest = entries[0]
  const date = new Date(latest.at)
  return (
    <button className="day-preview" onClick={open} aria-haspopup="dialog">
      <Art key={latest.show.id} show={latest.show} />
      <span>
        <time dateTime={date.toISOString()}>
          {date.getMonth() + 1} 月 {date.getDate()} 日 · 周{days[(date.getDay() + 6) % 7]} · {entries.length} 集
        </time>
        <strong>{latest.show.title}</strong>
        <small>{episodeLabel(latest)} · {latest.complete ? '已看完' : prettyTime(latest.seconds)}</small>
      </span>
      <ChevronRight size={17} />
    </button>
  )
}

function Calendar({ months, diary }: Pick<Content, 'months'> & { diary: boolean }) {
  const [month, flip] = useState<number>()
  const keys = [...months.keys()]
  if (!keys.length) return null
  const active = month !== undefined && months.has(month) ? month : keys[0]
  const position = keys.indexOf(active)
  const start = new Date(Math.floor(active / 12), active % 12, 1)
  const date = start.getFullYear() + ' 年 ' + (start.getMonth() + 1) + ' 月'
  return (
    <section className="profile-calendar">
      <div className="profile-heading">
        <h2><CalendarDays />观看足迹</h2>
        <div className="month-switch">
          <button aria-label="上一个有记录的月份" disabled={position === keys.length - 1}
            onClick={() => flip(keys[position + 1])}><ChevronLeft size={16} /></button>
          <span aria-live="polite">{date}</span>
          <button aria-label="下一个有记录的月份" disabled={!position}
            onClick={() => flip(keys[position - 1])}><ChevronRight size={16} /></button>
        </div>
      </div>
      <CalendarPage key={active} start={start} date={date} dates={months.get(active)!} diary={diary} />
    </section>
  )
}

function CalendarPage({ start, date, dates, diary }: {
  start: Date; date: string; dates: Map<number, Watch[]>; diary: boolean
}) {
  const [day, select] = useState<number>()
  const [preview, peek] = useState<number>()
  const leading = (start.getDay() + 6) % 7
  const count = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate()
  const chosen = day && dates.get(day)
  const compact = diary && dates.size <= 3
  const highlighted = preview && dates.has(preview) ? preview : dates.keys().next().value!
  return (
    <>
      <div className="calendar-page">
        {diary && <MonthSummary dates={dates} />}
        {compact ? <div className="profile-days day-agenda">
          {[...dates].map(([d, entries]) => <DayPreview key={d} entries={entries} open={() => select(d)} />)}
        </div> : <div className="profile-days calendar-grid">
          {days.map(name => <small key={name}>{name}</small>)}
          {Array.from({ length: leading }, (_, i) => <i key={'offset' + i} />)}
          {Array.from({ length: count }, (_, i) => {
            const d = i + 1, entries = dates.get(d)
            if (!entries) return <span key={d}>{d}</span>
            const focus = diary ? () => peek(d) : undefined
            return <button key={d} aria-label={date + ' ' + d + ' 日，' + entries.length + ' 集'} aria-haspopup="dialog"
              data-count={Math.min(entries.length, 3)} data-highlighted={diary && highlighted === d}
              onMouseEnter={focus} onFocus={focus} onClick={() => { focus?.(); select(d) }}>{d}</button>
          })}
        </div>}
        {diary && !compact && <DayPreview entries={dates.get(highlighted)!} open={() => select(highlighted)} />}
      </div>
      {chosen && <Modal title={date + ' ' + day + ' 日'} large={diary && chosen.length > 1} close={() => select(undefined)}>
        <div className={diary ? 'record-list day-records' : 'day-entries'}>
          {chosen.map(w => <Recent key={watchKey(w.show.id, w.entry)} watch={w} stamp={diary ? 'time' : undefined} />)}
        </div>
      </Modal>}
    </>
  )
}

function Notes({ notes, recent, diary }: Pick<Content, 'notes'> & { recent: Watch[]; diary: boolean }) {
  const [editing, edit] = useState<Show>()
  const [extra, more] = useState(0)
  const initial = diary ? 4 : 3
  const limit = initial + extra
  const [picking, pick] = useState(false)
  const candidates = recent.filter(w => w.show.id > 0 && !notes.some(item => item.show.id === w.show.id))
  if (diary && !notes.length) candidates.sort((a, b) => Number(b.complete) - Number(a.complete))
  const next = candidates[0]
  if (!notes.length && !next) return null
  return (
    <section className="profile-notes">
      <div className="profile-heading">
        <h2><NotebookPen />评分与短评</h2>
        {next && <button onClick={() => candidates.length > 1 ? pick(true) : edit(next.show)}>写短评<ChevronRight size={15} /></button>}
      </div>
      {!!notes.length && <div className="review-list">
        {notes.slice(0, limit).map(({ show, note, rating }) => (
          <button className="profile-review" key={show.id} title={show.title} onClick={() => edit(show)}>
            <b>{show.title}</b>
            {!!rating && (diary ? <span className="journal-score" aria-label={rating + ' 分'}>
              <svg aria-hidden="true" viewBox="0 0 52 42" fill="none">
                <path d="M37 5C23 0 1 9 3 25S38 43 47 23C55 6 32 0 16 9" stroke="currentColor" strokeLinecap="round" />
              </svg>{rating}
            </span> : <span><Star size={14} fill="currentColor" /> {rating} 分</span>)}
            {note?.trim() ? <p>{note}</p> : diary && <small><Pencil size={12} />添加短评</small>}
          </button>
        ))}
      </div>}
      {!notes.length && next && (diary ? <div className="journal-prompts">
        {candidates.slice(0, 3).map(({ show }) => (
          <button key={show.id} className="first-note" title={show.title} aria-label={'给《' + show.title + '》评分或写短评'} onClick={() => edit(show)}>
            <Art show={show} />
            <span><b>{show.title}</b><small><Pencil size={12} />写短评</small></span>
          </button>
        ))}
      </div> : <button className="first-note" onClick={() => edit(next.show)}>
        <Art show={next.show} />
        <span><b>{next.show.title}</b>给这部番打个分，记下喜欢的片段。</span>
      </button>)}
      {notes.length > initial && <button className="more-posters" onClick={() => more(limit < notes.length ? extra + 6 : 0)}>
        {limit < notes.length ? '更多短评' : '收起'}
      </button>}
      {picking && <Modal title="为最近看的番剧写短评" close={() => pick(false)}>
        <div className="day-entries">{candidates.map(({ show }) => (
          <button key={show.id} className="first-note" onClick={() => { pick(false); edit(show) }}>
            <Art show={show} /><b>{show.title}</b>
          </button>
        ))}</div>
      </Modal>}
      {editing && <Review show={editing} close={() => edit(undefined)} />}
    </section>
  )
}

function Utilities({ blocked }: { blocked: boolean }) {
  const [showDav, toggleDav] = useState(false)
  return (
    <div className="profile-utilities">
      <nav aria-label="个人主页常用功能" className="center-tools">
        {shortcuts.map(([path, label, Icon]) => (
          <a href={'#/' + path} key={path}><Icon size={17} aria-hidden />{label}</a>
        ))}
      </nav>
      <div className="profile-backups">
        {!blocked && account && <ServerBackup sync={account} />}
        <button className="subtle" aria-expanded={showDav && !blocked} disabled={blocked}
          onClick={() => toggleDav(!showDav)}><Cloud size={16} />WebDAV 同步</button>
      </div>
      {showDav && !blocked && (
        <section className="center-dav panel-options backup" aria-label="外部 WebDAV">
          <Dav personal />
        </section>
      )}
    </div>
  )
}

export default function Center() {
  const library = useLibrary()
  const blocked = useLibraryBlocked()
  const { privateMode, profileLayout } = usePrefs()
  const layout = layouts.find(item => item.id === profileLayout) ?? defaultLayout
  const diary = layout.id === 'journal'
  const stats = useMemo(() => overview(library, diary ? 6 : 3), [library, diary])
  const { shelves, tags, months, notes } = useMemo(() => profileContent(library, privateMode), [library, privateMode])
  const recent = privateMode ? [] : stats.recent
  const largestShelf = Math.max(...Object.values(shelves).map(list => list.length))
  const empty = !privateMode && !recent.length && !notes.length && !largestShelf
  const single = diary && recent.length === 1 && largestShelf === 1
  useEffect(() => {
    document.title = '个人主页 · ' + siteTitle
    return () => { document.title = siteTitle }
  }, [])
  const calendar = <Calendar months={months} diary={diary} />
  const showcase = <Showcase shelves={shelves} columns={layout.id === 'coast' ? 4 : 6} diary={diary} />
  return (
    <div className="viewing-center wrap" data-layout={layout.id}>
      <div className="profile-grid" data-single={single || undefined}>
        <div className="profile-intro">
          <Scene layout={layout} />
          <PersonalCard tags={blocked ? [] : tags}>
            {!blocked && <dl className="center-stats" aria-label="观看统计">
              <div title="有播放记录或标为看过的番剧"><dt>观看作品</dt><dd>{privateMode ? '—' : stats.shows}</dd></div>
              <div title="有播放记录的分集，同一集跨源去重"><dt>观看集数</dt><dd>{privateMode ? '—' : stats.episodes}</dd></div>
              <div><dt>追番</dt><dd>{stats.following}</dd></div>
              <div><dt>喜欢</dt><dd>{stats.favorites}</dd></div>
            </dl>}
          </PersonalCard>
        </div>
        {blocked ? <p role="alert">本地记录无法读取，已暂停展示番单和观看记录。</p> : <>
          {diary && calendar}
          <div className="profile-body">
            {diary && privateMode && (
              <a className="history-hidden" href="#/settings?tab=storage"><History size={16} />已隐藏观看记录 · 管理无痕观看<ChevronRight size={15} /></a>
            )}
            {!diary && showcase}
            {(diary ? !!recent.length : !empty) && <section className="profile-recents">
              <div className="profile-heading">
                <h2><History />最近观看</h2>
                <a href="#/history">观看历史<ChevronRight size={15} /></a>
              </div>
              {privateMode ? (
                <a className="profile-empty" href="#/settings?tab=storage">已隐藏观看记录 · 管理无痕观看</a>
              ) : recent.length ? (
                <div className="record-list">{recent.map(w => (
                  <Recent key={w.show.id} watch={w} stamp={diary ? 'date' : undefined} />
                ))}</div>
              ) : (
                <a className="profile-empty" href="#/home"><Film size={27} />还没有观看记录，去发现番剧</a>
              )}
            </section>}
            {diary && showcase}
            <Notes notes={notes} recent={recent} diary={diary} />
            {!diary && calendar}
          </div>
        </>}
      </div>
      <Utilities blocked={blocked} />
    </div>
  )
}
