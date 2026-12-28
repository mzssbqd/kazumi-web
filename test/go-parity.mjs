// Run from site/. No real upstream traffic, accounts, media, or API credentials.
// The reference imports the shipping TypeScript server. The Go test process
// uses the same HTTP handlers and a loopback-only RoundTripper.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { WebSocket } from 'ws'
import { fixtures, privateFixtures, videoHash } from './fixtures/upstream.mjs'
import { profileScope, profileStore } from '../server/profiles.ts'
import { askKeys } from '../server/ask-keys.ts'

const origin = 'https://player.example.org'
const media = 'https://media.example.org'
const bench = process.argv.includes('--bench')
const strict = process.argv.includes('--strict')
if (strict && !bench) throw Error('Use --strict with --bench')
const race = process.argv.includes('--race')
const withPlayback = process.argv.includes('--playback')
const withSustained = process.argv.includes('--sustained')
const originMode = process.env.SOAK_ORIGIN ?? 'worker'
if (withSustained) {
  assert(['worker', 'inline'].includes(originMode))
  assert(!race && !bench && !withPlayback, 'Run sustained playback by itself')
}
if (bench && race) throw Error('Run race detection separately from timing measurements')
const withBrowser = process.argv.includes('--chromium')
const withAdmin = !process.argv.includes('--without-admin')
const rounds = Number(process.env.BENCH_ROUNDS ?? 7)
const scale = Number(process.env.BENCH_SCALE ?? 1)
// A cross-compiled Linux run can reuse identical binaries without installing
// the Go compiler or mounting a checkout inside the test container.
const prebuilt = process.env.KAZUMI_TEST_BIN_DIR
if (prebuilt && race) throw Error('Run --race on the build host')
// Limit only the backend when simulating a CPU-constrained deployment.
const goProcs = process.env.BENCH_GOMAXPROCS
if (goProcs) assert(/^[1-9]\d*$/.test(goProcs))
// A saturated load generator can distort the server's tail latency. On
// Linux, let callers pin both servers identically and leave the driver and
// upstream on their inherited CPU set. Never invoke a shell.
const cpu = process.env.BENCH_BACKEND_CPU
if (cpu) assert(process.platform === 'linux' && /^\d+$/.test(cpu), 'BENCH_BACKEND_CPU needs a Linux CPU number')
const cpuLayout = {
  driver: process.platform === 'linux' ? readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(\S+)/m)?.[1] : 'auto',
  backend: cpu ?? 'inherited',
}
function spawnBackend(command, args, options) {
  return cpu ? spawn('taskset', ['-c', cpu, command, ...args], options) : spawn(command, args, options)
}
const testSecret = 'a1'.repeat(32)
const root = mkdtempSync(join(tmpdir(), 'kz-ab-'))
const binaries = prebuilt ? resolve(prebuilt) : root
const processes = []
const servers = []
const agents = []
const hash = b => createHash('sha256').update(b).digest('hex')
const results = []
let checks = 0, upstream, captureWire = false
const fixtureStats = async () => upstream.stats ? upstream.stats() : upstream

async function start(kind, signed = false) {
  const dir = mkdtempSync(join(root, kind + '-'))
  servers.push(...await privateFixtures(dir))
  const node = kind === 'node'
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: 'en_US.UTF-8',
    PARITY_ADMIN: withAdmin ? '1' : '0', PARITY_DIR: dir, PARITY_PORT: String(upstream.port), PARITY_SIGNED: signed ? '1' : '0',
    KAZUMI_CATALOG: 'official', KAZUMI_AI: '1', KAZUMI_AI_DIR: dir, KAZUMI_AI_SECRET: testSecret,
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    KAZUMI_CHROMIUM: process.env.KAZUMI_CHROMIUM,
    ...(!node && goProcs && { GOMAXPROCS: goProcs }),
  }
  const child = spawnBackend(node ? process.execPath : join(binaries, 'parity'),
    node ? ['test/fixtures/node-backend.mjs'] : ['-test.run=^TestParityServer$', '-test.timeout=0'], { env })
  processes.push(child)
  let output = ''
  child.stderr.pipe(process.stderr)
  const [port, localPort, parallelism] = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(Error(kind + ' startup timeout')), 15000)
    child.once('error', fail)
    child.once('exit', status => {
      clearTimeout(timer)
      fail(Error(kind + ' startup failed: ' + status + '\n' + output.slice(-1000)))
    })
    child.stdout.on('data', b => {
      output += b
      const m = output.match(/ready (\d+) (\d+)(?: (\d+))?\n/)
      if (m) {
        clearTimeout(timer)
        ok([+m[1], +m[2], Number(m[3])])
      }
    })
  })
  if (!node) {
    assert(Number.isInteger(parallelism) && parallelism > 0)
    if (goProcs) assert.equal(parallelism, Number(goProcs))
  }
  const agent = new Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 32 })
  agents.push(agent)
  const call = (path, body, { headers = {}, local = false, login = false, method, timeout = 25000 } = {}) =>
    new Promise((ok, fail) => {
      const destination = login ? { socketPath: join(dir, 'login.sock') }
        : { host: '127.0.0.1', port: local ? localPort : port }
      const raw = body === undefined || Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body)
      const req = request({ ...destination, path, agent, method: method || (raw === undefined ? 'GET' : 'POST'),
        headers: {
          ...(local ? { origin: 'http://127.0.0.1:' + localPort } : { host: 'player.example.org', origin, 'x-forwarded-proto': 'https' }),
          ...(raw !== undefined && { 'x-kazumi': 'web', 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) }),
          ...headers,
        },
      }, res => {
        const chunks = []
        const firstByte = performance.now()
        res.on('data', b => chunks.push(b))
        res.once('error', fail)
        res.once('end', () => {
          const bytes = Buffer.concat(chunks)
          const end = performance.now()
          const wire = captureWire && { ...destination, path, method: req.method,
            headers: Object.fromEntries(Object.entries(req.getHeaders()).map(([k, v]) => [k, String(v)])),
            body: raw === undefined ? null : Buffer.from(raw).toString('base64') }
          ok({ status: res.statusCode, headers: res.headers, bytes, firstByte, end, wire })
        })
      })
      req.on('error', fail)
      req.setTimeout(timeout, () => req.destroy(Error('request timeout')))
      req.end(raw)
    })
  const api = (action, data = {}, options) => call('/api/' + action, data, options)
  const signIn = async (user = 'demo', previous = '') => {
    const reply = await call('/login', 'username=' + user + '&password=fixture', {
      login: true, headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: previous },
    })
    assert.equal(reply.status, 303)
    assert.equal(reply.headers.location, '/')
    return reply.headers['set-cookie'][0].split(';')[0]
  }
  const cookie = await signIn()
  const privateApi = (action, data, extra = {}) => api(action, data, { login: true, headers: { cookie, ...extra } })
  const profile = data => privateApi('profile', data)
  const stream = async (path, filter = false) => {
    const res = await api('stream', { url: media + path, referer: media + '/', filter })
    assert.equal(res.status, 200)
    const url = JSON.parse(res.bytes).url
    assert.match(url, /^\/media\/[\w-]{32}\/0/)
    return url
  }
  return { kind, child, dir, parallelism, api, call, stream, profile, privateApi, signIn, localPort, cookie }
}

