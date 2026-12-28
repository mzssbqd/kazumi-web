// Explicit opt-in only. The paired services receive no user environment,
// provider keys, cookies or imported rules. Only public reference data and
// the repository's MDN example are used. Keep response bodies out of logs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import rule from './fixtures/mdn-video.json' with { type: 'json' }

const providers = new Map([['Bilibili', 400602], ['Animeko', 975], ['Gamer', 139408], ['爱奇艺', 975]])
const feeds = process.argv[2] === '--danmaku'
const titles = process.argv[2] === '--search'
const series = process.argv[2] === '--series'
const order = process.env.LIVE_ORDER ?? 'parallel'
assert(order === 'parallel' || ((titles || series) && ['node-first', 'go-first'].includes(order)),
  'For --search or --series, LIVE_ORDER may also be node-first or go-first')
const selected = process.argv.slice(3)
assert(!process.argv[2] || feeds || titles || series, 'Use go:live [-- --series | --search | --danmaku [provider...]]')
assert((!selected.length || feeds) && selected.every(name => providers.has(name)), 'Unknown public danmaku provider')
const publicOrigin = 'https://player.example.org'
const program = resolve('.local', process.platform === 'win32' ? 'kazumi.exe' : 'kazumi')
assert(existsSync(program) && existsSync('dist/version.json'), 'Run npm run go:build first')
const home = mkdtempSync(join(tmpdir(), 'kazumi-public-'))
const children = [], samples = []

async function start(go) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(ok => socket.close(ok))
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, PORT: String(port) }
  let args = go ? [] : ['server/index.ts']
  if (feeds) {
    // Exercise the private-site handlers without accessing an account or
    // starting the daily prefetch. Both listeners are loopback-only.
    env.KAZUMI_CATALOG = 'official'
    if (go) {
      env.KAZUMI_PUBLIC_ORIGIN = publicOrigin
      args = ['--cloud', '--prewarm=false']
    } else {
      args = ['--input-type=module', '-e', `
        import { makeServer } from './server/index.ts'
        makeServer({ origin: '${publicOrigin}' }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'))
      `]
    }
  }
  const child = spawn(go ? program : process.execPath, args, {
    env, cwd: go ? home : process.cwd(), stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) })
  const origin = 'http://127.0.0.1:' + port
  return {
    feed: data => publicFeed(port, data),
    async api(action, body, signal) {
      const res = await fetch(origin + '/api/' + action, {
        method: 'POST', body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(20000),
        headers: { origin, 'x-kazumi': 'web', 'content-type': 'application/json' },
      })
      if (!res.ok) {
        const limited = /\b429\b/.test(await res.text())
        throw Object.assign(Error('HTTP ' + res.status + (limited ? ' upstream 429' : '')), {status: res.status})
      }
      return res.json()
    },
    async range(path) {
      assert.match(path, /^\/media\/[\w-]{32}\/0(?:\.\w+)?$/)
      const res = await fetch(origin + path, {
        signal: AbortSignal.timeout(20000), headers: { range: 'bytes=0-4095', 'accept-encoding': 'identity' },
      })
      if (res.status !== 206 || !/^bytes 0-4095\/\d+$/.test(res.headers.get('content-range'))) {
        await res.body?.cancel()
        throw Error('Range HTTP ' + res.status)
      }
      const bytes = Buffer.from(await res.arrayBuffer())
      assert.equal(bytes.length, 4096)
      return createHash('sha256').update(bytes).digest('hex')
    },
  }
}

async function publicFeed(port, data) {
  const body = JSON.stringify(data)
  const req = request({
    host: '127.0.0.1', port, path: '/api/danmaku', method: 'POST', signal: AbortSignal.timeout(29000),
    headers: {
      host: new URL(publicOrigin).host, origin: publicOrigin, 'x-forwarded-proto': 'https', 'x-kazumi': 'web',
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'accept-encoding': 'gzip',
    },
  })
  const response = once(req, 'response')
  req.end(body)
  const [res] = await response
  const chunks = []
  for await (const b of res) chunks.push(b)
  const bytes = Buffer.concat(chunks)
  const result = JSON.parse(res.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes)
  if (res.statusCode !== 200) {
    const status = String(result.error).match(/\b[45]\d\d\b/)?.[0]
    throw Error('HTTP ' + res.statusCode + (status ? ' upstream ' + status : ''))
  }
  return result
}

async function checkFeeds(pair) {
  for (const [source, bgm] of providers) {
    if (selected.length && !selected.includes(source)) continue
    const replies = await compare(pair, source + ' season', s => s.feed({ source, bgm }),
      data => data.bangumi?.episodes?.length)
    const ids = replies.map(r => r.data?.bangumi?.episodes?.map(e => e.episodeId) ?? [])
    const episode = ids[0].find(id => Number.isSafeInteger(id) && id > 0 && ids[1].includes(id))
    if (!episode) {
      process.exitCode = 1
      console.error(source, 'no common episode to compare')
      continue
    }
    await compare(pair, source + ' feed', s => s.feed({ source, episode }),
      data => data.comments?.length ?? data.xml?.match(/<d p=/g)?.length)
  }
}

