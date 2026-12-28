import { Picker } from '../ui/picker.tsx'
import { cloud } from '../data/prefs.ts'
import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ChevronDown,
  ChevronRight,
  FileVideo,
  FolderOpen,
  Link2,
  LocateFixed,
  LoaderCircle,
  Play,
  Puzzle,
  Search,
  Settings2,
} from 'lucide-react'
import type { Show } from '../data/model.ts'
import { usePrefs, useLibrary, useRules, notify, updatePrefs } from '../data/store.ts'
import { message } from '../data/request.ts'
import { type Match, type Rule } from '../rules/engine.ts'
import { runSearch } from '../rules/extract.ts'
import { Providers } from '../ui/detail.tsx'
import { fromLinks, fromFiles, entryAt, previousWatch, type Channel, type Pick } from './source.ts'
import { exactTitleFirst, sourceQuery, type SourceResults } from './failover.ts'
import { Modal, Empty } from '../ui/shared.tsx'

export function OpenFiles({ open, show }: { open: (channel: Channel) => void; show?: Show }) {
  const [dialog, toggle] = useState(false)
  const [mode, choose] = useState('video'),
    [error, warn] = useState(''),
    [url, set] = useState('')
  const input = useRef<HTMLInputElement>(null)
  function handle(files: FileList | null) {
    if (cloud || !files?.length) return
    try {
      if (Array.from(files).some((v) => v.name.toLowerCase().endsWith('.m3u8')))
        throw Error('本地播放列表无法访问相对路径的分片，请使用 HLS 网址')
      open(fromFiles(Array.from(files)))
    } catch (e) {
      notify(message(e))
    }
  }
  return (
    <div
      className="manual"
      onDragOver={cloud ? undefined : (e) => e.preventDefault()}
      onDrop={cloud ? undefined : (e) => {
        e.preventDefault()
        handle(e.dataTransfer.files)
      }}
    >
      {!cloud && (
        <>
          <input
            ref={input}
            type="file"
            multiple
            accept="video/*,.mkv,.m4v,.webm,.mov,.mp4"
            hidden
            aria-label="选择本地视频"
            onChange={(e) => {
              handle(e.target.files)
              e.target.value = ''
            }}
          />
          <button onClick={() => input.current?.click()} className="row">
            <FolderOpen />
            打开本地文件
            <ChevronRight />
          </button>
        </>
      )}
      <button onClick={() => toggle(true)} className="row">
        <Link2 />
        输入播放地址
        <ChevronRight />
      </button>
      {show && <Providers id={show.id} />}
      {dialog && (
        <Modal close={() => toggle(false)} title="打开视频地址">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              try {
                open(fromLinks(url, mode))
                toggle(false)
              } catch (e) {
                warn(message(e))
              }
            }}
          >
            <label className="form-field">
              地址类型
              <Picker label="地址类型" value={mode} onChange={choose} options={[
                ['video', '直接播放 · MP4 / WebM / M3U8'],
                ['hls', 'HLS · 不带扩展名的地址'],
                ['page', '来源网页 · 解析媒体地址'],
              ]} />
            </label>
            <label className="form-field">
              每行一个地址，可组成播放列表
              <textarea
                autoFocus
                required
                value={url}
                onChange={(e) => set(e.target.value)}
                placeholder="https://…"
                autoCorrect="off"
                spellCheck={false}
              />
            </label>
            <p className="hint">请使用有权播放的内容。完整地址仅用于本次播放，重新打开时需再次输入。</p>
            {error && <p role="alert">{error}</p>}
            <button className="btn primary">
              <Play />
              开始播放
            </button>
          </form>
        </Modal>
      )}
    </div>
  )
}
type Found = { matches: Match[]; error?: string }
export function Sources({
  title,
  sources,
  select,
  selected,
  show,
  open,
}: {
  title: string
  sources: RefObject<SourceResults>
  select: (r: Rule, m: Match) => void
  show?: Show
  selected?: Channel
  open: (c: Channel) => void
}) {
  const rules = useRules()
  const enabled = rules.filter((r) => !r.disabled)
  const [input, edit] = useState(title)
  const [query, set] = useState({ title, show })
  const [results, found] = useState<Map<string, Found>>(new Map())
  useEffect(() => {
    found(new Map())
    sources.current = new Map()
    if (!query.title) return
    const controller = new AbortController()
    // Share the search already in flight with the player, including late results.
    const pending = new Map<Rule, (matches: Match[]) => void>()
    for (const rule of rules) {
      if (!rule.disabled)
        sources.current.set(rule, new Promise(resolve => pending.set(rule, matches => resolve({ rule, matches }))))
    }
    void runSearch(
      rules,
      sourceQuery(query.title, query.show),
      (rule, matches, error) => {
        pending.get(rule)?.(matches)
        pending.delete(rule)
        const sorted = exactTitleFirst(matches, query.title)
        found((prev) => new Map(prev).set(rule.name, { matches: sorted, error }))
      },
      controller.signal,
    )
    return () => {
      controller.abort()
      for (const resolve of pending.values()) resolve([])
      sources.current.clear()
    }
  }, [rules, query, sources])
  return (
    <>
      <div className="row space source-head">
        <h3>{enabled.length ? '匹配视频源' : '选择播放方式'}</h3>
        {!!enabled.length && <a href="#/settings?tab=rules">
          <Settings2 size={16} />
          管理视频源
        </a>}
      </div>
      {enabled.length ? (
        <>
          <form
            className="row source-input"
            onSubmit={(e) => {
              e.preventDefault()
              if (input.trim()) set({ title: input.trim(), show })
            }}
          >
            <input
              aria-label="视频源关键词"
              placeholder="按名称检索视频源"
              value={input}
              onChange={(e) => edit(e.target.value)}
              required
            />
            <button className="icon" aria-label="搜索视频源">
              <Search />
            </button>
          </form>
          {query.title &&
            enabled.map((r) => {
              const result = results.get(r.name)
              return (
                <details
                  className="result-group"
                  key={r.name + query.title}
                  open={!!result?.matches.length}
                >
                  <summary>
                    <ChevronDown size={17} />{r.name}
                    <span>
                      {result ? (
                        result.error ? (
                          '未能读取'
                        ) : (
                          result.matches.length + ' 条'
                        )
                      ) : (
                        <LoaderCircle size={16} className="spin" />
                      )}
                    </span>
                  </summary>
                  {result?.error && (
                    <p className="hint">
                      {result.error}　
                      <a href={r.baseURL} className="link" target="_blank" rel="noreferrer">
                        打开来源
                      </a>
                    </p>
                  )}
                  {result?.matches.map((match, i) => (
                    <button
                      key={i}
                      aria-current={selected?.origin === r.name && selected.match.src === match.src}
                      onClick={() => select(r, match)}
                    >
                      <Play size={14} fill="currentColor" />
                      <span>{match.name}</span>
                      <ChevronRight size={17} />
                    </button>
                  ))}
                </details>
              )
            })}
        </>
      ) : (
        <a className="add-rule row" href="#/settings?tab=rules">
          <Puzzle />
          <span>
            {rules.length ? '启用视频源' : '安装视频源'}
            <small>{rules.length ? '已有视频源全部停用' : '从规则仓库选择或导入自己的规则'}</small>
          </span>
          <ChevronRight />
        </a>
      )}
      <OpenFiles open={open} show={show} />
    </>
  )
}
const numberedEpisode = /^第\s*(\d{1,4})\s*[集话話]$/