const cleanMedia = s => s.replace(/\/media\/[\w-]{32}\//g, '/media/TOKEN/')
const read = r => r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.bytes) : r.bytes
const json = r => JSON.parse(read(r))
function comparable(r) {
  const headers = {}
  for (const key of ['content-type', 'cache-control', 'content-range', 'accept-ranges', 'vary', 'content-encoding',
    'location', 'x-content-type-options', 'referrer-policy', 'cross-origin-resource-policy', 'content-security-policy']) {
    // net/http suppresses the representation type on a bodyless 304.
    if (r.status === 304 && key === 'content-type') continue
    if (r.headers[key]) headers[key] = r.headers[key]
  }
  const type = headers['content-type'] ?? ''
  const data = type.includes('application/json') && r.bytes.length ? JSON.parse(cleanMedia(read(r).toString()))
    : type.includes('mpegurl') ? cleanMedia(read(r).toString()) : hash(read(r))
  return { status: r.status, headers, data }
}
async function check(pair, label, fn, status = 200, verify) {
  try {
    const replies = await Promise.all(pair.map(fn))
    const a = comparable(replies[0]), b = comparable(replies[1])
    assert.equal(a.status, status, label + ' Node ' + JSON.stringify(a.data).slice(0, 120))
    assert.equal(b.status, status, label + ' Go ' + JSON.stringify(b.data).slice(0, 120))
    assert.deepEqual(b, a)
    if (verify) verify(b.data, replies)
    checks++
  } catch (e) {
    console.error('Mismatch:', label)
    throw e
  }
}
const dav = { url: 'https://dav.example.org/account', name: 'demo', password: 'fixture' }
const config = { baseURL: 'https://models.example.org/v1', model: 'provider/demo', key: 'fixture-key' }
const scope = profileScope('demo')
const entry = { rule: '测试', source: '/fixture?a=1&b=2', road: 0, episode: 1, title: '作品', label: '第2集' }
const show = { id: 1, title: '作品', original: '', cover: '', tags: [], date: '', kind: '', eps: 3 }
const snapshot = { schema: 1, cleared: 0, items: { 1: { show, status: '在看', at: 5, watched: false, favorite: true } },
  history: { [JSON.stringify([1, entry.rule, entry.source, 0, 1])]: { show, entry, seconds: 4, duration: 90, complete: false, at: 10 } } }
const personal = { nickname: '测试昵称', avatar: 'cat', bio: '周五看番' }

// Compare all built-in names and lookup keys in both single-source and
// aggregate search. Neither service needs to contact a real provider.
async function compareCatalog(pair) {
  const { shelf } = await import('../src/data/model.ts')
  const queries = new Set(['', '  ', '!？', 'ＯＮＥ　ＰＩＥＣＥ', '魔法', '一', 'の', 'a', '第', '月', '星', '猫',
    '剧场版', 'season', '少年', '2', 'bgm9999999999', 'BV1DJdfY8Er5', 'BV1wb411p7bx'])
  for (const source of ['bilibili', 'gamer', 'iqiyi']) {
    const records = JSON.parse(readFileSync('server/' + source + '.json', 'utf8'))
    for (const row of records) {
      for (const name of row.titles) queries.add(name)
      queries.add(String(row.bgm))
      queries.add('bgm' + row.bgm)
      if (row.media) queries.add('md' + row.media)
    }
  }
  for (const { title, alias, original, id } of shelf) {
    for (const q of [title, alias, original, String(id), 'bgm' + id]) if (q) queries.add(q)
  }
  const base = checks
  for (const q of queries) {
    for (const aggregate of [true, false]) {
      const payload = { q, aggregate }
      await check(pair, 'catalog ' + JSON.stringify(payload),
        s => s.api('danmaku', payload, { headers: { 'accept-encoding': 'gzip' } }))
    }
    if ((checks - base) % 5000 === 0) console.log('Catalog:', checks - base, '/', queries.size * 2)
  }
  assert.equal(checks - base, queries.size * 2)
  console.log('Catalog checks passed:', checks - base, 'queries:', queries.size)
}

