// npm run test:resources. One browser, one tab, no clock shim, outside requests or real account.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import { profileScope, profileStore } from '../server/profiles.ts'
import { watchKey } from '../src/data/model.ts'
import { app, source, show, rule, clip, serveMp4 } from './player-fixture.mjs'
import { installMeter, listeners, census } from './player-meter.mjs'

const { values: { reference } } = parseArgs({ options: { reference: { type: 'string' } } })
const dist = reference ? resolve(reference) : join(import.meta.dirname, '../.local/player-resources')
const rounds = Number(process.env.ROUNDS ?? 70)
assert(Number.isSafeInteger(rounds) && rounds > 0)
const size = 512
const user = 'isolated-player-test', scope = profileScope(user)
const key = 'kazumi:library:' + scope + ':0'
const { sample, playlist, fragments } = clip()
const chapters = ['m3u8', 'mp4'].map(ext => '<ul>' + [1, 2].map(ep =>
  '<a href="/video' + ep + '.' + ext + '">第' + ep + '集</a>').join('') + '</ul>').join('')
const headers = { 'Access-Control-Allow-Origin': '*' }
const history = Object.fromEntries(Array.from({ length: size }, (_, episode) => {
  const previous = { ...show, id: 8888888, title: '测试历史', eps: size }
  const entry = { source: '/previous', road: 0, episode, rule: rule.name, title: previous.title, label: String(episode + 1) }
  return [watchKey(previous.id, entry), { entry, show: previous, seconds: 5, duration: 60, complete: false, at: episode + 1 }]
}))
const assets = new Map(), flights = new Set(), errors = []
const requests = { playerRequests: 0, catalog: 0, comments: 0, reads: 0, writes: 0, conflicts: 0 }
let sparse = true, race = false, hold
const directory = mkdtempSync(join(tmpdir(), 'kazumi-player-'))
const store = profileStore(directory)
const read = () => store(user, { op: 'read' })
async function profile(route, cmd) {
  if (cmd.op === 'identity') return route.fulfill({ json: { scope } })
  assert(['read', 'write'].includes(cmd.op))
  if (cmd.op === 'write') {
    requests.writes++
    if (race) {
      // Commit a change from a second device between the version check and the player write.
      race = false
      const other = await read()
      const id = Object.keys(history)[requests.conflicts % size]
      other.data.history[id] = history[id] = {
        ...history[id], seconds: 36, at: Date.now(), deleted: requests.conflicts % 2 === 1,
      }
      await store(user, { op: 'write', scope, revision: other.revision, data: other.data })
    }
  } else requests.reads++
  try {
    return route.fulfill({ json: await store(user, cmd) })
  } catch (error) {
    if (error.status !== 409) throw error
    requests.conflicts++
    return route.fulfill({ status: 409, json: { error: 'fixture revision conflict' } })
  }
}

async function serve(route) {
  const req = route.request(), url = new URL(req.url())
  const path = url.pathname.slice(1)
  if (hold?.path === path && (path !== 'api/danmaku' || req.postDataJSON().episode === 1002)) {
    hold.hit.resolve(req)
    await hold.release.promise
  }
  if (url.origin === app) {
    if (path === 'api/profile') return profile(route, req.postDataJSON())
    if (path === 'api/capabilities') return route.fulfill({ json: { danmaku: true } })
    if (path === 'api/detail') return route.fulfill({ json: show })
    if (path === 'api/document') {
      const target = new URL(req.postDataJSON().url)
      assert.equal(target.origin, source)
      assert(['/search', '/chapters'].includes(target.pathname))
      const content = target.pathname === '/search'
        ? '<li><span>模拟作品</span><a href="/chapters"></a></li>' : chapters
      return route.fulfill({ json: { url: target.href, mime: 'text/html', content } })
    }
    if (path === 'api/danmaku') {
      const q = req.postDataJSON()
      if (q.bgm === show.id) {
        requests.catalog++
        const episodes = [1, 2].map(id => ({ episodeId: id + 1000, episodeTitle: '第' + id + '集' }))
        return route.fulfill({ json: { bangumi: { episodes } } })
      }
      assert([1001, 1002].includes(q.episode))
      requests.comments++
      const comments = Array.from({ length: sparse ? 2 : 720 }, (_, i) => ({
        p: (sparse ? 45 + i : i / 12) + ',1,16777215,Bilibili', m: '测试弹幕' + q.episode + '-' + i,
      }))
      return route.fulfill({ json: { comments } })
    }
    if (!path || /^(assets\/|symbol\.svg$|fonts\/|manifest\.webmanifest$)/.test(path)) {
      const file = join(dist, path || 'index.html')
      if (/\.(js|css)$/.test(path)) {
        const asset = assets.get(path) ?? { requests: 0, bytes: statSync(file).size }
        asset.requests++
        assets.set(path, asset)
      }
      return route.fulfill({ path: file })
    }
  }
  if (url.origin === source) {
    if (path.endsWith('.m3u8')) return route.fulfill({ headers, contentType: 'application/vnd.apple.mpegurl', body: playlist })
    if (fragments.has(path)) return route.fulfill({ headers, contentType: 'video/mp2t', body: fragments.get(path) })
    if (path.endsWith('.mp4')) return serveMp4(route, sample, headers)
  }
  throw Error('Unexpected fixture request ' + url.origin + '/' + path)
}

