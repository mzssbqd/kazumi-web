import { lazy, Suspense } from 'react'
import { logEvent } from '../data/diagnostics.ts'
import { Settings } from './settings.tsx'
import { Downloads } from './downloads.tsx'
import { Detail } from './detail.tsx'
import { Back, Empty } from './shared.tsx'
import { History, Shelf } from './collection.tsx'
import { Search, Calendar } from './search.tsx'

// Failed module loads may be cached until navigation. Keep a way back and reload this URL on request.
function loadFailure(name: string) {
  logEvent(name, '页面资源加载失败', true)
  return { default: () => (
    <div className="wrap" role="alert">
      <Back />
      <Empty title={name + '加载失败'}>
        <p>请检查网络连接后重试。</p>
        <button className="btn primary" onClick={() => location.reload()}>重新加载</button>
      </Empty>
    </div>
  ) }
}
const WatchPage = lazy(() => import('../player/watch.tsx')
  .then(({ WatchPage }) => ({ default: WatchPage })).catch(() => loadFailure('播放器')))
const Ask = import.meta.env.MODE !== 'sites' ? lazy(() => import('./ask.tsx')) : null
// Preload once after authentication for in-tab outages. This route must never block the rest of the app.
const profile = import.meta.env.MODE === 'cloud' ? import('./center.tsx').catch(() => loadFailure('个人主页')) : null
const Center = profile ? lazy(() => profile) : null

export function Pages({ page, id, params, ai }: { ai?: boolean; page: string; id: number; params: URLSearchParams }) {
  if (page === 'my' && Center)
    return (
      <Suspense fallback={<p className="wrap">正在打开个人主页…</p>}>
        <Center />
      </Suspense>
    )
  switch (page) {
    case 'shelf':
      return <Shelf params={params} />
    case 'play':
    case 'open':
      return (
        <Suspense fallback={<p className="wrap" role="status">正在打开播放器…</p>}>
          <WatchPage id={page === 'open' ? 0 : id} params={params} />
        </Suspense>
      )
    case 'show':
      return <Detail id={id} />
    case 'settings':
      return <Settings params={params} />
    case 'downloads':
      return <Downloads />
    case 'rules':
      // Bookmarks and previous player versions still use #/rules.
      return <Settings params={new URLSearchParams([['tab', 'rules'], ...params])} />
    case 'history':
      return <History />
    case 'ask':
      if (ai === undefined) return <p className="wrap">正在检查检索服务…</p>
      if (Ask && ai)
        return <Suspense fallback={<p className="wrap">正在打开 AI 检索…</p>}><Ask /></Suspense>
      return <div className="wrap"><Empty title="AI 检索未启用"><a className="btn secondary" href="#/search">普通搜索</a></Empty></div>
    case 'search':
      return <Search params={params} ai={ai} />
    case 'calendar':
      return <Calendar />
    default:
      return (
        <div className="wrap">
          <Back />
          <Empty title="找不到这个页面">
            <a className="btn primary" href="#/home">
              回到首页
            </a>
          </Empty>
        </div>
      )
  }
}