async function compareApis(pair) {
  const test = (action, data = {}, status = 200, options, verify) =>
    check(pair, action + ' ' + JSON.stringify(data).slice(0, 55), s => s.api(action, data, options), status, verify)
  await test('capabilities')
  await test('capabilities', {}, 200, { local: true })
  for (const action of ['cast', 'resolve', 'proxy-test']) await test(action, {}, 404)
  await test('profile', {}, 403)
  await test('ask', {}, 403)
  await test('proxy-test', {}, 200, { local: true })
  await test('cast', { op: 'play', id: 'wrong' }, 400, { local: true })
  await test('resolve', { url: 'http://127.0.0.1/' }, 400, { local: true })
  if (withBrowser) await test('resolve', { url: media + '/dynamic' }, 200, { local: true },
    data => assert.deepEqual(data, { url: media + '/clip.mp4', hls: false }))
  for (const headers of [{ origin: 'https://wrong.example.org' }, { 'x-kazumi': '' }])
    await test('capabilities', {}, 403, { headers })
  for (const headers of [{ host: 'other.example.org' }, { 'sec-fetch-site': 'cross-site' }, { 'x-forwarded-proto': 'http' }])
    await test('capabilities', {}, 403, { headers })
  await test('capabilities', {}, 403, { local: true, headers: { host: 'localhost.example.org' } })
  await test('capabilities', '[]', 400)
  await test('capabilities', '{}', 400, { headers: { 'content-type': 'text/plain' } })
  await test('unknown', {}, 404)
  await test('daily', {}, 200, {}, items => assert.equal(items[0].show.id, 27364))
  for (const action of ['trending', 'calendar', 'catalog', 'releases']) await test(action)
  await test('trending', { mirror: true, limit: 999, offset: -1 })
  await test('calendar', { season: '2026-10' })
  await test('calendar', { season: '2026-12' }, 400)
  await test('search', { q: ' 冰菓 ', sort: 'rank', year: '2012', minScore: 7, tags: ['推理'] }, 200, {},
    data => assert.equal(data.items.length, 2))
  await test('search', { q: 'limited' }, 502)
  await test('plugin', { name: '测试 01', mirror: true })
  await test('plugin', { name: '../account' }, 400)
  for (const action of ['detail', 'episodes', 'relations', 'characters', 'staff', 'comments', 'episode-comments', 'character', 'character-comments']) {
    await test(action, { id: 27364, offset: 1, limit: 25 })
    await test(action, { id: '3/other' }, 400)
  }
  await test('trace', Buffer.from('fixture'), 200, { headers: { 'content-type': 'image/jpeg' } })
  await test('trace', {}, 400)
  await test('bgm-sync', { token: 'fixture' })
  await test('bgm-sync', { token: 'fixture', operation: 'push', id: 27364, type: 3, rate: 10, note: 'private' }, 200, {},
    data => assert.deepEqual(data, { type: 3, rate: 10 }))
  await test('bgm-sync', { token: 'fixture', operation: 'push', id: 1, type: 0 }, 400)
  for (const path of ['/document', '/gz', '/br', '/zstd', '/layered', '/cross', '/clip.mp4', '/jump', '/a/%2e%2e/document?q=冰菓 &tag=1&tag=%2F',
    '/dir/chunks/第 1 集/a%2Fb%3Fx%23z!().ts?tag=正片&tag=%2F', '/mixed-source']) {
    await test('document', { url: media + path, headers: { 'X-Client': 'hello', 'X-Forwarded-For': 'fake', cookie: 'private' } })
  }
  await test('document', { url: media + '/headers', method: 'POST', body: 'payload', headers: { 'X-Client': 'hello', 'X-Forwarded-For': 'fake' } })
  for (const path of ['/bad-location', '/loop']) await test('document', { url: media + path }, 400)
  await test('document', { url: media + '/deny' }, 502)
  await test('document', { url: media + '/cross', method: 'POST', body: 'secret' }, 400)
  for (const url of ['file:///tmp/test', 'http://127.0.0.1/', 'https://a.local/', 'https://example.org:9000/', 'https://user:pw@example.org/'])
    await test('document', { url }, 400)
  for (const op of ['changes', 'shield', 'read', 'snapshot']) await test('webdav', { ...dav, op })
  await test('webdav', { ...dav, op: 'changes', file: 'device-1.jsonl' })
  await test('webdav', { ...dav, op: 'changes', file: '../device-1.jsonl' }, 400)
  for (const path of ['missing', 'weak', 'redirect']) await test('webdav', { ...dav, op: 'read', url: dav.url + '/' + path }, path === 'redirect' ? 400 : 200)
  for (const [patch, status] of [[{ newFile: true }, 200], [{ etag: '"current"' }, 200], [{ etag: '"old"' }, 409],
    [{ etag: '*' }, 400], [{ etag: 'W/"weak"' }, 400], [{}, 400]])
    await test('webdav', { ...dav, op: 'write', data: snapshot, ...patch }, status)
  const deviceId = 'a'.repeat(32)
  const shield = { ...dav, op: 'exportShield', file: deviceId + '.json',
    text: JSON.stringify({ version: 1, entries: [{ deviceId, deleted: false, updatedAt: 0, rule: 'test' }] }) }
  await test('webdav', shield)
  await test('webdav', shield, 403, { local: true })
  await test('webdav', { ...shield, text: '{}' }, 400)
  const id = 'a1b2c3d4-0000-4000-8000-123456789abc'
  const common = { deviceId: id, updatedAt: 20, episode: 1, entryKind: 'online', adapterName: 'demo', entityKey: 'demo1::online',
    bangumiItem: { id: 1, type: 2, name: '测试', nameCn: '测试', airDate: '', images: {}, tags: [] } }
  const rows = [{ ...common, seq: 1, eventId: id + ':1', op: 'upsertProgress', road: 0, progressMs: 1200 },
    { ...common, seq: 2, eventId: id + ':2', op: 'upsertWatchState', lastSrc: '/demo', lastWatchEpisodeName: '第1集', carriesWatchState: true }]
  const history = { ...dav, op: 'exportChanges', file: id + '.jsonl', text: rows.map(r => JSON.stringify(r)).join('\n') }
  await test('webdav', history)
  await test('webdav', { ...history, text: history.text.replace('upsertProgress', 'delete') }, 400)
  for (const q of ['兔女郎学姐', '败犬女主太多了！', 'bgm88888888', 'md134932', '240038', '阿松', '机动战士高达', 'ＯＮＥ　ＰＩＥＣＥ', '魔法', ''])
    for (const aggregate of [true, false]) await test('danmaku', { q, aggregate })
  for (const payload of [
    { bgm: 139408 }, { bgm: 400602 }, { bgm: 146861 }, { bgm: 99999999 },
    { source: 'Animeko', bgm: 975, number: 102 }, { source: 'Gamer', bgm: 139408 },
    { source: 'Gamer', bgm: 277554 }, { source: '爱奇艺', bgm: 975, number: 101 }, { source: '爱奇艺', bgm: 311 },
  ]) await test('danmaku', payload)
  for (const [source, episode] of [['Bilibili', 27], ['Animeko', 1630], ['Gamer', 17981], ['爱奇艺', 385274600]]) {
    await test('danmaku', { source, episode: '123' }, 400)
    for (const encoding of ['gzip', 'br, gzip;q=0.0']) {
      await test('danmaku', { source, episode }, 200, { headers: { 'accept-encoding': encoding } }, (data, replies) => {
        assert(!JSON.stringify(data).includes('private'))
        assert.equal(!!replies[1].headers['content-encoding'], encoding === 'gzip')
        assert(data.xml || data.comments.length > 1000)
      })
    }
  }
  await test('danmaku', { source: 'Bilibili', episode: 28 }, 502)
  await test('danmaku', { source: 'invalid' }, 400)
  await test('danmaku', { episode: 1 }, 503, { local: true })
}

async function compareStreams(pair) {
  const js = '/assets/' + readdirSync('dist/assets').find(n => /^index-.*\.js$/.test(n))
  for (const path of ['/', '/index.html', '/sw.js', '/version.json', '/symbol.svg', js])
    await check(pair, path, s => s.call(path))
  for (const path of ['/src/data/model.ts', '/missing', '/assets/../missing'])
    await check(pair, path, s => s.call(path), 404)
  await check(pair, 'HEAD', s => s.call(js, undefined, { method: 'HEAD' }))
  for (const value of ['gzip', 'gzip;q=0']) await check(pair, 'gzip ' + value, s => s.call(js, undefined, { headers: { 'accept-encoding': value } }))
  await check(pair, '304', async s => {
    const etag = (await s.call(js)).headers.etag
    return s.call(js, undefined, { headers: { 'if-none-match': etag } })
  }, 304)
  await check(pair, '410', s => s.call('/media/invalid/0.ts'), 410)
  await check(pair, 'stream', s => s.api('stream', { url: media + '/clip.mp4' }))
  for (const p of ['/not.m3u8', '/bad.m3u8', '/deny']) await check(pair, p, async s => s.call(await s.stream(p)), p === '/deny' ? 502 : 400)
  await check(pair, 'dropped upstream GET', async s => {
    const path = '/drop-once/' + s.kind + '.mp4'
    return s.call(await s.stream(path))
  }, 200, data => assert.equal(data, videoHash))
  const { calls } = await fixtureStats()
  for (const s of pair) assert.equal(calls.get('media.example.org/drop-once/' + s.kind + '.mp4'), 2)
  for (const filter of [false, true]) await check(pair, 'playlist filter=' + filter, async s => {
    const url = await s.stream('/jump', filter)
    const reply = await s.call(url)
    if (reply.status !== 200) return reply
    const lines = reply.bytes.toString().split('\n')
    const children = lines.filter(l => l.startsWith('/media/'))
    assert.equal(children.length, filter ? 601 : 602)
    assert.equal(children.at(-1), children[filter ? 0 : 1])
    assert.match(lines[1], /URI="\/media\/[\w-]+\/1"/)
    assert(!lines.join('').includes('example.org'))
    const chunk = await s.call(children.at(-1), undefined, { headers: { range: 'bytes=11-42' } })
    assert.equal(chunk.status, 206)
    assert.equal(chunk.bytes.length, 32)
    assert.equal((await s.call(url)).bytes.toString(), reply.bytes.toString())
    return reply
  })
  for (const s of pair) {
    s.mp4 = await s.stream('/clip.mp4')
    s.hls = await s.stream('/dir/index.m3u8', true)
  }
  await check(pair, 'mp4', s => s.call(s.mp4), 200, data => assert.equal(data, videoHash))
  await check(pair, 'mp4 HEAD', s => s.call(s.mp4, undefined, { method: 'HEAD' }))
  await check(pair, 'hls HEAD', s => s.call(s.hls, undefined, { method: 'HEAD' }))
  await check(pair, 'mp4 range', s => s.call(s.mp4, undefined, { headers: { range: 'bytes=512-1023' } }), 206,
    (_, both) => assert.equal(both[1].bytes.length, 512))
}

