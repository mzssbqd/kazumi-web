// Exercise the actual --login entrypoints against disposable SQLite files.
// No public ports, Caddy credentials, real profile directories or upstream calls.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { setTimeout as pause } from 'node:timers/promises'

const origin = 'https://player.example.org'
const local = 'http://127.0.0.1:25775'
const rounds = Number(process.env.MEMBER_ROUNDS || 9)
assert(Number.isInteger(rounds) && rounds > 0 && rounds <= 100)
const go = resolve(process.env.KAZUMI_TEST_BIN_DIR || '.local', 'kazumi')
assert(existsSync(go), 'Run npm run go:build first')
const root = mkdtempSync(join(tmpdir(), 'kzm-'))
const password = '临时🌱:' + randomBytes(16).toString('hex')
const secret = randomBytes(32).toString('hex')
const mock = join(root, 'offline.mjs')
const measures = { node: {}, go: {} }
const requests = { node: 0, go: 0 }
const assets = new Map()

async function start(kind, profiles) {
  const dir = mkdtempSync(join(root, 'run-'))
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir,
    KAZUMI_PUBLIC_ORIGIN: origin, KAZUMI_PROFILE_DIR: profiles, KAZUMI_RUN_DIR: dir,
    KAZUMI_ADMIN_DIR: dir, KAZUMI_GATEWAY_USERS: 'gateway, Other', KAZUMI_PROFILE_RENAME: 'retired:gateway',
    KAZUMI_AI: '1', KAZUMI_AI_DIR: dir, KAZUMI_AI_SECRET: secret,
  }
  const proc = kind === 'go'
    ? spawn(go, ['--login', '--prewarm=false'], { env })
    : spawn(process.execPath, ['--import', mock, 'server/login.ts'], { env })
  const agent = new Agent({ keepAlive: true })
  const closed = once(proc, 'close')
  let errors = ''
  proc.stderr.on('data', data => { errors += data })
  proc.stdout.resume()
  async function stop() {
    agent.destroy()
    if (proc.exitCode === null) proc.kill('SIGTERM')
    await closed
    assert(!errors.includes(password) && !errors.includes(secret))
  }
  async function send(path, body, want = 200, headers = {}, label) {
    const admin = path === '/manage' || path.startsWith('/admin/') || path === '/health'
    const site = admin ? local : origin
    const form = typeof body === 'string'
    const payload = form ? body : JSON.stringify(body)
    const options = {
      agent, socketPath: join(dir, admin ? 'accounts.sock' : path.startsWith('/web/') ? 'web.sock' : 'login.sock'),
      path: path.startsWith('/admin/') ? path.slice(6) : path.startsWith('/web/') ? path.slice(4) : path,
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        host: new URL(site).host, origin: site, 'x-forwarded-proto': 'https', 'x-kazumi': 'web',
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers,
      },
    }
    const before = performance.now()
    const req = request(options)
    req.setTimeout(15000, () => req.destroy(Error('Timed out: ' + path)))
    const response = once(req, 'response')
    req.end(payload)
    const [res] = await response
    const bytes = await buffer(res)
    const elapsed = performance.now() - before
    assert.equal(res.statusCode, want, kind + ' ' + path + ' ' + (body?.op || ''))
    requests[kind]++
    if (label) (measures[kind][label] ??= []).push(elapsed)
    const data = res.headers['content-type']?.split(';')[0] === 'application/json' && bytes.length ? JSON.parse(bytes) : undefined
    const cookie = res.headers['set-cookie']?.[0]?.split(';')[0]
    return { cookie, data, headers: res.headers, bytes }
  }
  try {
    for (let i = 0; i < 1000; i++) {
      if (['web.sock', 'login.sock', 'accounts.sock', 'ticket'].every(file => existsSync(join(dir, file)))) break
      if (proc.exitCode !== null || i === 999) throw Error('Failed to start ' + kind + ' login fixture')
      await pause(10)
    }
    assert.equal(statSync(join(dir,'ticket')).mode & 0o777, 0o640)
    assert.equal(statSync(join(dir,'accounts.sock')).mode & 0o777, 0o660)
    assert.deepEqual((await send('/health')).data, { service: 'fanying-admin' })
    for (const port of [1024, 43210, 65535]) {
      const host = '127.0.0.1:' + port
      const headers = { host, origin: 'http://' + host }
      await send('/health', undefined, 200, headers)
      const denied = await send('/manage', { op: 'list' }, 401, headers)
      assert.equal(denied.data.error, '请通过 SSH 启动器重新打开后台。')
      await send('/manage', { op: 'list' }, 403, { host })
    }
    for (const port of ['1023', '65536', '01024', '+1024']) {
      const host = '127.0.0.1:' + port
      await send('/health', undefined, 403, { host, origin: 'http://' + host })
    }
    for (const path of ['/admin/', '/admin/admin.js', '/admin/admin.css', '/admin/display.woff2',
      '/admin/symbol.svg', '/login', '/login?join']) {
      const { bytes, headers } = await send(path)
      const signature = [createHash('sha256').update(bytes).digest('hex'),
        ...['content-security-policy','cache-control','content-type','referrer-policy',
          'x-content-type-options','cross-origin-resource-policy'].map(key => headers[key])]
      if (assets.has(path)) assert.deepEqual(signature, assets.get(path), path)
      else assets.set(path, signature)
    }
    const ticket = readFileSync(join(dir, 'ticket'), 'utf8')
    const enter = { op: 'enter', ticket }
    for (const headers of [{ origin }, { host: 'example.org' }, { 'sec-fetch-site': 'cross-site' }])
      await send('/manage', enter, 403, headers)
    await send('/manage', { op: 'list' }, 401)
    await send('/manage', { extra: 'x'.repeat(4096) }, 413)
    const session = (await send('/manage', enter)).data.session
    assert.equal(session.length, 43)
    assert.notEqual(readFileSync(join(dir, 'ticket'), 'utf8'), ticket)
    await send('/manage', enter, 401)
    const manage = async (body, status, metric) =>
      (await send('/manage', body, status, { 'x-admin-session': session }, metric)).data
    const signup = (body, status, headers, metric) => send('/login?join', body, status, headers, metric)
    const login = async (username, metric, pass = password, valid = pass === password, ua = 'Linux') => {
      const { cookie, headers } = await send('/login', new URLSearchParams({ username, password: pass }).toString(), 303, { 'user-agent':ua }, metric)
      assert.equal(headers.location, valid ? '/' : '/login?error=invalid')
      assert.equal(!!cookie, valid)
      return cookie
    }
    const api = async (cookie, body, status, name = 'profile') =>
      (await send('/api/' + name, body, status, { cookie })).data
    return { kind, send, stop, manage, join:signup, login, api }
  } catch (error) {
    await stop()
    throw error
  }
}