let browser, page, cdp
const stats = async () => ({ ...await page.evaluate(() => window.meter.stats()), ...requests, pending: flights.size })
const go = path => page.evaluate(path => { location.hash = '#/' + path }, path)
const playing = type => page.waitForFunction(type => {
  const video = document.querySelector('.stage video')
  return video?.readyState >= 2 && video.currentSrc.includes(type) && !video.paused && video.currentTime > 0.06
}, type)
const painted = n => page.waitForFunction(n => window.meter.stats().paints > n, n)
const enter = () => go('play/' + show.id + '?ep=0')
const next = () => page.locator('.chapter-list').getByText('第2集').click()
const curve = () => page.locator('.dan-curve path').waitFor()
const polling = () => page.waitForFunction(() => window.meter.stats().timers.includes('timeout/1000'))
const asset = name => [...assets.keys()].find(path => path.startsWith('assets/' + name + '-') && path.endsWith('.js'))
const result = { reference: !!reference, rounds, seeded: size, checkedExits: 0, checkpoints: [], cancelled: [] }
const delta = (a, b, fields) => Object.fromEntries(fields.map(k => [k, b[k] - a[k]]))

async function steadyPlayback() {
  await enter()
  await playing('blob:')
  await curve()
  await page.waitForFunction(() => document.querySelector('.stage video')?.currentTime > 0.65)
  const sample = async () => ({ ...await page.evaluate(() => ({
    ...window.meter.stats(), seconds: document.querySelector('.stage video').currentTime, ms: performance.now(),
  })), writes: requests.writes })
  const start = await sample()
  await page.waitForFunction(t => document.querySelector('.stage video')?.currentTime >= t, start.seconds + 30,
    { timeout: 45000, polling: 90 })
  const end = await sample()
  const elapsed = delta(start, end, ['seconds', 'ms', 'frames', 'paints', 'clears', 'saves', 'snapshots', 'payloads', 'writes'])
  result.steady = elapsed
  assert.equal(elapsed.paints, 0)
  if (!reference) {
    assert.equal(elapsed.clears, 0)
    assert(elapsed.saves <= Math.ceil(elapsed.ms / 4500) && elapsed.saves >= Math.floor(elapsed.ms / 5000))
    assert.equal(elapsed.snapshots, elapsed.saves)
  }
  // A sleeping canvas must wake for the first visible comments.
  await page.evaluate(() => { document.querySelector('.stage video').currentTime = 46 })
  await painted(end.paints)
  assert(asset('hls'))
  await page.evaluate(url => window.meter.track(url), app + '/' + asset('hls'))
  sparse = false
}

async function historyCheck(since = 0) {
  const local = await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key)
  const { data } = await read()
  for (const [id, row] of Object.entries(history)) assert.deepEqual(data.history[id], row, id)
  const progress = Object.values(data.history).filter(row => row.show.id === show.id)
  assert.deepEqual(progress.map(row => [row.entry.road, row.entry.episode]).sort(), [[0, 0], [0, 1], [1, 1]])
  for (const item of progress) {
    assert(item.seconds > 0 && Math.abs(item.duration - 60) < 1)
    assert(item.at >= since, 'stale progress for ' + watchKey(show.id, item.entry))
  }
  assert.equal(Object.keys(data.history).length, size + 3)
  assert.deepEqual(local, data)
  return Object.keys(local.history).length
}

async function leave(label, checkpoint = false) {
  await go('downloads')
  await page.locator('.downloads').waitFor()
  // Navigation restores scroll in the next frame, even when no progress save is pending.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
  await polling()
  const after = await stats()
  assert.deepEqual(await listeners(cdp), result.resting.listeners, label + ': global listener drift')
  assert.deepEqual(after.timers, result.resting.timers, label + ': outstanding timer')
  for (const name of ['observed', 'raf', 'blobs', 'actions', 'videos', 'canvases', 'pending', 'detachedPaints'])
    assert.equal(after[name], 0, label + ': ' + name)
  assert.equal(after.metadata, false)
  assert.equal(after.attached, after.destroyed)
  if (!reference) assert.equal(after.hiddenPaints, 0)
  if (checkpoint) {
    const live = await census(cdp)
    for (const name of ['videos', 'canvases', 'hls']) assert.equal(live[name], 0, label + ': retained ' + name)
    result.checkpoints.push({ label, ...live })
  }
  result.checkedExits++
  return after
}