async function comparePrivate(pair) {
  for (const path of ['/login', '/login?error=invalid', '/login/coast.webp']) await check(pair, path, s => s.call(path, undefined, { login: true }))
  await check(pair, 'anonymous check', s => s.call('/check', undefined, { login: true }), 401)
  await check(pair, 'session check', s => s.call('/check', undefined, { login: true, headers: { cookie: s.cookie } }), 204)
  await check(pair, 'profile without session', s => s.api('profile', { op: 'read' }, { login: true }), 401)
  for (const [body, status] of [
    [{ op: 'read' }, 200], [{ op: 'identity' }, 200], [{ op: 'read', scope: 'other' }, 403],
    [{ op: 'read', user: 'other' }, 400], [{ op: 'write', scope, revision: 0, data: { ...snapshot, token: 'private' } }, 400],
    [{ op: 'write', scope, revision: 0, data: snapshot }, 200], [{ op: 'write', scope, revision: 0, data: snapshot }, 409],
    [{ op: 'edit', scope, revision: 1, personal }, 200], [{ op: 'read', scope, revision: 2 }, 200],
    [{ op: 'restore', scope, revision: 2, backup: 10 }, 404],
  ]) await check(pair, 'profile ' + body.op, s => s.profile(body), status)
  for (const [body, status] of [
    [{ op: 'status' }, 200], [{ question: '测试' }, 409], [{ op: 'save', ...config }, 200],
    [{ op: 'save', ...config, baseURL: 'https://other.example.org', key: '' }, 400],
    [{ op: 'test', ...config, key: '' }, 200], [{ question: '测试' }, 200],
    [{ question: ' 追问 ', history: [{ question: '第一问', reply: '推荐', items: [{ id: 27364, title: '冰菓' }] }] }, 200],
    [{ question: '追问', history: [{ question: '第一问', reply: '', items: [{ id: 1, title: '作品', key: 'extra' }] }] }, 400],
    [{ question: '追问', history: [{ question: '第一问', reply: '', items: [{ id: 1, title: '🌊'.repeat(65) }] }] }, 400],
    [{ question: '测试', history: [], timeline: false }, 400], [{ question: '测试', history: [{ user: 'demo' }] }, 400],
  ]) await check(pair, 'ask ' + (body.op ?? 'question'), s => s.privateApi('ask', body), status)
  await check(pair, 'AI timeline', s => s.privateApi('ask', { question: '测试', history: [], timeline: true }, { accept: 'text/event-stream' }))
  // The two processes never write the same profile concurrently.
  const go = pair[1]
  const nodeRead = profileStore(go.dir)
  const state = await nodeRead('demo', { op: 'read' })
  assert.deepEqual(state.data, snapshot)
  assert.deepEqual(state.personal, personal)
  const backup = await nodeRead('demo', { op: 'backup', scope, revision: 2 })
  const point = backup.backups[0]
  assert.deepEqual(json(await go.profile({ op: 'read' })).backups, [point])
  const empty = { schema: 1, cleared: 0, items: {}, history: {} }
  assert.equal((await go.profile({ op: 'write', scope, revision: 3, data: empty })).status, 200)
  const restored = json(await go.profile({ op: 'restore', scope, revision: 4, backup: point }))
  assert.equal(restored.generation, 1)
  assert.deepEqual(restored.data, snapshot)
  assert.deepEqual((await nodeRead('demo', { op: 'read' })).backups, restored.backups)
  assert.equal(statSync(join(go.dir, scope + '.json')).mode & 0o777, 0o600)
  const secret = process.env.KAZUMI_AI_SECRET
  process.env.KAZUMI_AI_SECRET = testSecret
  const keys = askKeys(go.dir)
  if (secret === undefined) delete process.env.KAZUMI_AI_SECRET
  else process.env.KAZUMI_AI_SECRET = secret
  assert.deepEqual(keys.get('demo'), { baseURL: config.baseURL, model: config.model, key: config.key })
  keys.set('demo', { ...config, model: 'new/model' })
  assert.equal(json(await go.privateApi('ask', { op: 'status' })).model, 'new/model')
  keys.set('demo', config)
  for (const s of pair) {
    const other = await s.signIn('other')
    const r = await s.privateApi('profile', { op: 'read' }, { cookie: other, 'x-user': 'demo' })
    assert.deepEqual(json(r).data, empty)
    assert.equal((await s.privateApi('profile', { op: 'read', scope }, { cookie: other })).status, 403)
  }
  checks += 12
}
async function connectRoom(s, name, room = 'fixture') {
  const base = '127.0.0.1:' + s.localPort
  const ws = new WebSocket('ws://' + base + '/together', { origin: 'http://' + base })
  const events = []
  let pending
  ws.on('message', value => {
    const v = JSON.parse(value)
    if (pending) { pending(v); pending = null } else events.push(v)
  })
  const next = async () => events.length ? events.shift() : new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(Error('room timeout')), 2500)
    pending = v => { clearTimeout(timer); ok(v) }
  })
  await once(ws, 'open')
  const position = { time: 2, episode: 1, duration: 100, rate: 1, paused: true }
  ws.send(JSON.stringify({ kind: 'join', name, room, position }))
  assert.equal((await next()).kind, 'joined')
  assert.equal((await next()).kind, 'members')
  return { ws, next, position }
}