async function cycle(s, i) {
  const metric = label => i ? label : undefined
  const name = 'Member_' + i
  const create = { op: 'create', name: 'Direct_' + i, password }
  if (!i) {
    for (const reserved of ['Gateway', 'OTHER', 'Retired'])
      await s.manage({ ...create, name: reserved }, 409)
    await s.manage({ ...create, password: 'short' }, 400)
    await s.manage({ ...create, password: 'test-password\ud800' }, 400)
    await s.join({ op: 'check', token: '' }, 410)
    await s.join({ op: 'join', name, password }, 410)
  }
  const members = await s.manage(create, 200, metric('create'))
  assert.equal(members.members[0].name, create.name)
  assert.deepEqual(Object.keys(members.members[0]).sort(), ['ai','created','disabled','name','note','source'])
  const first = await s.manage({ op: 'invite' }, 200, metric('invite'))
  assert(first.link.startsWith(origin + '/login?join#'))
  await s.manage({ op: 'revoke', id: first.id }, 200, metric('revoke'))
  const tokenOf = link => new URL(link).hash.slice(1)
  await s.join({ op: 'check', token: tokenOf(first.link) }, 410)
  const active = await s.manage({ op: 'invite' })
  const token = tokenOf(active.link)
  const signup = { op:'join', token, name, password }
  await s.join({ op: 'check', token }, 200, {}, metric('check'))
  if (!i) {
    await s.join(signup, 403, { origin: local })
    await s.join({ ...signup, name: create.name.toUpperCase() }, 409)
    await s.join({ ...signup, password: 'weak' }, 400)
    await s.join({ ...signup, name: 'retired' }, 409)
  }
  const { cookie } = await s.join(signup, 200, {}, metric('join'))
  assert(cookie)
  await s.join(signup, 410)
  await s.join(signup, 409, { cookie })
  const info = await s.api(cookie, { op:'read' })
  assert.equal(info.username, name)
  const signed = await s.login(name.toUpperCase(), metric('login'))
  const profile = (await s.send('/api/profile', { op:'read' }, 200, { cookie: signed }, metric('profile'))).data
  assert.equal(profile.scope, info.scope)
  assert.equal(profile.username, name)
  assert.equal(profile.activity, true)
  assert.equal(info.activity, true)
  assert.deepEqual(await s.api(signed, { op: 'identity' }), { scope: info.scope })
  const poll = await s.api(signed, { op: 'read', revision: profile.revision })
  assert.equal(poll.unchanged, true)
  assert.equal(poll.activity, undefined)
  if (!i) {
    await s.login(name, undefined, 'incorrect')
    const direct = await s.login(create.name)
    await s.api(direct, { op:'read', scope:info.scope }, 403)
    await s.send('/manage', { op:'list' }, 401, { cookie })
    await s.send('/logout', '', 303, { cookie })
    await s.api(cookie, { op:'read' }, 401)
  }
  const list = await s.manage({ op:'list' }, 200, metric('list'))
  assert.equal(list.members.length, (i+1)*2)
  assert.equal(list.invites.length, 0)
}