async function exercise() {
  const warm = await leave('warm', true)
  let after = warm
  for (let round = 1; round <= rounds; round++) {
    const started = Date.now()
    if (round % 5 === 0) race = true
    await enter()
    await playing('blob:')
    await painted(after.paints)
    await curve()
    const hidden = await page.evaluate(() => {
      const before = window.meter.stats()
      window.meter.visibility(true)
      return window.meter.stats().saves - before.saves
    })
    assert.equal(hidden, 1, 'flush progress on hide')
    await sleep(90)
    const { paints } = await stats()
    await page.evaluate(() => window.meter.visibility(false))
    await painted(paints)
    await page.getByRole('slider', { name: '播放进度' }).hover()
    await page.locator('.seek-preview img').waitFor()
    if (round === 1) {
      result.preview = await census(cdp)
      const active = await stats()
      assert.equal(result.preview.hls, 2)
      assert(result.preview.videos >= 2 && result.preview.canvases >= 1)
      assert(active.observed === 1 && active.blobs >= 2 && active.timers.length > warm.timers.length)
      assert.notDeepEqual(await listeners(cdp), result.resting.listeners)
    }
    await next()
    await page.waitForFunction(() => document.querySelector('.chapter-list [aria-pressed=true]')?.innerText === '第2集')
    await playing('blob:')
    await curve()
    await page.locator('.stage video').first().evaluate(v => v.dispatchEvent(new Event('error')))
    await playing('/video2.mp4')
    await curve()
    const checkpoint = round === 1 || round === rounds || round % 10 === 0
    const last = after
    after = await leave(round, checkpoint)
    assert.equal(after.previews - last.previews, 1)
    assert.equal(after.attached - last.attached, 3)
    if (!reference) {
      assert.equal(after.catalog - last.catalog, 2)
      assert.equal(after.comments - last.comments, 2)
    }
    if (checkpoint) result.historyRows = await historyCheck(started)
  }
  result.cycles = delta(warm, after, ['attached', 'destroyed', 'previews', 'catalog', 'comments', 'saves',
    'snapshots', 'reads', 'writes', 'conflicts', 'hiddenPaints', 'detachedPaints'])
  assert.equal(result.cycles.conflicts, Math.floor(rounds / 5))
  assert(!race)
}

async function leavePending(path) {
  const before = await stats()
  hold = { path, hit: Promise.withResolvers(), release: Promise.withResolvers() }
  await enter()
  if (path === 'api/danmaku') {
    await playing('blob:')
    await painted(before.paints)
    await next()
  }
  const pending = await Promise.race([hold.hit.promise, new Promise((_, reject) =>
    setTimeout(() => reject(Error('Missing fixture request ' + path)), 7000).unref())])
  const cancelled = page.waitForEvent('requestfailed', req => req === pending)
  // A response stays withheld until the browser actually aborts it.
  await Promise.all([cancelled, leave(path, true)])
  hold.release.resolve()
  hold = undefined
  result.cancelled.push(path)
}

async function run() {
  await store(user, { op: 'write', scope, revision: 0, data: { schema: 1, items: {}, history, cleared: 0 } })
  browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL })
  result.browser = browser.version()
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1240, height: 806 } })
  page = await ctx.newPage()
  page.setDefaultTimeout(7000)
  cdp = await ctx.newCDPSession(page)
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin === source || /\/api\/(danmaku|document|detail)$/.test(url.pathname)) {
      requests.playerRequests++
      flights.add(request)
    }
  })
  page.on('requestfailed', req => flights.delete(req))
  page.on('requestfinished', req => flights.delete(req))
  await page.addInitScript(installMeter, { scope, rule })
  await ctx.route('**/*', async route => {
    try {
      await serve(route)
    } catch (error) {
      errors.push(error.message)
      await route.abort()
    }
  })
  await page.goto(app + '/#/downloads', { waitUntil: 'networkidle' })
  await page.locator('.downloads').waitFor()
  await polling()
  result.resting = { timers: (await stats()).timers, listeners: await listeners(cdp) }
  assert.deepEqual(result.resting.timers, ['timeout/1000'])
  result.initialBytes = [...assets.values()].reduce((sum, item) => sum + item.bytes, 0)
  assert(!asset('watch') && !asset('hls'))
  await steadyPlayback()
  await exercise()
  for (const path of ['api/document', 'video1.m3u8', 'api/danmaku']) await leavePending(path)
  const before = await stats()
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await sleep(1400)
  const idle = await stats()
  result.idle = delta(before, idle, ['playerRequests', 'attached', 'paints', 'saves', 'writes'])
  for (const [name, count] of Object.entries(result.idle)) assert.equal(count, 0, name)
  assert.equal(idle.pending, 0)
  assert.deepEqual(await listeners(cdp), result.resting.listeners)
  await historyCheck()
  if (!reference) assert(asset('watch'))
  for (const [file, asset] of assets) assert.equal(asset.requests, 1, file)
  result.assets = Object.fromEntries(assets)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify(result, null, 2))
}

try {
  await run()
} catch (error) {
  console.error({ errors, requests, completed: result.checkpoints.at(-1)?.label })
  throw error
} finally {
  hold?.release.resolve()
  await browser?.close()
  rmSync(directory, { recursive: true, force: true })
}
