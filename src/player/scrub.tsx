import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import type { Dan } from './text.ts'
import { usePreview } from './preview.ts'
import { prettyTime } from '../data/model.ts'
import { clamp, move, playerPoint, type Playback, type VideoRef } from './playback.ts'

export function useHeatCurve(density: Dan[] | undefined, offset: number, length: number) {
  return useMemo(() => {
    if (!density?.length || !length || !Number.isFinite(length)) return
    const bins = Array<number>(100).fill(0)
    for (const dot of density) {
      const index = Math.floor((dot.time + offset) * bins.length / length)
      if (index >= 0 && index < bins.length) bins[index]++
    }
    const peak = Math.max(...bins)
    if (!peak) return
    const heights = bins.map(count => 20 - 20 * Math.sqrt(count / peak))
    const segments = heights.map((y, i) => {
      const middle = (y + (heights[i + 1] ?? 20)) / 2
      return `Q${i + 0.5} ${y} ${i + 1} ${middle}`
    })
    return 'M0 20 ' + segments.join(' ') + ' L100 20'
  }, [density, offset, length])
}

export function Scrubber({ video, media, nativeHls, cache, lowMemory, time, length, buffer, controls, curve, preview }: {
  cache: Map<number, string>; lowMemory: boolean
  nativeHls?: boolean; curve?: string; preview?: (active: boolean) => void
  video: VideoRef; media?: Playback; time: number; length: number; buffer: number; controls: () => void
}) {
  const pointer = useRef<{ id: number; x: number; y: number; moved: boolean; onRail: boolean } | null>(null)
  const [target, setTarget] = useState<number | null>(null)
  const hovering = target != null
  useEffect(() => preview?.(hovering), [hovering, preview])
  const [drag, setDrag] = useState(false)
  const native = !!(nativeHls && media)
  const { frame, failed, nativeVideo } = usePreview(video, media, target, native, cache, lowMemory)
  const point = (e: PointerEvent<HTMLInputElement>) => {
    const { x, width } = playerPoint(e)
    return clamp(x / width, 0, 1) * length
  }
  const commit = (at: number) => {
    if (video.current) move(video.current, at)
    controls()
  }
  function cancel() {
    setTarget(null)
    setDrag(false)
    pointer.current = null
  }
  useEffect(() => {
    cancel()
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', cancel)
    }
  }, [media])
  const ratio = (at: number) => clamp(100 * at / (length || 1), 0, 100)
  const shown = drag && target != null ? target : time
  return <div className="scrubber">
    {curve && <svg aria-hidden="true" className="dan-curve" viewBox="0 0 100 20" preserveAspectRatio="none">
      <path d={curve} />
    </svg>}
    {target != null && length > 0 && <i className="seek-marker" style={{left: ratio(target) + '%'}} />}
    {target != null && length > 0 && <output className="seek-preview"
      aria-hidden="true" style={{'--seek-preview': ratio(target) + '%'} as CSSProperties}>
      {native && <video muted playsInline ref={nativeVideo} hidden={!frame} data-time={frame?.time} />}
      {frame?.url && <img alt="" data-time={frame.time} src={frame.url} />}
      {frame?.url && frame.time !== Math.floor(target) && <small className="preview-at">画面 {prettyTime(frame.time)}</small>}
      {media && !frame && <small>{failed ? '预览不可用' : '加载预览中…'}</small>}
      <span>{prettyTime(target)}</span>
    </output>}
    <input type="range" aria-label="播放进度" aria-valuetext={prettyTime(shown)} disabled={!length}
      min={0} max={length || 1} step={0.01} value={Math.min(shown, length)}
      // Touch fires a late change after pointerup, when the controlled value can still be stale.
      onInput={(e) => { if (pointer.current == null) commit(+e.currentTarget.value) }}
      onPointerDown={(e) => {
        if (!length || !e.isPrimary || e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        e.currentTarget.focus({preventScroll: true})
        e.currentTarget.setPointerCapture(e.pointerId)
        const { x, y, height } = playerPoint(e)
        const onRail = e.pointerType === 'mouse' || Math.abs(y - height / 2) <= 10
        pointer.current = { id: e.pointerId, x, y, moved: false, onRail }
        setDrag(true)
        if (onRail) setTarget(point(e))
        controls()
      }}
      onPointerEnter={e => {
        if (length && e.pointerType === 'mouse') setTarget(point(e))
      }}
      onPointerMove={(e) => {
        const start = pointer.current
        if (!length || (start?.id !== e.pointerId && e.pointerType !== 'mouse')) return
        if (start && !start.moved && e.pointerType !== 'mouse') {
          const { x, y } = playerPoint(e)
          const dx = Math.abs(x - start.x), dy = Math.abs(y - start.y)
          if (dy > 10 && dy > dx) return cancel()
          if (dx < 6) return
          start.moved = true
        }
        setTarget(point(e))
        if (start) controls()
      }}
      onPointerUp={(e) => {
        const start = pointer.current
        if (start?.id !== e.pointerId) return
        e.stopPropagation()
        if (!start.onRail && !start.moved) return cancel()
        const at = point(e)
        pointer.current = null
        setDrag(false)
        setTarget(e.pointerType === 'mouse' ? at : null)
        commit(at)
      }}
      onPointerLeave={() => { if (pointer.current == null) setTarget(null) }}
      onPointerCancel={cancel}
      onLostPointerCapture={e => { if (pointer.current?.id === e.pointerId) cancel() }}
      style={{'--pos': ratio(shown) + '%', '--buffer': ratio(buffer) + '%'} as CSSProperties}
    />
  </div>
}
