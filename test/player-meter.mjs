// Injected before the app starts. Keep only numbers, IDs and weak references to the objects under test.
export function installMeter({ scope, rule }) {
  const key = 'kazumi:library:' + scope + ':0'
  const counters = {
    saves: 0, snapshots: 0, payloads: 0, frames: 0, paints: 0, clears: 0, hiddenPaints: 0, detachedPaints: 0,
    observed: 0, attached: 0, previews: 0, destroyed: 0,
  }
  const timers = new Map(), frames = new Set(), urls = new Set(), actions = new Set()
  const later = window.setTimeout, repeat = window.setInterval
  const stop = window.clearTimeout, stopRepeat = window.clearInterval
  window.setTimeout = (fn, delay, ...args) => {
    if (typeof fn !== 'function') return later(fn, delay, ...args)
    const id = later(function (...values) {
      timers.delete(id)
      return fn.apply(this, values)
    }, delay, ...args)
    timers.set(id, 'timeout/' + (delay ?? 0))
    return id
  }
  window.setInterval = (fn, delay, ...args) => {
    const id = repeat(fn, delay, ...args)
    timers.set(id, 'interval/' + (delay ?? 0))
    return id
  }
  window.clearTimeout = id => { timers.delete(id); stop(id) }
  window.clearInterval = id => { timers.delete(id); stopRepeat(id) }
  const raf = window.requestAnimationFrame, cancel = window.cancelAnimationFrame
  window.requestAnimationFrame = callback => {
    const id = raf(time => {
      frames.delete(id)
      counters.frames++
      callback(time)
    })
    frames.add(id)
    return id
  }
  window.cancelAnimationFrame = id => { frames.delete(id); cancel(id) }
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL
  URL.createObjectURL = object => {
    const url = create(object)
    urls.add(url)
    return url
  }
  URL.revokeObjectURL = url => { urls.delete(url); revoke(url) }
  if (navigator.mediaSession) {
    const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession)
    navigator.mediaSession.setActionHandler = (name, fn) => {
      set(name, fn)
      if (fn) actions.add(name)
      else actions.delete(name)
    }
  }

  window.ResizeObserver = class extends ResizeObserver {
    targets = new WeakSet()
    count = 0
    observe(el, options) {
      super.observe(el, options)
      if (el.matches('canvas.barrage') && !this.targets.has(el)) {
        this.targets.add(el)
        this.count++
        counters.observed++
      }
    }
    unobserve(el) {
      super.unobserve(el)
      if (this.targets.delete(el)) {
        this.count--
        counters.observed--
      }
    }
    disconnect() {
      super.disconnect()
      counters.observed -= this.count
      this.count = 0
      this.targets = new WeakSet()
    }
  }
  const proto = CanvasRenderingContext2D.prototype
  const paint = proto.fillText, clear = proto.clearRect
  proto.fillText = function (...args) {
    if (this.canvas.matches('canvas.barrage')) {
      counters.paints++
      if (!this.canvas.isConnected) counters.detachedPaints++
      if (document.hidden) counters.hiddenPaints++
    }
    return paint.apply(this, args)
  }
  proto.clearRect = function (...args) {
    if (this.canvas.matches('canvas.barrage')) counters.clears++
    return clear.apply(this, args)
  }

  const write = Storage.prototype.setItem, stringify = JSON.stringify
  Storage.prototype.setItem = function (name, text) {
    write.call(this, name, text)
    if (name === key) counters.saves++
  }
  JSON.stringify = function (value, ...args) {
    // Count direct snapshot comparisons/persistence separately from the enclosing API request.
    if (value?.schema === 1 && value.history && value.items) counters.snapshots++
    if (value?.op === 'write' && value.data?.history) counters.payloads++
    return stringify(value, ...args)
  }
  let hidden = false
  Object.defineProperties(document, {
    hidden: { get: () => hidden },
    visibilityState: { get: () => hidden ? 'hidden' : 'visible' },
  })
  window.meter = {
    visibility(next) {
      hidden = next
      document.dispatchEvent(new Event('visibilitychange'))
    },
    stats() {
      return {
        ...counters, timers: [...timers.values()].sort(), raf: frames.size, blobs: urls.size,
        actions: actions.size, metadata: !!navigator.mediaSession?.metadata,
        videos: document.querySelectorAll('video').length, canvases: document.querySelectorAll('canvas.barrage').length,
      }
    },
    // Only install after the app has already requested HLS itself. The warm-up instance is excluded.
    async track(url) {
      const { default: Hls } = await import(url)
      const { attachMedia, destroy } = Hls.prototype
      const tracked = new WeakSet()
      this.hlsPrototype = Hls.prototype
      Hls.prototype.attachMedia = function (element) {
        if (!tracked.has(this)) {
          counters.attached++
          if (!element.isConnected) counters.previews++
          tracked.add(this)
        }
        return attachMedia.call(this, element)
      }
      Hls.prototype.destroy = function (...args) {
        if (tracked.delete(this)) counters.destroyed++
        return destroy.apply(this, args)
      }
    },
  }
  if (navigator.serviceWorker) Object.defineProperty(navigator.serviceWorker, 'register', {
    value: async () => ({ active: null, waiting: null, addEventListener() {} }),
  })
  localStorage.setItem('kazumi:rules-seeded:' + scope, 'true')
  localStorage.setItem('kazumi:rules:' + scope, JSON.stringify([rule]))
  localStorage.setItem('kazumi:prefs:' + scope, JSON.stringify({
    muted: true, autoNext: false, autoUpdate: false, controls: 10, background: true, resume: false,
  }))
}

// Query actual browser registrations so once handlers and AbortSignal removals are counted correctly.
export async function listeners(cdp) {
  const counts = {}
  const objectGroup = 'player-listeners'
  try {
    for (const expression of ['window', 'document']) {
      const { result } = await cdp.send('Runtime.evaluate', { expression, objectGroup })
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })
      for (const { type } of listeners) {
        const key = expression + '.' + type
        counts[key] = (counts[key] || 0) + 1
      }
    }
    return counts
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup })
  }
}

export async function census(cdp) {
  await cdp.send('HeapProfiler.collectGarbage')
  const { usedSize } = await cdp.send('Runtime.getHeapUsage')
  const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters')
  const counts = { heapBytes: usedSize, nodes, jsEventListeners }
  const objectGroup = 'player-census'
  for (const [name, expression] of Object.entries({
    videos: 'HTMLVideoElement.prototype', canvases: 'HTMLCanvasElement.prototype', hls: 'window.meter.hlsPrototype',
  })) {
    try {
      const { result } = await cdp.send('Runtime.evaluate', { expression, objectGroup })
      const { objects } = await cdp.send('Runtime.queryObjects', { prototypeObjectId: result.objectId, objectGroup })
      // HLS also exports subclasses. Their prototypes are not live players.
      const answer = await cdp.send('Runtime.callFunctionOn', {
        objectId: objects.objectId, returnByValue: true,
        functionDeclaration: 'function(){return this.filter(x => x !== x.constructor.prototype).length}',
      })
      if (answer.exceptionDetails) throw Error(answer.exceptionDetails.text)
      counts[name] = answer.result.value
    } finally {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup })
    }
  }
  return counts
}