async function dashboard(s) {
  const name = 'OperatorTest'
  const list = () => s.manage({ op:'list' })
  const caps = async () => (await s.send('/web/api/capabilities',{})).data.ai
  const activity = (cookie, event, status=204) => s.send('/login?activity', { event }, status, cookie ? { cookie } : {})
  const { policy, health } = await list()
  assert.deepEqual(policy, { registration:true, ai:true, relay:true, hours:12, devices:0, inviteHours:24,
    announcement:'', relayLimit:0 })
  assert.equal(health.web, true)
  assert.equal(health.ask, false)
  assert.equal(health.verify, false)
  assert.equal(health.load.length, 3)
  assert(health.dbSize > 0 && health.disk > 0 && health.total > 0 && health.rss > 0,
    'missing resource counters for ' + s.kind + ': ' + JSON.stringify(health))
  assert((health.runtime || health.node).length > 0)
  assert.equal(await caps(), true)
  for (const settings of [{ hours:2 },{ ai:1 },{ devices:-1 },{ devices:0.5 },{ devices:21 },{ inviteHours:12 },
    { registration:null },{ relayLimit:100001 },{ announcement:'🌱'.repeat(76) }])
    await s.manage({ op:'settings', ...policy, ...settings },400)
  await s.manage({ op:'invite', note:'x'.repeat(81) },400)
  await s.manage({ op:'invite', hours:0 },400)
  const invite = await s.manage({ op:'invite', hours:6, note:'  试用  ' })
  assert.equal(invite.history[0].note,'试用')
  assert.equal(invite.history[0].expires-invite.history[0].created,6*3600000)
  const token = new URL(invite.link).hash.slice(1)
  const settings = { ...policy, registration:false, ai:false, relay:false, hours:1, devices:2, inviteHours:6,
    announcement:'<strong>更新 & 登录</strong>', relayLimit:42 }
  await s.manage({ op:'settings', ...settings })
  assert((await s.send('/login')).bytes.toString().includes('&lt;strong&gt;更新 &amp; 登录&lt;/strong&gt;'))
  await s.join({ op:'check',token },403)
  await s.join({ op:'join',token,name,password },403)
  await s.manage({ op:'invite' },403)
  assert.equal(await caps(), false)
  await s.send('/web/api/stream',{},403)
  await s.send('/web/media/test',undefined,403)
  await s.manage({ op:'settings', ...settings, registration:true })
  const first = (await s.join({ op:'join',token,name,password },200,{'user-agent':'iPad'})).cookie
  await s.api(first, {op:'status'},403,'ask')
  const initial = await s.api(first, {op:'read'})
  const second = await s.login(name, undefined, password, true, 'Android')
  const third = await s.login(name, undefined, password, true, 'Macintosh')
  await s.api(first, {op:'read'},401)
  await s.send('/check',undefined,204,{ cookie:second, 'x-forwarded-method':'GET', 'x-forwarded-uri':'/?search=q' })
  await activity('', 'play',401)
  await activity(second, 'unexpected',400)
  await activity(second,'play')
  await activity(second,'pulse')
  await activity(third,'error')
  await activity(third,'pulse')
  const active = await list()
  const own = active.sessions.filter(row => row.user === name)
  assert.deepEqual(own.map(row => row.device),['Android','macOS'])
  assert(own.every(row => row.expires-row.started === 3600000))
  assert.equal(active.playing,1)
  assert.equal(active.days.length,30)
  assert.equal(active.history[0].recipient,name)
  assert(active.history[0].ended > 0)
  const day = active.days.at(-1)
  assert(day.tracked && day.users > 0 && day.requests >= 4 && day.relay > 0)
  assert.deepEqual([day.views,day.plays,day.errors],[1,1,1])
  const text = JSON.stringify(active)
  for (const credential of [secret, token, password, second.split('=')[1], third.split('=')[1], 'member:', 'principal', 'digest'])
    assert(!text.includes(credential))
  await activity(third,'stop')
  await s.manage({ op:'kick', name, id:'' },400)
  await s.manage({ op:'kick', name, id:own[0].id })
  await s.manage({ op:'kick', name, id:own[0].id },409)
  await s.api(second,{ op:'read' },401)
  assert.equal((await list()).playing,0)
  await s.manage({ op:'settings', ...policy })
  assert.equal(await caps(),true)
  await s.manage({ op:'edit',name,note:' 新成员 ',ai:false })
  await s.api(third, {op:'status'},403,'ask')
  await s.manage({ op:'edit',name,note:'新成员',ai:true })
  await s.api(third, {op:'status'},200,'ask')
  await s.manage({ op:'disable',name:name.toLowerCase() },404)
  await s.manage({ op:'disable',name })
  await s.api(third,{op:'read'},401)
  await s.login(name,undefined,password,false)
  await s.manage({ op:'enable',name })
  const fourth = await s.login(name)
  const updated = password + '2'
  await s.manage({ op:'reset',name,password:updated })
  await s.api(fourth,{op:'read'},401)
  await s.login(name,undefined,password,false)
  const fifth = await s.login(name,undefined,updated,true)
  await s.manage({ op:'rename',name,next:'gateway' },409)
  const next = name+'_2'
  await s.manage({ op:'rename',name,next })
  await s.api(fifth,{op:'read'},401)
  const last = await s.login(next,undefined,updated,true)
  const profile = await s.api(last, {op:'read'})
  assert.equal(profile.scope,initial.scope)
  assert.equal(profile.username,next)
  const done = await s.manage({ op:'kick', name:next })
  await s.api(last, {op:'read'},401)
  assert(done.access.some(a => a.user===next && a.logins===6))
  assert(done.audit.some(a => a.action==='修改登录名'))
  assert.equal(done.members.find(m => m.name===next).note,'新成员')
  await s.manage({ op:'exit' })
  await s.manage({ op:'list' },401)
}

