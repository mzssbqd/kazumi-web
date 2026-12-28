// Browser-to-backend checks with local generated video. Never fetch a real
// episode or a user's playback URL. Both implementations use the same bytes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium, webkit } from 'playwright'

export function clips(dir) {
  const generate = (...args) => execFileSync('ffmpeg', ['-loglevel', 'error', ...args], { cwd: dir })
  generate('-f', 'lavfi', '-i', 'testsrc2=s=480x270:r=24:d=8', '-an', '-pix_fmt', 'yuv420p',
    '-vcodec', 'libx264', '-preset', 'ultrafast', '-g', '24', '-movflags', '+faststart', 'sample.mp4')
  generate('-i', 'sample.mp4', '-c', 'copy', '-hls_time', '1', '-hls_list_size', '0', '-f', 'hls', 'sample.m3u8')
  const files = new Map(readdirSync(dir).filter(n => /^sample(?:\d+\.ts|\.mp4|\.m3u8)$/.test(n))
    .map(n => ['/watch/' + n, readFileSync(join(dir, n))]))
  return (req, res, path) => {
    const data = files.get(path)
    if (!data) return false
    const type = path.endsWith('.ts') ? 'video/mp2t' : path.endsWith('.mp4') ? 'video/mp4' : 'application/vnd.apple.mpegurl'
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
    const start = range ? +range[1] : 0
    const end = Math.min(data.length - 1, range?.[2] ? +range[2] : Infinity)
    if (start > end) {
      res.writeHead(416).end()
      return true
    }
    res.writeHead(range ? 206 : 200, {
      'content-type': type, 'content-length': end + 1 - start, 'accept-ranges': 'bytes',
      ...(range && { 'content-range': 'bytes ' + start + '-' + end + '/' + data.length }),
    })
    res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1))
    return true
  }
}

async function play(page, ext) {
  return page.evaluate(async ext => {
    const start = performance.now()
    const response = await fetch('/api/stream', { method: 'POST', headers: { 'content-type': 'application/json', 'x-kazumi': 'web' },
      body: JSON.stringify({ url: 'https://media.example.org/watch/sample.' + ext }) })
    if (!response.ok) throw Error('stream creation failed ' + response.status)
    const { url } = await response.json()
    const el = document.createElement('video')
    el.muted = true
    el.playsInline = true
    document.body.append(el)
    let hls
    const state = () => new Promise((ok, fail) => {
      const end = performance.now() + 10000
      function tick() {
        if (el.error) return fail(Error('media error ' + el.error.code))
        if (performance.now() > end) return fail(Error('video timeout at ' + el.currentTime))
        if (el.readyState >= 2 && el.currentTime > 0.1 && !el.seeking && !el.paused) return ok()
        setTimeout(tick, 25)
      }
      tick()
    })
    try {
      if (ext === 'm3u8' && !el.canPlayType('application/vnd.apple.mpegurl')) {
        if (!Hls.isSupported()) throw Error('HLS not supported')
        hls = new Hls({ enableWorker: false })
        hls.loadSource(url)
        hls.attachMedia(el)
      } else el.src = url
      await Promise.race([el.play(), new Promise((_, fail) => setTimeout(() => fail(Error('play timeout')), 10000))])
      await state()
      const first = performance.now() - start
      el.currentTime = 5.5
      await state()
      return { firstMs: Math.round(first), duration: el.duration, afterSeek: el.currentTime, width: el.videoWidth }
    } finally {
      hls?.destroy()
      el.pause()
      el.removeAttribute('src')
      el.load()
      el.remove()
    }
  }, ext)
}

export async function verifyPlayback(pair) {
  let checks = 0
  for (const [engine, phone] of [[chromium, false], [webkit, true]]) {
    const browser = await engine.launch({ headless: true, ...(!phone && { channel: process.env.CHROME_CHANNEL }) })
    try {
      for (const server of pair) {
        const origin = 'http://127.0.0.1:' + server.localPort
        const ctx = await browser.newContext({ serviceWorkers: 'block',
          ...(phone && { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }) })
        try {
          const page = await ctx.newPage()
          const external = []
          const served = []
          await ctx.route('**/*', route => {
            const u = new URL(route.request().url())
            if (u.origin !== origin) {
              external.push(u.origin)
              return route.abort()
            }
            if (u.pathname === '/player-test') return route.fulfill({ contentType: 'text/html',
              body: '<meta name="viewport" content="width=device-width"><body></body>' })
            if (u.pathname.startsWith('/media/')) served.push(u.pathname)
            return route.continue()
          })
          await page.goto(origin + '/player-test')
          await page.addScriptTag({ path: resolve('node_modules/hls.js/dist/hls.min.js') })
          for (const ext of ['mp4', 'm3u8']) {
            const result = await play(page, ext)
            assert.equal(result.width, 480)
            assert(result.duration >= 7.9 && result.duration < 8.2)
            assert(result.afterSeek >= 5.49)
            console.log(engine.name(), server.kind, ext, 'started and sought', result.firstMs + ' ms')
            checks++
          }
          assert.deepEqual(external, [])
          assert(served.every(s => /^\/media\/[\w-]{32}\/\d+\.\w+$/.test(s)))
        } finally { await ctx.close() }
      }
    } finally { await browser.close() }
  }
  return checks
}