async function rooms(pair) {
  for (const s of pair) {
    const a = await connectRoom(s, '甲')
    const b = await connectRoom(s, '乙')
    assert.deepEqual((await a.next()).names, ['甲', '乙'])
    assert.deepEqual((await b.next()).position, a.position)
    a.ws.send(JSON.stringify({ kind: 'chat', text: 'hello' }))
    assert.deepEqual(await b.next(), { kind: 'chat', name: '甲', text: 'hello' })
    a.ws.send(JSON.stringify({ kind: 'state', position: { ...a.position, time: 10 } }))
    assert.equal((await b.next()).position.time, 10)
    a.ws.close()
    assert.equal((await b.next()).names.length, 1)
    b.ws.close()
  }
  checks += 7
}

const percentile = (values, fraction) => {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]
}
const median = values => percentile(values, 0.5)
const rss = child => {
  // Minimal Linux images often ship BusyBox ps without the -p option.
  const kib = process.platform === 'linux'
    ? readFileSync('/proc/' + child.pid + '/status', 'utf8').match(/^VmRSS:\s+(\d+)/m)?.[1]
    : execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()
  assert(Number(kib) > 0, 'missing RSS measurement')
  return Number(kib) / 1024
}
const format = n => Number(n.toFixed(3))

// Count established HTTP/1.1 keep-alive connections, not just sockets in a
// SYN queue. The client and its allocations are outside the measured process.
async function connectedMemory(child, port) {
  const count = 128
  const agent = new Agent({ keepAlive: true, maxSockets: count, maxFreeSockets: count })
  try {
    await Promise.all(Array.from({ length: count }, () => new Promise((ok, fail) => {
      const req = request({ method: 'HEAD', path: '/version.json', host: '127.0.0.1', port, agent }, r => {
        if (r.statusCode !== 200) return fail(Error('keep-alive probe ' + r.statusCode))
        r.on('error', fail)
        r.once('end', ok)
        r.resume()
      })
      req.setTimeout(5000, () => req.destroy(Error('keep-alive timeout')))
      req.on('error', fail)
      req.end()
    })))
    await new Promise(ok => setImmediate(ok))
    assert.equal(Object.values(agent.freeSockets).flat().length, count)
    return rss(child)
  } finally { agent.destroy() }
}

async function coldStart() {
  // Measure the production entry points separately. Test harness startup and
  // compiler time are excluded. Both processes use the same local frontend.
  const { createServer } = await import('node:net')
  const binary = join(binaries, 'kazumi')
  if (!prebuilt) execFileSync('go', ['build', '-tags=webui', '-trimpath', '-ldflags=-s -w', '-o', binary, './backend'],
    { env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'inherit' })
  const samples = { node: [], go: [] }
  for (let trial = 0; trial < Math.max(5, rounds); trial++) {
    for (const kind of trial % 2 ? ['go', 'node'] : ['node', 'go']) {
      const probe = createServer().listen(0, '127.0.0.1')
      await once(probe, 'listening')
      const port = probe.address().port
      await new Promise(resolve => probe.close(resolve))
      const env = { PATH: process.env.PATH, PORT: String(port), HOME: root, TMPDIR: root }
      const t = performance.now()
      if (kind === 'go' && goProcs) env.GOMAXPROCS = goProcs
      const child = kind === 'go' ? spawnBackend(binary, [], { env }) : spawnBackend(process.execPath, ['server/index.ts'], { env })
      try {
        await once(child.stdout, 'data', { signal: AbortSignal.timeout(6000) })
        const r = await fetch('http://127.0.0.1:' + port + '/api/capabilities', { method: 'POST', body: '{}',
          headers: { 'content-type': 'application/json', 'x-kazumi': 'web' }, signal: AbortSignal.timeout(3000) })
        assert.equal(r.status, 200)
        assert.deepEqual(await r.json(), { ai: false, proxy: false, danmaku: false })
        samples[kind].push({ ms: performance.now() - t, rss: rss(child), rss128: await connectedMemory(child, port) })
      } finally {
        if (child.exitCode === null && !child.signalCode) {
          const exit = once(child, 'exit')
          child.kill()
          await exit
        }
      }
    }
  }
  const metrics = kind => ({
    startMs: format(median(samples[kind].map(v => v.ms))),
    rssMiB: format(median(samples[kind].map(v => v.rss))),
    rss128MiB: format(median(samples[kind].map(v => v.rss128))),
  })
  console.log('Production cold start', { node: metrics('node'), go: metrics('go') })
  return { node: metrics('node'), go: metrics('go'), samples }
}