// Stop each server before the other opens the same profile and account store.
// Check both migration directions, including invites still live at shutdown.
async function switchBack() {
  const profiles = join(root, 'shared')
  let scope, link, other, previousCookie
  for (const [i, kind] of ['go','node','go'].entries()) {
    const s = await start(kind, profiles)
    try {
      if (previousCookie) await s.api(previousCookie, { op:'read' }, 401)
      const baseline = await s.manage({op:'list'})
      if (i) {
        assert.equal(baseline.policy.relayLimit, 500+i)
        assert.equal(baseline.policy.devices, 2)
        assert.equal(baseline.members.find(m => m.name==='Traveler').note,'migration-'+i)
        assert(baseline.audit.some(a=>a.action==='更新设置'))
        assert.equal(baseline.history[0].note,'pass-'+i)
        assert.equal(baseline.sessions.length,0)
      } else await s.manage({ op:'create', name:'Traveler', password })
      const cookie = await s.login('TRAVELER')
      const state = await s.api(cookie, { op:'read' })
      assert.equal(state.username, 'Traveler')
      assert.equal(state.revision, i)
      if (i) {
        assert.equal(state.scope, scope)
        assert.equal(state.data.cleared, i)
        const config = await s.api(cookie, { op:'status' }, 200, 'ask')
        assert.equal(config.model, 'fixture/' + i)
        assert(config.configured && !('key' in config))
        const token = new URL(link).hash.slice(1)
        const { cookie: invited } = await s.join({ op:'join', name:'Invited_' + i, password, token })
        await s.join({ op:'check', token }, 410)
        const peer = await s.api(invited, { op:'read' })
        assert.notEqual(peer.scope, scope)
        assert.equal((await s.api(invited, { op:'status' }, 200, 'ask')).configured, false)
        if (other) assert.equal((await s.api(await s.login('invited_1'), { op:'read' })).scope, other)
        other = peer.scope
      }
      scope = state.scope
      const data = { schema:1, cleared:i+1, items:{}, history:{} }
      await s.api(cookie, { op:'write', revision:i, scope, data })
      await s.api(cookie, { op:'save', baseURL:'https://models.example.org/v1',
        model:'fixture/' + (i+1), key:randomBytes(20).toString('hex') }, 200, 'ask')
      await s.manage({ op:'settings',...baseline.policy, relayLimit:501+i, devices:2 })
      await s.manage({ op:'edit', name:'Traveler',note:'migration-'+(i+1),ai:true })
      link = (await s.manage({ op:'invite',note:'pass-'+(i+1) })).link
      previousCookie = cookie
    } finally {
      await s.stop()
    }
  }
}