// Report a partial HTTP 200 as a failed sample even if both servers agree.
function requireMainArcs(ids) {
  if (![43558, 85631, 150490, 235128, 332261].every(id => ids.includes(id)))
    throw Object.assign(Error('Missing series entries'), { name: 'SeriesIncomplete' })
}

async function compare(pair, name, run, size) {
  async function measure(server) {
    const start = performance.now()
    try {
      const data = await run(server)
      const ms = Math.round(performance.now() - start)
      const count = size?.(data)
      return { ok: !size || count > 0, ms, count, data }
    } catch (e) {
      return { ok: false, ms: Math.round(performance.now() - start),
        error: /^(?:Range )?HTTP \d+(?: upstream \d{3})?$/.test(e.message) ? e.message : e.name }
    }
  }
  // Simultaneous searches can share an upstream per-client queue. Allow
  // spaced pairs with alternating order while keeping the output columns fixed.
  const replies = []
  if (order === 'parallel') replies.push(...await Promise.all(pair.map(measure)))
  else {
    const first = order === 'go-first' ? 1 : 0
    replies[first] = await measure(pair[first])
    await delay(2000)
    replies[1 - first] = await measure(pair[1 - first])
  }
  const same = replies.every(r => r.ok) && isDeepStrictEqual(replies[0].data, replies[1].data)
  const [node, go] = replies.map(({ data, ...summary }) => summary)
  samples.push({ name, node, go, same })
  console.log(name, { node, go, same })
  if (!same) process.exitCode = 1
  return replies
}

async function mdn(server) {
  const url = rule.searchApiConfig.request.url.replace('@keyword', 'multiple-video-formats')
  assert.equal(new URL(url).origin, 'https://api.github.com')
  const hit = JSON.parse((await server.api('document', { url })).content)
  assert.equal(hit.name, 'multiple-video-formats.html')
  const page = rule.searchApiConfig.sourceTemplate.replace('@source', hit.name)
  assert.equal(new URL(page).origin, 'https://mdn.github.io')
  const reply = await server.api('document', { url: page })
  const video = reply.content.match(/<video\b[^>]*>([\s\S]*?)<\/video>/i)?.[1] ?? ''
  const href = video.match(/<a\b[^>]*\bhref=["']([^"']+)["']/i)?.[1]
  assert(href, 'MDN video link')
  const source = new URL(href, reply.url)
  assert.equal(source.origin, 'https://mdn.github.io')
  const media = await server.api('stream', { url: source.href, referer: reply.url })
  return server.range(media.url)
}

try {
  const pair = await Promise.all([start(false), start(true)])
  if (feeds) await checkFeeds(pair)
  else if (series) {
    const { firstSearchPage, searchHits, searchIntent, searchSeries } = await import('../src/data/search.ts')
    const term = 'jojo'
    const intent = searchIntent(term)
    await compare(pair, 'jojo series', async s => {
      const { page } = await firstSearchPage(term, intent, AbortSignal.timeout(20000), (q, signal) =>
        s.api('search', { q, tags: [], sort: 'match', limit: 20, offset: 0 }, signal))
      const ids = searchSeries(searchHits(page.items, intent, 'match'), intent).map(row => row.show.id)
      requireMainArcs(ids)
      return ids
    }, ids => ids.length)
  } else if (titles) {
    // Test the alias expansion and the fallback spelling independently.
    // An HTTP 200 containing only the first entry is still a failed search.
    for (const q of ['JOJO的奇妙冒险', 'jojo']) {
      await compare(pair, q, async s => {
        const page = await s.api('search', { q, tags: [], sort: 'match', limit: 20, offset: 0 })
        requireMainArcs(page.items?.map(item => item.id) ?? [])
        return page
      }, result => result.items.length)
    }
  } else {
    for (const [name, body] of [
      ['detail', { id: 27364 }], ['episodes', { id: 27364, limit: 5 }], ['relations', { id: 27364 }],
      ['search', { q: '冰菓', limit: 5 }], ['calendar', {}], ['trending', { limit: 5 }],
      ['catalog', {}], ['releases', {}],
    ]) await compare(pair, name, s => s.api(name, body))
    await compare(pair, 'MDN rule and Range', mdn)
  }
  const file = series ? '.local/go-public-series.json'
    : titles ? '.local/go-public-search.json'
    : feeds ? '.local/go-public-danmaku.json' : '.local/go-public.json'
  writeFileSync(file, JSON.stringify({ timestamp: new Date(), order, samples }, null, 2) + '\n')
} finally {
  await Promise.all(children.map(async child => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return
    const stopped = once(child, 'exit')
    child.kill()
    const timer = setTimeout(() => child.kill('SIGKILL'), 6000)
    await stopped
    clearTimeout(timer)
  }))
  rmSync(home, { recursive: true, force: true })
}