function scenarios(pair, signed) {
  const entries = []
  const add = (name, run, n = 180, parallel = 12, options = {}) => entries.push({
    name, run, n: Math.max(parallel, Math.ceil(n * scale)), parallel, pair, ...options,
  })
  const api = (action, data = {}, options) => s => s.api(action, data, options)
  const js = '/assets/' + readdirSync('dist/assets').find(n => /^index-.*\.js$/.test(n))
  add('homepage', s => s.call('/'))
  add('compressed JS', s => s.call(js, undefined, { headers: { 'accept-encoding': 'gzip' } }), 90)
  add('capabilities', api('capabilities'), 400, 24)
  add('create stream', api('stream', { url: media + '/clip.mp4' }), 240, 12, {
    stream: true, validate: r => /^\/media\/[\w-]{32}\/0\.mp4$/.test(json(r).url),
  })
  add('document 50K', api('document', { url: media + '/document' }), 120)
  add('document gzip', api('document', { url: media + '/gz' }), 120)
  add('document Brotli', api('document', { url: media + '/br' }), 120)
  add('document Zstandard', api('document', { url: media + '/zstd' }), 120)
  add('playlist 600', s => s.call(s.playlist), 100, 8, { prepare: async s => { s.playlist = await s.stream('/dir/index.m3u8', true) } })
  const playlistOK = r => {
    const lines = r.bytes.toString().split('\n')
    const children = lines.filter(v => v.startsWith('/media/'))
    return children.length === 601 && children.at(-1) === children[0] &&
      children.every(line => line.startsWith(r.prefix) && line.endsWith('.ts')) && !r.bytes.includes('example.org')
  }
  add('first playlist 600', async s => {
    const path = await s.stream('/dir/index.m3u8', true)
    const r = await s.call(path)
    r.prefix = path.slice(0, path.lastIndexOf('/') + 1)
    return r
  }, 80, 6, { validate: playlistOK })
  add('refresh playlist 600', async s => {
    const r = await s.call(s.live)
    r.prefix = s.live.slice(0, s.live.lastIndexOf('/') + 1)
    r.seq = ++s.liveSequence
    return r
  }, 64, 1, {
    setup: async s => { s.live = await s.stream('/dir/live.m3u8?client=' + s.kind, true); s.liveSequence = 0 },
    validate: r => playlistOK(r) && r.bytes.includes('#EXT-X-MEDIA-SEQUENCE:' + r.seq + '\n'),
  })
  for (const parallel of [1, 16, 32]) {
    add('range 64K c' + parallel, s => s.call(s.clip, undefined, { headers: { range: 'bytes=256-65791' } }), 192, parallel,
      { status: 206, prepare: async s => { s.clip = await s.stream('/clip.mp4') } })
  }
  add('video 2M', s => s.call(s.clip), 48, 8)
  // Time one complete episode startup per player. The range request is
  // dependent on a fresh playlist. Detail and danmaku load concurrently.
  const comments = s => s.api('danmaku', { source: 'Bilibili', episode: 27 },
    { headers: { 'accept-encoding': 'gzip' } })
  const detail = s => s.api('detail', { id: 27364 })
  const firstChunk = async s => {
    const path = await s.stream('/dir/index.m3u8', true)
    const list = await s.call(path)
    const first = list.bytes.toString().split('\n').find(v => v.startsWith('/media/'))
    assert.equal(list.status, 200)
    assert(first?.startsWith(path.slice(0, path.lastIndexOf('/') + 1)))
    const chunk = await s.call(first, undefined, { headers: { range: 'bytes=0-262143' } })
    assert.equal(chunk.status, 206)
    assert.equal(chunk.headers['content-range'], 'bytes 0-262143/2097152')
    assert.equal(chunk.bytes.length, 262144)
    return chunk
  }
  add('episode start', async s => {
    const replies = await Promise.all([firstChunk(s), detail(s), comments(s)])
    const [chunk, metadata, feed] = replies
    return { ...chunk, status: 200, firstByte: Math.min(...replies.map(r => r.firstByte)),
      end: Math.max(...replies.map(r => r.end)), valid: metadata.status === 200 && feed.status === 200 &&
        replies.every((r, i) => hash(r.bytes) === s.episodeChecksums[i]) }
  }, 96, 8, {
    setup: async s => {
      const replies = await Promise.all([firstChunk(s), detail(s), comments(s)])
      assert.equal(json(replies[1]).id, 27364)
      assert.equal(json(replies[2]).xml.match(/<d p=/g)?.length, 1600)
      s.episodeChecksums = replies.map(r => hash(r.bytes))
    }, validate: r => r.valid,
  })
  add('feed search', api('danmaku', { q: '兔女郎学姐', aggregate: true }), 48, 4)
  for (const [source, episode, bgm] of [['Bilibili', 27, 400602], ['Animeko', 1630, 975], ['Gamer', 17981, 139408], ['爱奇艺', 385274600, 975]]) {
    add(source + ' season', api('danmaku', { source, bgm }), 160)
    const feed = id => api('danmaku', { source, episode: id }, { headers: { 'accept-encoding': 'gzip' } })
    add(source + ' feed', feed(episode), 72, 8)
    // Different episodes cannot share an upstream request. Check the same
    // payload digest for fixed feeds and the embedded chat ID for XML.
    add(source + ' distinct feeds', (s, i) => feed(80_000_000 + i)(s), strict ? 480 : 72, 8, {
      dynamic: true,
      ...(source === 'Bilibili' && { validate: (r, i) => {
        const xml = json(r).xml
        return xml.startsWith('<i><chatid>' + (80_000_000 + i) + '</chatid>') &&
          xml.endsWith('测试弹幕1599</d></i>') && !xml.includes('private')
      } }),
    })
  }
  add('signed feed', api('danmaku', { episode: 101, convert: 2 }), 180, 12, { pair: signed })
  for (const action of ['daily', 'trending', 'calendar', 'search', 'detail', 'episodes', 'relations', 'characters',
    'staff', 'comments', 'episode-comments', 'character', 'character-comments', 'catalog', 'plugin', 'releases'])
    add(action + ' cached', api(action, { id: 27364, q: '冰菓', name: '测试' }), 240, 16)
  add('search miss', (s, i) => s.api('search', { q: 'fixture ' + i }), 128, 8, { dynamic: true,
    validate: (r, i) => json(r).items[0].title === 'fixture ' + i })
  add('detail miss', (s, i) => s.api('detail', { id: 10000 + i }), 128, 8, { dynamic: true })
  add('image lookup', api('trace', Buffer.alloc(64 * 1024, 97), { headers: { 'content-type': 'image/png' } }), 96)
  add('proxy test', api('proxy-test', {}, { local: true }), 120, 8)
  add('Bangumi import', api('bgm-sync', { token: 'fixture' }), 100, 8)
  add('Bangumi update', api('bgm-sync', { token: 'fixture', operation: 'push', id: 11, type: 2 }), 120, 8)
  add('DAV list', api('webdav', { ...dav, op: 'changes' }), 120)
  add('DAV read', api('webdav', { ...dav, op: 'read' }), 120)
  add('DAV create', api('webdav', { ...dav, op: 'write', data: snapshot, newFile: true }), 120)
  add('login page', s => s.call('/login', undefined, { login: true }), 180)
  add('session check', s => s.call('/check', undefined, { login: true, headers: { cookie: s.cookie } }), 8192, 16, { status: 204 })
  add('profile identity', s => s.profile({ op: 'identity' }), 240)
  add('AI settings', s => s.privateApi('ask', { op: 'status' }), 140, 8)
  // Use fresh accounts with identical data for both profile stores.
  const prepare = async s => {
    s.benchCookie = await s.signIn('other')
    s.user = p => s.privateApi('profile', p, { cookie: s.benchCookie })
    const current = json(await s.user({ op: 'read' }))
    const saved = json(await s.user({ op: 'write', scope: current.scope, revision: current.revision, data: snapshot }))
    assert.equal(saved.scope, profileScope('other'))
    assert.deepEqual(saved.data, snapshot)
    s.record = saved
  }
  add('profile read', s => s.user({ op: 'read' }), 128, 8, { prepare })
  add('profile poll', s => s.user({ op: 'read', revision: s.record.revision }), 192, 12)
  const mutate = async (s, op, fields) => {
    const prev = s.record
    const res = await s.user({ op, scope: prev.scope, revision: prev.revision, ...fields })
    assert.equal(res.status, 200)
    const next = json(res)
    assert.equal(next.scope, prev.scope)
    assert.equal(next.revision, prev.revision + 1)
    assert.equal(next.generation, prev.generation + Number(op === 'restore'))
    assert.deepEqual(next.personal, fields.personal ?? prev.personal)
    assert.deepEqual(next.data, op === 'restore' ? s.restoreData : fields.data ?? prev.data)
    if (op === 'backup' || op === 'restore') {
      assert(Number.isSafeInteger(next.backups[0]) && next.backups[0] > (prev.backups[0] ?? 0))
      assert.deepEqual(next.backups.slice(1), prev.backups.slice(0, 4))
      s.restoreData = prev.data
    } else assert.deepEqual(next.backups, prev.backups)
    s.record = next
    res.record = next
    return res
  }
  // Mutations validate their decoded reply against the previous state. Each
  // server has different backup timestamps, so no fixed response hash applies.
  const mutation = { mutation: true, validate: r => r.record.scope === profileScope('other') }
  for (const [op, fields] of [['write', { data: snapshot }], ['edit', { personal }], ['backup', {}]])
    add('profile ' + op, s => mutate(s, op, fields), 40, 1, mutation)
  add('profile restore', async s => {
    const before = json(await s.user({ op: 'read' }))
    assert.deepEqual(before, s.record)
    return mutate(s, 'restore', { backup: before.backups[0] })
  }, 36, 1, { ...mutation, setup: async s => {
    for (let i = s.record.backups.length; i < 5; i++) await mutate(s, 'backup', {})
    // Each restore backs up the old library. Alternate two distinct valid
    // snapshots to detect a no-op restore or a stale response on every call.
    await mutate(s, 'write', { data: { ...snapshot, cleared: 1 } })
  } })
  // A 256-title library exercises non-trivial JSON validation and file I/O.
  const library = { ...snapshot, items: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [
    i + 1, { ...snapshot.items[1], show: { ...show, id: i + 1, title: '作品 ' + i, tags: ['日常', '推理', '校园'] },
      note: '稍后补完最后一集，' + i },
  ])) }
  const setupLibrary = async s => {
    const cookie = await s.signIn('bench1')
    s.library = data => s.privateApi('profile', data, { cookie })
    const saved = await s.library({ op: 'write', revision: 0, scope: profileScope('bench1'), data: library })
    assert.equal(saved.status, 200)
    s.libraryRev = json(saved).revision
  }
  add('library read 256', s => s.library({ op: 'read' }), 100, 6, { prepare: setupLibrary })
  add('library write 256', async (s, i) => {
    const updated = { ...library, items: { ...library.items, 1: { ...library.items[1], note: '进度 ' + i } } }
    const r = await s.library({ op: 'write', data: updated, revision: s.libraryRev, scope: profileScope('bench1') })
    if (r.status === 200) {
      r.record = json(r)
      assert.equal(r.record.revision, s.libraryRev + 1)
      s.libraryRev = r.record.revision
    }
    return r
  }, 32, 1, { mutation: true, validate: (r, i) => r.record.data.items[1].note === '进度 ' + i && Object.keys(r.record.data.items).length === 256 })
  add('login and logout', async s => {
    const cookie = await s.signIn('other')
    const r = await s.call('/logout', '', { login: true, headers: { cookie } })
    assert.equal(r.status, 303)
    assert.equal(r.headers.location, '/login')
    return s.call('/check', undefined, { login: true, headers: { cookie } })
  }, 2048, 4, { status: 401, dynamic: true })
  // Create fresh temporary accounts before each sample. Stay within the real
  // eight-request limit, including during warmup. No model provider is called.
  for (const stream of [false, true]) {
    const prepareAsk = async s => {
      s.askCookies = []
      for (let j = 0; j < 10; j++) {
        s.askId = (s.askId ?? 1) + 1
        const cookie = await s.signIn('bench' + s.askId)
        const r = await s.privateApi('ask', { op: 'save', ...config }, { cookie })
        assert.equal(r.status, 200)
        s.askCookies.push(cookie)
      }
    }
    add(stream ? 'AI timeline relay' : 'AI question relay', (s, i) => s.privateApi('ask',
      { question: '测试', ...(stream && { timeline: true }) },
      { cookie: s.askCookies[i % 10], ...(stream && { accept: 'text/event-stream' }) }), 80, 4,
      { n: 80, setup: prepareAsk, beforeSample: prepareAsk, dynamic: true })
  }
  add('room state', async (s, i) => {
    const { sender, receiver } = s.room
    const time = i % 100
    sender.ws.send(JSON.stringify({ kind: 'state', position: { ...sender.position, time } }))
    const packet = await receiver.next()
    const end = performance.now()
    assert.equal(packet.kind, 'state')
    assert.equal(packet.position.time, time)
    return { status: 200, headers: {}, bytes: Buffer.from(String(time)), firstByte: end, end }
  }, 4096, 1, {
    dynamic: true, validate: (r, i) => r.bytes.toString() === String(i % 100),
    setup: async s => {
      const sender = await connectRoom(s, '发送', 'load')
      const receiver = await connectRoom(s, '接收', 'load')
      await sender.next()
      await receiver.next()
      s.room = { sender, receiver }
    },
    close: s => { s.room.sender.ws.close(); s.room.receiver.ws.close() },
  })
  if (withBrowser) add('isolated Chromium', api('resolve', { url: media + '/dynamic' }, { local: true }), 4, 1)
  return entries
}