export function EpisodeList({ pick, choose, show }: { pick: Pick; choose: (p: Pick) => void; show: Show }) {
  const { channel: c, road, episode } = pick
  const prefs = usePrefs(),
    lib = useLibrary()
  const [desc, reverse] = useState(false)
  const [line, select] = useState(road)
  const [reveal, setReveal] = useState(false)
  useEffect(() => {
    select(road)
    setReveal(false)
  }, [road, c])
  const items = c.roads[line]?.episodes ?? []
  const current = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  function center(focus = false) {
    const button = current.current
    const box = list.current
    if (!button || !box) return
    // Measure inside the list so a quarter turn of the fullscreen player doesn't change the scroll axis.
    box.scrollTop = button.offsetTop - (box.clientHeight - button.offsetHeight) / 2
    if (focus) button.focus({ preventScroll: true })
  }
  useEffect(() => {
    const frame = requestAnimationFrame(() => center())
    return () => cancelAnimationFrame(frame)
  }, [c, episode, line, desc, prefs.listView, prefs.hideWatched, reveal])
  function locate() {
    select(road)
    requestAnimationFrame(() => center(true))
  }
  const rows = items.map((item, i) => {
    const target = { ...pick, road: line, episode: i, time: undefined }
    const previous = !prefs.privateMode && previousWatch(show, entryAt(target), lib)
    return { item, i, target, previous, selected: episode === i && line === road }
  }).filter(({ previous, selected }) => !prefs.hideWatched || reveal || selected || !previous || !previous.complete)
  if (desc) rows.reverse()
  const numbered = !prefs.listView && items.length > 4 && items.every(v => numberedEpisode.test(v.label))
  const long = prefs.listView || (!numbered && items.some(v => v.label.length > 4))
  const multiple = items.length > 1
  const locateCurrent = episode >= 0 && (line !== road || items.length > (long ? 5 : 24))
  const groups = items.length > 50 ? [...new Set(rows.map(({ i }) => Math.floor(i / 50)))] : []
  return (
    <div className="chapter-box">
      {(multiple || c.roads.length > 1) && (
        <div className="row chapter-actions">
          {c.roads.length > 1 ? (
            <Picker label="切换线路" value={line} onChange={select}
              options={c.roads.map((r, i) => [i, r.name + ' · ' + r.episodes.length + ' 集'])} />
          ) : <strong>共 {items.length} 集</strong>}
          {multiple && episode >= 0 && (
            <button role="switch" aria-checked={prefs.autoNext} onClick={() => updatePrefs({ autoNext: !prefs.autoNext })}>
              自动连播<i />
            </button>
          )}
          {multiple && (
            <button className="icon" onClick={() => reverse(!desc)}
              title={desc ? '按升序排列' : '按降序排列'} aria-label={desc ? '按升序排列' : '按降序排列'}>
              {desc ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}
            </button>
          )}
        </div>
      )}
      {locateCurrent && (
        <div className="row chapter-jump">
          <button className="link" onClick={locate}><LocateFixed size={16} />定位当前集</button>
          {groups.length > 1 && (
            <Picker label="分段定位" value={-1} placeholder="分段定位"
              options={groups.map(group =>
                [group, (group * 50 + 1) + '–' + Math.min(items.length, (group + 1) * 50)] as const)}
              onChange={from => {
                const box = list.current
                const target = box?.querySelector<HTMLElement>('[data-group="' + from + '"]')
                if (box && target) box.scrollTop = target.offsetTop
              }} />
          )}
        </div>
      )}
      {!items.length ? (
        <Empty title="没有可播放的分集" />
      ) : !rows.length ? (
        <button className="subtle" onClick={() => setReveal(true)}>显示已看完的 {items.length} 集</button>
      ) : (
        <div ref={list} className={'chapter-list' + (long ? ' long' : numbered ? ' numbered' : '')}>
          {rows.map(({ item, i, target, selected, previous }) => {
            return (
              <button key={i} ref={selected ? current : undefined} data-group={Math.floor(i / 50)}
                title={item.label} aria-label={item.label} aria-pressed={selected} onClick={() => choose(target)}>
                {selected && <Play size={12} fill="currentColor" />}
                {numbered ? item.label.replace(numberedEpisode, '$1') : item.label}
                {previous && (
                  <i
                    style={{
                      width:
                        (previous.complete
                          ? 100
                          : previous.duration
                            ? (100 * previous.seconds) / previous.duration
                            : 0) + '%',
                    }}
                  />
                )}
              </button>
            )
          })}
        </div>
      )}
      {c.files && (
        <p className="hint">
          <FileVideo size={15} /> 文件仅在当前设备播放，未上传。
        </p>
      )}
    </div>
  )
}
