import { ruleURL } from '../rules/repository.ts'
import { cloud, hosted } from './prefs.ts'
import { getPrefs } from './store.ts'
import { logEvent } from './diagnostics.ts'
import { createContext, useCallback, useEffect, useState, useSyncExternalStore } from 'react'

const network = (fn: () => void) => {
  window.addEventListener('online', fn)
  window.addEventListener('offline', fn)
  return () => {
    window.removeEventListener('online', fn)
    window.removeEventListener('offline', fn)
  }
}
export const useOnline = () => useSyncExternalStore(network, () => navigator.onLine)
export function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
export class RequestError extends Error {
  status: number
  constructor(message: string, status: number, options?: ErrorOptions) {
    super(message, options)
    this.status = status
  }
}
export async function request<T>(action: string, payload: unknown = {}, signal?: AbortSignal,
  stream?: (body: ReadableStream<Uint8Array>) => Promise<T>): Promise<T> {
  const start = performance.now()
  let status = 0
  const rules = cloud && !(payload as { mirror?: boolean } | null)?.mirror && ruleURL(action, payload)
  try {
    const res = rules
      ? await fetch(rules, {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          signal:
            signal && typeof AbortSignal.any === 'function'
              ? AbortSignal.any([AbortSignal.timeout(14000), signal])
              : (signal ?? AbortSignal.timeout(14000)),
        })
      : await fetch('/api/' + action, {
          method: 'POST',
          ...(((cloud && action === 'webdav') || action === 'ask') && {
            redirect: 'error' as const, mode: 'same-origin' as const, cache: 'no-store' as const,
          }),
          // With no-referrer WebKit otherwise sends Origin: null for same-origin POSTs.
          ...(action === 'ask' && { referrerPolicy: 'same-origin' as const }),
          headers: {
            'content-type': 'application/json',
            'X-Kazumi': 'web',
            ...(stream && { accept: 'text/event-stream' }),
            ...(!hosted && getPrefs().catalogProxy && { 'X-Kazumi-Proxy': '1' }),
          },
          body: JSON.stringify(payload),
          signal,
        })
    status = res.status
    if (!res.ok) {
      if (rules) throw Error('规则仓库返回 HTTP ' + status + '，可在设置中切换镜像')
      const msg = await res.text()
      throw new RequestError(
        msg.startsWith('{')
          ? (JSON.parse(msg).error ?? '请求失败 ' + res.status)
          : '服务暂时不可用 (' + res.status + ')', status,
      )
    }
    const result = stream && res.body && res.headers.get('content-type')?.startsWith('text/event-stream')
      ? await stream(res.body) : await res.json()
    logEvent(action, 'HTTP ' + status, false, start)
    return result
  } catch (e) {
    if (!signal?.aborted)
      logEvent(
        action,
        status ? (status < 300 ? '响应格式错误' : 'HTTP ' + status) : '网络不可用',
        true,
        start,
      )
    if (!status && !signal?.aborted)
      throw new RequestError(
        navigator.onLine
          ? rules
            ? '无法连接规则仓库，可在设置中切换镜像'
            : hosted
              ? '暂时无法连接站点，请稍后重试'
              : '无法连接本机服务，请检查服务是否运行'
          : '设备已离线，可在离线缓存中继续观看',
        0, { cause: e },
      )
    throw e
  }
}
export function useData<T>(action: string, payload: unknown = {}, enabled = true, timeoutMs = 0) {
  return useQuery<unknown, T>(action, payload, enabled, timeoutMs)
}
export function useQuery<P, T>(
  action: string | ((params: P, signal: AbortSignal) => Promise<T>),
  payload: P, enabled = true, timeoutMs = 0,
) {
  const key = JSON.stringify(payload)
  const [refresh, setRefresh] = useState(0)
  const [state, set] = useState<{ key?: string; data?: T; error?: string }>({})
  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    set({})
    const timer = timeoutMs ? window.setTimeout(() => {
      ac.abort()
      set({ key, error: '读取资料超时，请检查网络后重试' })
    }, timeoutMs) : undefined
    const params = JSON.parse(key)
    const result = typeof action === 'string' ? request<T>(action, params, ac.signal) : action(params, ac.signal)
    result.then(
      (data) => {
        if (!ac.signal.aborted) set({ key, data })
      },
      (err) => {
        if (!ac.signal.aborted) set({ key, error: message(err) })
      },
    ).finally(() => window.clearTimeout(timer))
    return () => {
      window.clearTimeout(timer)
      ac.abort()
    }
  }, [action, key, enabled, refresh, timeoutMs])
  const result = state.key === key && enabled ? state : {}
  const retry = useCallback(() => setRefresh((v) => v + 1), [])
  return { ...result, loading: enabled && state.key !== key, retry }
}
export type Capabilities = {
  ai?: boolean
  proxy?: boolean
  danmaku?: boolean
  danmakuSource?: string
  danmakuProviders?: string[]
}
export const ServerCapabilities = createContext<ReturnType<typeof useData<Capabilities>> | null>(null)
export function saveFile(content: Blob | string, name: string, type = 'application/json') {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(typeof content === 'string' ? new Blob([content], { type }) : content)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}