// Fixed requests use a separate concurrent loopback client. The original
// node:http client remains available for end-to-end checks and mutations.
const loadDriver = process.env.BENCH_DRIVER ?? 'parallel'
assert(['parallel', 'node'].includes(loadDriver))
let driver, readings

async function measure(s, entry, reference, round) {
  if (entry.beforeSample) await entry.beforeSample(s)
  if (loadDriver === 'node' || (entry.validate && !entry.stream) || entry.dynamic || entry.mutation)
    return measureNode(s, entry, hash(reference.bytes), round)
  if (!driver) {
    driver = spawn(join(binaries, 'parity'), ['-test.run=^TestLoadDriver$', '-test.timeout=0'],
      { env: { PARITY_LOAD_DIR: root } })
    processes.push(driver)
    driver.stderr.pipe(process.stderr)
    readings = createInterface({ input: driver.stdout })[Symbol.asyncIterator]()
  }
  const expected = entry.stream
    ? reference.bytes.toString().replace(/(\/media\/)[\w-]{32}\//, '$1' + '\0'.repeat(32) + '/') : reference.bytes
  const spec = { ...reference.wire, n: entry.n, parallel: entry.parallel, stream: entry.stream,
    status: reference.status, size: reference.bytes.length, digest: hash(expected) }
  driver.stdin.write(JSON.stringify(spec) + '\n')
  const { value, done } = await readings.next()
  assert(!done, 'load driver stopped')
  if (!value.startsWith('{')) throw Error(value + ' ' + (await readings.next()).value)
  return { ...JSON.parse(value), rssMiB: rss(s.child) }
}

async function measureNode(s, entry, sample, round) {
  const { n, parallel, run, validate, status = 200 } = entry
  let cursor = 0, failures = 0, bytes = 0
  const ms = [], ttfb = []
  const start = performance.now()
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (cursor < n) {
      const i = ++cursor + (round + 1) * n
      const t = performance.now()
      try {
        const r = await run(s, i)
        if (r.status !== status || !(validate ? validate(r, i) : hash(r.bytes) === sample)) {
          failures++
          continue
        }
        ms.push(r.end - t)
        ttfb.push(r.firstByte - t)
        bytes += r.bytes.length
      } catch (err) {
        if (!failures) console.error(entry.name, s.kind, err.message)
        failures++
      }
    }
  }))
  const elapsed = performance.now() - start
  if (!ms.length) throw Error(s.kind + " failed every request for " + entry.name)
  return { n, ok: ms.length, failures, bytes, rps: ms.length * 1000 / elapsed, rssMiB: rss(s.child),
    p50: percentile(ms, .5), p95: percentile(ms, .95), p99: percentile(ms, .99), ttfb95: percentile(ttfb, .95) }
}
function summary(samples) {
  const total = key => samples.reduce((v, s) => v + s[key], 0)
  return { n: total('n'), ok: total('ok'), ...Object.fromEntries(['rps', 'p50', 'p95', 'p99', 'ttfb95', 'rssMiB'].map(k =>
    [k, format(median(samples.map(s => s[k])))])) }
}
async function benchmark(pair, signed) {
  assert(Number.isInteger(rounds) && rounds > 0 && scale > 0 && Number.isFinite(scale))
  const startup = await coldStart()
  const filter = process.env.BENCH_FILTER && new RegExp(process.env.BENCH_FILTER, 'i')
  const suites = scenarios(pair, signed)
  const failures = []
  for (const entry of suites) {
    const [node, go] = entry.pair
    if (entry.prepare) await Promise.all(entry.pair.map(s => entry.prepare(s)))
    if (filter && !filter.test(entry.name)) continue
    if (entry.setup) await Promise.all(entry.pair.map(s => entry.setup(s)))
    // Only the driver setup needs an encoded copy of the request. In
    // particular, avoid base64-encoding whole libraries on timed writes.
    captureWire = true
    const warm = await Promise.all(entry.pair.map(s => entry.run(s, 0)))
    captureWire = false
    if (!entry.mutation) assert.deepEqual(comparable(warm[1]), comparable(warm[0]), entry.name)
    for (const reply of warm) {
      assert.equal(reply.status, entry.status ?? 200, entry.name)
      if (entry.validate) assert(entry.validate(reply, 0), entry.name)
    }
    // A hot cache can complete a few hundred requests in only a few
    // milliseconds. Give short, fixed scenarios enough work to amortize jitter.
    if (entry.n >= 140 * scale && !entry.dynamic && (!entry.validate || entry.stream))
      entry.n = Math.max(entry.n, Math.ceil(2048 * scale))
    // A sample of 1,000 leaves ten observations above P99, so an isolated
    // delay flushing a profile is less likely to dominate a whole round.
    if (strict && entry.mutation) entry.n = Math.max(entry.n, 1000)
    const samples = { node: [], go: [] }
    for (const [s, w] of [[node, warm[0]], [go, warm[1]]]) {
      const small = { ...entry, n: Math.min(entry.n, Math.max(entry.parallel * 2, 4)) }
      await measure(s, small, w, -1)
    }
    for (let trial = 0; trial < rounds; trial++) {
      const order = (trial + results.length) % 2 ? [1, 0] : [0, 1]
      for (const i of order) {
        const s = entry.pair[i]
        samples[s.kind].push(await measure(s, entry, warm[i], trial))
      }
    }
    if (entry.close) for (const s of entry.pair) entry.close(s)
    const n = summary(samples.node), g = summary(samples.go)
    // Compare unrounded measurements. Always report secondary regressions,
    // including on runs that use the basic throughput and P95 gate.
    const regressions = ['rps', 'p50', 'p95', 'p99', 'ttfb95', 'rssMiB'].filter(key => {
      const diff = median(samples.go.map(v => v[key])) - median(samples.node.map(v => v[key]))
      return key === 'rps' ? diff < 0 : diff > 0
    })
    if (g.n !== n.n || g.n !== g.ok || n.n !== n.ok) regressions.unshift('success')
    const pass = !regressions.some(k => strict || ['rps', 'p95', 'success'].includes(k))
    if (!pass) failures.push(entry.name)
    results.push({ name: entry.name, parallel: entry.parallel, node: n, go: g, pass, regressions, samples })
    console.log(pass ? 'PASS' : 'FAIL', entry.name.padEnd(25), 'ok', n.ok, g.ok, '/', n.n,
      'p95', n.p95, g.p95, 'ms', 'rps', n.rps, g.rps, ...(regressions.length ? ['regressed', ...regressions] : []))
  }
  assert(results.length)
  assert.deepEqual(upstream.unexpected, [])
  if (startup.go.startMs > startup.node.startMs || startup.go.rssMiB > startup.node.rssMiB) failures.push('production cold start')
  if (startup.go.rss128MiB > startup.node.rss128MiB) failures.push('128 keep-alive connections')
  mkdirSync('.local', { recursive: true, mode: 0o700 })
  const summaryFile = resolve(filter ? '.local/go-benchmark-filtered.json' : '.local/go-benchmark.json')
  writeFileSync(summaryFile, JSON.stringify({ timestamp: new Date(), platform: process.platform, arch: process.arch,
    node: process.version, go: prebuilt ? 'prebuilt' : execFileSync('go', ['version'], { encoding: 'utf8' }).trim(),
    binarySHA256: hash(readFileSync(join(binaries, 'kazumi'))), fixtureSHA256: hash(readFileSync(join(binaries, 'parity'))),
    rounds, scale, strict, cpuLayout, loadDriver, goProcs: pair[1].parallelism, withBrowser, withAdmin, checks, startup, results, failures }, null, 2) + '\n')
  console.log('Benchmark:', results.length, 'workloads,', failures.length, 'failed.', summaryFile)
  if (failures.length) {
    console.error('Not at parity:', failures.join(', '))
    process.exitCode = 1
  }
}