const backends = []
try {
  writeFileSync(mock, 'globalThis.fetch = async () => Response.json({})')
  for (const kind of ['node','go']) backends.push(await start(kind, join(root, kind)))
  for (let i = 0; i <= rounds; i++)
    for (const server of i % 2 ? backends.toReversed() : backends) await cycle(server, i)
  for (const s of backends) await dashboard(s)
  for (const s of backends.splice(0)) await s.stop()
  const pairedRequests = { ...requests }
  await switchBack()
  const median = xs => xs.toSorted((a,b) => a-b)[Math.floor(xs.length/2)]
  const summary = {}
  for (const name of Object.keys(measures.node)) {
    const row = {}
    for (const kind of ['node', 'go']) {
      const xs = measures[kind][name]
      assert.equal(xs.length, rounds)
      row[kind] = +median(xs).toFixed(4)
    }
    summary[name] = row
  }
  console.table(summary)
  const result = { rounds, requests, pairedRequests, measures, summary }
  mkdirSync('.local', { recursive:true })
  writeFileSync('.local/go-members.json', JSON.stringify(result, null, 2) + '\n')
  console.log('Accounts: PASS', requests, 'Go → Node → Go. Median ms, one warm-up per backend excluded.')
} finally {
  await Promise.allSettled(backends.map(s => s.stop()))
  rmSync(root, { recursive:true, force:true })
}
