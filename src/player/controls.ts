import { useCallback, useRef, useState, useEffect, useEffectEvent, type PointerEvent as Pointer } from 'react'
import { prettyTime } from '../data/model.ts'
import { usePrefs, updatePrefs, getPrefs, notify } from '../data/store.ts'
import type { Shortcut } from '../data/prefs.ts'
import { clamp, move, play, pip, playerPoint, screenShot, speedRange, type Playback, type VideoRef } from './playback.ts'

const holdDelay = 470

type Feedback = string | { rate: number } | { seek: number }

type Gesture = {
  id: number
  x: number
  y: number
  revealOnly: boolean
  right: boolean
  at: number
  volume: number
  brightness: number
  rate?: number
  action?: 'scrub' | 'light' | 'volume' | 'hold' | 'ignore'
  target?: number
}

type Tap = { at: number; x: number; y: number; zone: number; visible: boolean }

function touchScreen() {
  return matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0
}

export function useInteraction(
  video: VideoRef,
  title: string,
  media: Playback | undefined,
  paused: boolean,
  next?: () => void,
  prev?: () => void,
) {
  const stage = useRef<HTMLDivElement>(null)
  const prefs = usePrefs()
  const [mode, setMode] = useState<'inline' | 'web' | 'browser'>('inline'),
    [shown, show] = useState(true),
    [info, hud] = useState<Feedback>(''),
    [brightness, brighten] = useState(1)
  const full = mode !== 'inline'
  const hintTimer = useRef(0),
    hideTimer = useRef(0),
    hold = useRef(0),
    single = useRef(0),
    lastClick = useRef(0),
    lastTap = useRef<Tap | null>(null)
  const touch = useRef<Gesture | null>(null)
  const flash = (feedback: Feedback) => {
    hud(feedback)
    clearTimeout(hintTimer.current)
    hintTimer.current = window.setTimeout(() => hud(''), 1050)
  }
  const controls = useCallback((visible = true) => {
    show(visible)
    clearTimeout(hideTimer.current)
    if (visible && video.current && !video.current.paused)
      hideTimer.current = window.setTimeout(() => show(false), getPrefs().controls * 1000)
  }, [video])
  const toggle = () => {
    const v = video.current
    if (!v || !media) return
    if (v.paused) play(v)
    else v.pause()
  }
  async function browserFullscreen() {
    const frame = stage.current
    if (!frame) return
    try {
      await frame.requestFullscreen()
    } catch {
      if (stage.current === frame) setMode('web')
    }
  }
  function systemFullscreen() {
    const v = video.current
    if (!v?.webkitEnterFullscreen) return browserFullscreen()
    if (!v.readyState) return flash('视频加载后再试全屏')
    if (v.webkitSupportsFullscreen === false) return flash('当前视频不支持系统全屏')
    try {
      v.webkitEnterFullscreen()
      setMode('inline')
    } catch {
      flash('系统全屏未能打开')
    }
  }
  async function fullscreen() {
    if (!stage.current) return
    if (document.fullscreenElement === stage.current) {
      try {
        await document.exitFullscreen()
      } catch {
        if (document.fullscreenElement === stage.current) flash('请用浏览器的退出全屏按钮')
      }
    } else if (full) {
      setMode('inline')
    } else if (touchScreen() || !document.fullscreenEnabled || !stage.current.requestFullscreen) {
      // Keep the same inline video and overlays, even when the phone cannot rotate.
      setMode('web')
    } else await browserFullscreen()
  }
  useEffect(() => {
    const frame = stage.current
    const update = () => setMode(document.fullscreenElement === frame ? 'browser' : 'inline')
    const returned = (event: Event) => {
      if (event.target === video.current) controls()
    }
    // pointerup can reveal a button directly under the finger. Suppress only
    // the compatibility click from that touch, including on the rotated rail.
    const consumed = (event: TouchEvent) => {
      if (event.cancelable && event.target instanceof Element &&
          event.target.matches('.gesture-pad, .scrubber input')) event.preventDefault()
    }
    frame?.addEventListener('touchend', consumed, { passive: false })
    frame?.addEventListener('webkitendfullscreen', returned, true)
    document.addEventListener('fullscreenchange', update)
    return () => {
      frame?.removeEventListener('touchend', consumed)
      frame?.removeEventListener('webkitendfullscreen', returned, true)
      document.removeEventListener('fullscreenchange', update)
    }
  }, [video, controls])
  useEffect(() => {
    if (mode !== 'web') return
    // Consume a system Back request without adding a duplicate episode to history.
    const { CloseWatcher } = window as Window & {
      CloseWatcher?: new () => EventTarget & { destroy: () => void }
    }
    const watcher = CloseWatcher && new CloseWatcher()
    watcher?.addEventListener('close', () => setMode('inline'))
    return () => watcher?.destroy()
  }, [mode])
  useEffect(() => {
    controls()
    return () => clearTimeout(hideTimer.current)
  }, [paused, prefs.controls, mode, media, controls])
  useEffect(() => {
    const v = video.current
    const cancel = () => {
      const current = touch.current
      touch.current = null
      if (v && current?.rate !== undefined) v.playbackRate = current.rate
      lastTap.current = null
      lastClick.current = 0
      clearTimeout(single.current)
      clearTimeout(hold.current)
      clearTimeout(hintTimer.current)
      hud('')
    }
    window.addEventListener('blur', cancel)
    window.addEventListener('pagehide', cancel)
    document.addEventListener('visibilitychange', cancel)
    return () => {
      cancel()
      window.removeEventListener('blur', cancel)
      window.removeEventListener('pagehide', cancel)
      document.removeEventListener('visibilitychange', cancel)
    }
  }, [video, media, mode])
  const seek = (d: number, reveal = true) => {
    if (!video.current) return
    move(video.current, video.current.currentTime + d)
    flash({ seek: d })
    if (reveal) controls()
  }
  function volume(value: number) {
    const vol = Math.round(clamp(value, 0, 1) * 100) / 100
    const v = video.current
    if (v) {
      v.volume = vol
      if (Math.abs(v.volume - vol) > 0.01) return flash('请用设备音量键调节')
    }
    updatePrefs({ volume: vol, muted: !vol })
    flash('音量 ' + Math.round(vol * 100) + '%')
  }
  function speed(delta: number) {
    const speed = clamp(getPrefs().speed + delta, speedRange.min, speedRange.max)
    updatePrefs({ speed })
    flash('速度 ' + speed + '×')
  }
  function action(key: Shortcut) {
    const p = getPrefs()
    if (!video.current) return
    switch (key) {
      case 'toggle':
        toggle()
        break
      case 'forward':
        seek(p.seek)
        break
      case 'rewind':
        seek(-p.seek)
        break
      case 'quieter':
        volume(p.volume - 0.05)
        break
      case 'louder':
        volume(p.volume + 0.05)
        break
      case 'mute':
        updatePrefs({ muted: !p.muted })
        break
      case 'full':
        void fullscreen()
        break
      case 'danmaku':
        updatePrefs({ danmaku: !p.danmaku })
        flash(!p.danmaku ? '弹幕开启' : '弹幕关闭')
        break
      case 'pip':
        void pip(video.current)
        break
      case 'screenshot':
        screenShot(video.current, title)
        break
      case 'next':
        if (next) next()
        else notify('已经是最后一集')
        break
      case 'previous':
        if (prev) prev()
        else notify('已经是第一集')
        break
      case 'speedUp':
        speed(speedRange.step)
        break
      case 'speedDown':
        speed(-speedRange.step)
        break
    }
    controls()
  }
  function startHold(v: HTMLVideoElement) {
    clearTimeout(hintTimer.current)
    v.playbackRate = getPrefs().holdSpeed
    hud({ rate: v.playbackRate })
  }
  const runShortcut = useEffectEvent(action)
  useEffect(() => {
    if (!media && !full) return
    let pending: { code: string; key: Shortcut; timer: number; rate?: number } | undefined
    function release(e?: KeyboardEvent) {
      if (!pending || (e && e.code !== pending.code)) return
      const { timer, rate, key } = pending
      pending = undefined
      clearTimeout(timer)
      if (rate !== undefined) {
        if (video.current) video.current.playbackRate = rate
        hud('')
      } else if (e) runShortcut(key)
    }
    const cancel = () => release()
    function keys(e: KeyboardEvent) {
      if (
        document.querySelector('dialog[open]') ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.defaultPrevented
      )
        return
      if (e.key === 'Escape' && mode === 'web') {
        e.preventDefault()
        setMode('inline')
        return
      }
      if (!media) return
      if (
        e.target instanceof HTMLElement &&
        e.target.closest('select,input,textarea,[contenteditable],button:focus-visible,a:focus-visible')
      )
        return
      const { shortcuts } = getPrefs()
      const key = (Object.keys(shortcuts) as Shortcut[]).find((k) => shortcuts[k] === e.code)
      if (!key) return
      e.preventDefault()
      if (key === 'rewind' || key === 'forward') {
        if (e.repeat || pending) return
        // Defer the seek until keyup so holding never skips the first step.
        const timer = window.setTimeout(() => {
          if (!pending || !video.current) return
          pending.rate = video.current.playbackRate
          startHold(video.current)
        }, holdDelay)
        pending = { code: e.code, key, timer }
      } else if (!e.repeat || key === 'quieter' || key === 'louder') runShortcut(key)
    }
    window.addEventListener('keydown', keys)
    window.addEventListener('keyup', release)
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', cancel)
    return () => {
      cancel()
      window.removeEventListener('keydown', keys)
      window.removeEventListener('keyup', release)
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', cancel)
    }
  }, [media, mode, video])
  function down(e: Pointer) {
    const v = video.current
    if (!media || !v || !e.isPrimary || e.button !== 0) return
    const { x, y, width, height } = playerPoint(e)
    e.currentTarget.setPointerCapture(e.pointerId)
    const cur: Gesture = {
      id: e.pointerId, x, y,
      // A finger looking for the hidden timeline must not start a blind seek.
      revealOnly: !shown && e.pointerType !== 'mouse' && y >= height - Math.min(height * 0.32, 86),
      at: v.currentTime,
      brightness,
      volume: prefs.volume,
      right: x > width / 2,
    }
    touch.current = cur
    if (!prefs.gestures || v.paused || cur.revealOnly) return
    hold.current = window.setTimeout(() => {
      if (touch.current === cur && !cur.action && !v.paused) {
        cur.action = 'hold'
        cur.rate = v.playbackRate
        startHold(v)
      }
    }, holdDelay)
  }
  function drag(e: Pointer) {
    const cur = touch.current,
      v = video.current
    if (!v || !cur || cur.id !== e.pointerId || cur.action === 'hold' || cur.action === 'ignore') return
    const { x, y, width, height } = playerPoint(e)
    const dx = x - cur.x, dy = cur.y - y
    const horizontal = Math.abs(dx), vertical = Math.abs(dy)
    if (!cur.action && Math.max(horizontal, vertical) < (e.pointerType === 'mouse' ? 10 : 18)) return
    clearTimeout(hold.current)
    if (!cur.action) {
      if (cur.revealOnly || !prefs.gestures) cur.action = 'ignore'
      else if (horizontal > vertical * 1.35) cur.action = 'scrub'
      else if (full && vertical > horizontal * 1.35) cur.action = cur.right ? 'volume' : 'light'
      else cur.action = 'ignore'
    }
    if (cur.action === 'scrub' && Number.isFinite(v.duration)) {
      const n = clamp(cur.at + (dx / width) * Math.min(180, v.duration), 0, v.duration)
      cur.target = n
      flash(prettyTime(n) + ' / ' + prettyTime(v.duration))
    } else if (cur.action === 'light') {
      const light = clamp(cur.brightness + dy / height, 0.1, 1)
      brighten(light)
      flash('画面亮度 ' + Math.round(light * 100) + '%')
    } else if (cur.action === 'volume') volume(cur.volume + dy / height)
  }
  function up(e: Pointer) {
    const cur = touch.current,
      v = video.current
    if (!cur || cur.id !== e.pointerId || !v) return
    clearTimeout(hold.current)
    touch.current = null
    const previous = lastTap.current
    lastTap.current = null
    if (cur.rate !== undefined) {
      v.playbackRate = cur.rate
      hud('')
      return
    }
    if (e.type !== 'pointerup') return
    if (cur.revealOnly) return controls()
    if (cur.target !== undefined) {
      move(v, cur.target)
      controls()
      return
    }
    if (cur.action) return
    const at = performance.now()
    if (e.pointerType === 'mouse') {
      if (lastClick.current && at - lastClick.current < 260) {
        clearTimeout(single.current)
        void fullscreen()
        lastClick.current = 0
      } else {
        lastClick.current = at
        single.current = window.setTimeout(toggle, 265)
      }
      return
    }

    const { x, y, width } = playerPoint(e)
    const zone = x < width / 3 ? -1 : x > width * 2 / 3 ? 1 : 0
    if (prefs.gestures && previous && at - previous.at < 280 && zone === previous.zone &&
        Math.hypot(x - previous.x, y - previous.y) < 48) {
      if (!zone) toggle()
      else {
        seek(zone * prefs.seek, false)
        controls(previous.visible)
      }
    } else {
      lastTap.current = { at, x, y, zone, visible: shown }
      controls(!shown)
    }
  }
  return {
    stage,
    full,
    show: shown,
    controls,
    info,
    brightness,
    toggle,
    action,
    fullscreen,
    systemFullscreen: touchScreen() && mode !== 'browser' &&
      (video.current?.webkitEnterFullscreen || document.fullscreenEnabled) ? systemFullscreen : undefined,
    landscape: full && touchScreen(),
    gestures: {
      onPointerDown: down,
      onPointerMove: drag,
      onPointerCancel: up,
      onLostPointerCapture: up,
      onPointerUp: up,
      onContextMenu: (e: { preventDefault: () => void }) => e.preventDefault(),
    },
  }
}