try {
  if (!existsSync('dist/version.json')) execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })
  if (!prebuilt) execFileSync('go', ['test', ...(race ? ['-race'] : []), '-c', '-o', join(root, 'parity'), './backend'], { stdio: 'inherit' })
  const playback = withPlayback && await import('./go-playback.mjs')
  const soak = withSustained && await import('./go-sustained.mjs')
  if (soak && originMode === 'worker') upstream = await soak.startOrigin()
  else {
    upstream = await fixtures(playback ? playback.clips(root) : undefined)
    servers.push(upstream.upstream)
  }
  const pair = await Promise.all(['node', 'go'].map(k => start(k)))
  if (process.argv.includes('--catalog')) await compareCatalog(pair)
  await compareApis(pair)
  await compareStreams(pair)
  await comparePrivate(pair)
  await rooms(pair)
  if (playback) checks += await playback.verifyPlayback(pair)
  const signed = await Promise.all(['node', 'go'].map(k => start(k, true)))
  await check(signed, 'capabilities with credentials', s => s.api('capabilities'))
  for (const p of [{ q: '测试 & 一' }, { bgm: 123 }, { series: 5 }, { episode: 123, convert: 2 }])
    await check(signed, 'signed danmaku', s => s.api('danmaku', p))
  assert.deepEqual((await fixtureStats()).unexpected, [])
  console.log('Parity checks passed:', checks)
  if (soak) {
    await soak.sustained(pair, { hash, percentile, median, format, rss, cpuLayout, origin: originMode })
    assert.deepEqual((await fixtureStats()).unexpected, [])
  }
  if (bench) await benchmark(pair, signed)
} finally {
  for (const agent of agents) agent.destroy()
  await Promise.all(processes.map(async child => {
    if (child.exitCode === null && !child.signalCode) {
      const stopped = once(child, 'exit')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      child.stdin.end()
      await stopped
      clearTimeout(timer)
    }
    if (child.exitCode !== 0) {
      console.error('Test process failed:', child.exitCode ?? child.signalCode)
      process.exitCode = 1
    }
  }))
  await upstream?.stop?.()
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
  rmSync(root, { recursive: true, force: true })
}
