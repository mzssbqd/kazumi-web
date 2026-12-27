import { request, RequestError } from '../data/request.ts'
import { comments, readDan, type Dan } from './text.ts'
import type { DanSeries } from './episode.ts'

export type SeriesInfo = { bangumi?: DanSeries; errorMessage?: string }
type CommentReply = { comments?: unknown[]; xml?: string; errorMessage?: string; warning?: string }

// Bound the complete response, including its body, even on WebKit without AbortSignal.any.
async function fetchDan<T>(payload: object, signal: AbortSignal) {
  signal.throwIfAborted()
  const ac = new AbortController()
  const abort = () => ac.abort()
  signal.addEventListener('abort', abort)
  const timeout = window.setTimeout(abort, 22_000)
  try {
    return await request<T>('danmaku', payload, ac.signal)
  } catch (error) {
    if (!signal.aborted && ac.signal.aborted) throw new RequestError('弹幕请求超时', 408)
    // A connection may end after HTTP 200, while reading or parsing the response body.
    if (!signal.aborted && (error instanceof SyntaxError || error instanceof TypeError))
      throw new RequestError('弹幕响应不完整或格式有误', 502, { cause: error })
    throw error
  } finally {
    window.clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
  }
}

export async function online(episode: number, convert: number, signal: AbortSignal, source?: string) {
  const res = await fetchDan<CommentReply>({ episode, convert, source }, signal)
  signal.throwIfAborted()
  if (res.xml) return { items: readDan(res.xml) }
  if (!res.comments) throw Error(res.errorMessage || '未能获取弹幕')
  return { items: comments(res), warning: res.warning }
}

export function transient(error: unknown) {
  return error instanceof RequestError && (error.status === 0 || error.status === 408 || error.status >= 500)
}

async function retryOnce<T>(fetch: () => Promise<T>, signal: AbortSignal) {
  try {
    return await fetch()
  } catch (error) {
    if (signal.aborted || !transient(error)) throw error
    await new Promise<void>(resolve => {
      const done = () => {
        window.clearTimeout(timer)
        window.removeEventListener('online', done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = window.setTimeout(done, 1200)
      signal.addEventListener('abort', done)
      window.addEventListener('online', done)
    })
    signal.throwIfAborted()
    if (!navigator.onLine) throw error
    return fetch()
  }
}

// A change of video URL does not invalidate the provider's episode ID. Keep one
// successful response per provider for this player only. Realign for each new video.
export class DanmakuCache {
  private series = new Map<string | undefined, { key: string; reply: SeriesInfo }>()
  private rows = new Map<string | undefined, { episode: number; convert: number; items: Dan[]; warning?: string }>()

  async catalog(bgm: number, source: string | undefined, target: number, signal: AbortSignal, refresh: boolean) {
    const key = bgm + ':' + target
    const hit = this.series.get(source)
    if (!refresh && hit?.key === key) return hit.reply
    const number = source && source !== 'DanDanPlay' ? target : undefined
    const reply = await retryOnce(() => fetchDan<SeriesInfo>({ bgm, source, number }, signal), signal)
    if (!signal.aborted && reply.bangumi?.episodes.length)
      this.series.set(source, { key, reply })
    return reply
  }

  async comments(episode: number, convert: number, source: string | undefined, signal: AbortSignal, refresh: boolean) {
    const hit = this.rows.get(source)
    const previous = hit?.episode === episode && hit.convert === convert ? hit : undefined
    if (previous && !refresh) return previous
    const reply = await retryOnce(() => online(episode, convert, signal, source), signal)
    if (previous && reply.warning) {
      if (!previous.warning) return { items: previous.items, warning: reply.warning + '，保留完整弹幕' }
      if (previous.items.length >= reply.items.length) return previous
    }
    if (!signal.aborted && reply.items.length)
      this.rows.set(source, { episode, convert, items: reply.items, warning: reply.warning })
    return reply
  }
}
