import { randomUUID } from 'node:crypto'
import { readFileSync, statfsSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { loadavg, totalmem, freemem, cpus } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ServiceError } from './metadata.ts'

export type Login = {
  user: string; principal?: string; expires: number; id: string; started: number
  seen: number; device: string; playing?: number; lastPulse?: number
}
const day = 86400000
const date = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10)
const initial = {
  registration: true, ai: true, relay: true, hours: 12, devices: 0, inviteHours: 24,
  announcement: '', relayLimit: 0,
}
export type Policy = typeof initial

function probe(path: string) {
  return new Promise<boolean>(resolve => {
    const socket = connect(path)
    const done = (value: boolean) => { socket.destroy(); resolve(value) }
    socket.setTimeout(1200, () => done(false))
    socket.once('error', () => done(false))
    socket.once('connect', () => done(true))
  })
}
function cgroup(name: string) {
  try { return Number(readFileSync('/sys/fs/cgroup/' + name, 'utf8')) || null } catch { return null }
}
function version() {
  try {
    const data = JSON.parse(readFileSync(new URL('../dist/version.json', import.meta.url), 'utf8'))
    return data.version + ' · ' + data.hash
  } catch { return '开发环境' }
}
const build = version()
export function operations(db: DatabaseSync, directory: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER, kind TEXT, action TEXT, target TEXT);
    CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, views INTEGER DEFAULT 0, logins INTEGER DEFAULT 0,
      failures INTEGER DEFAULT 0, joins INTEGER DEFAULT 0, plays INTEGER DEFAULT 0, errors INTEGER DEFAULT 0,
      relay INTEGER DEFAULT 0, requests INTEGER DEFAULT 0, faults INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS visitors (day TEXT, user TEXT, PRIMARY KEY(day,user)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS access (user TEXT PRIMARY KEY COLLATE NOCASE, last INTEGER, logins INTEGER);
  `)
  db.prepare('INSERT OR IGNORE INTO settings VALUES(2,?)').run(String(Date.now()))
  const start = Number(db.prepare('SELECT value FROM settings WHERE id=2').get()!.value)
  const previous = db.prepare('SELECT value FROM settings WHERE id=1').get()
  let policy: Policy = { ...initial, ...JSON.parse(String(previous?.value ?? '{}')) }
  const sessions = new Map<string, Login>()
  function audit(kind: '账号' | '邀请' | '会话' | '站点' | '安全', action: string, target = '') {
    db.prepare('INSERT INTO audit(at,kind,action,target) VALUES(?,?,?,?)').run(Date.now(), kind, action, target)
    db.exec('DELETE FROM audit WHERE id <= (SELECT MAX(id)-1000 FROM audit)')
  }
  function configure(data: Record<string, unknown>) {
    const { registration, ai, relay, hours, devices, inviteHours, announcement, relayLimit } = data
    if (typeof registration !== 'boolean' || typeof ai !== 'boolean' || typeof relay !== 'boolean' ||
        typeof hours !== 'number' || ![1,6,12,24,72,168].includes(hours) ||
        typeof devices !== 'number' || !Number.isInteger(devices) || devices < 0 || devices > 20 ||
        typeof inviteHours !== 'number' || ![1,6,24,72,168].includes(inviteHours) ||
        typeof announcement !== 'string' || announcement.length > 150 ||
        typeof relayLimit !== 'number' || !Number.isSafeInteger(relayLimit) || relayLimit < 0 || relayLimit > 100000)
      throw new ServiceError('请检查站点设置。')
    const next = { registration, ai, relay, hours, devices, inviteHours, announcement: announcement.trim(), relayLimit }
    const labels = { registration:'邀请注册', ai:'AI 找番', relay:'视频中转', hours:'会话时长',
      devices:'登录上限', inviteHours:'邀请时长', announcement:'登录公告', relayLimit:'流量提醒' }
    const changed = (Object.keys(labels) as (keyof Policy)[]).filter(k => next[k] !== policy[k])
    if (!changed.length) return
    db.prepare('INSERT OR REPLACE INTO settings VALUES (1,?)').run(JSON.stringify(next))
    policy = next
    audit('站点', '更新设置', changed.map(k => labels[k]).join('、'))
  }
  const ensure = db.prepare('INSERT OR IGNORE INTO daily(day) VALUES(?)')
  const increment = db.prepare(`UPDATE daily SET views=views+?,logins=logins+?,failures=failures+?,joins=joins+?,
    plays=plays+?,errors=errors+?,relay=relay+?,requests=requests+?,faults=faults+? WHERE day=?`)
  const unique = db.prepare('INSERT OR IGNORE INTO visitors VALUES(?,?)')
  const pending = new Map<string, number[]>()
  const counts = ['views','logins','failures','joins','plays','errors','relay','requests','faults'] as const
  let lastCleanup = ''
  function flush() {
    for (const [key, values] of pending) {
      ensure.run(key)
      increment.run(...values, key)
      pending.delete(key)
    }
    const today = date(Date.now())
    if (today !== lastCleanup) {
      const since = date(Date.now() - 29 * day)
      db.prepare('DELETE FROM daily WHERE day < ?').run(since)
      db.prepare('DELETE FROM visitors WHERE day < ?').run(since)
      lastCleanup = today
    }
  }
  function count(key: typeof counts[number], n = 1) {
    const today = date(Date.now())
    const values = pending.get(today) ?? counts.map(() => 0)
    values[counts.indexOf(key)] += n
    pending.set(today, values)

  }
  const timer = setInterval(() => {
    try { flush() } catch { console.error('暂时无法保存站点统计') }
  }, 15000).unref()
  function login(user: string) {
    db.prepare(`INSERT INTO access VALUES(?,?,1) ON CONFLICT(user)
      DO UPDATE SET last=excluded.last,logins=logins+1`).run(user, Date.now())
    count('logins')
    audit('会话','登录成功',user)
  }
  function visit(session: Login, view: boolean) {
    const now = Date.now()
    if (view || session.seen === session.started || date(session.seen) !== date(now))
      unique.run(date(now), session.user)
    session.seen = now
    if (view) count('views')
  }
  function kick(name: string, id?: string) {
    let removed = 0
    for (const [key, session] of sessions) {
      if (name === session.user && (!id || id === session.id)) {
        sessions.delete(key)
        removed++
      }
    }
    if (removed) audit('会话', id ? '结束单个会话' : '退出全部设备', name)
    return removed
  }
  function open(key: string, user: string, agent: string, principal?: string) {
    const now = Date.now()
    for (const [id, row] of sessions) if (row.expires <= now) sessions.delete(id)
    const own = [...sessions].filter(([, row]) => row.user === user)
    if (policy.devices) {
      while (own.length >= policy.devices) sessions.delete(own.shift()![0])
    }
    if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!)
    const device = /iPhone|iPad/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' :
      /Macintosh/.test(agent) ? 'macOS' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : '其他'
    const session = { id: randomUUID(), user, principal, started: now, seen: now,
      expires: now + policy.hours * 3600000, device }
    login(user)
    visit(session, false)
    sessions.set(key, session)
  }
  function snapshot() {
    const now = Date.now()
    flush()
    const active = [...sessions.values()].filter(s => s.expires > now)
    const playing = new Set(active.filter(s => s.playing && now - s.playing < 65000).map(s => s.user)).size
    const rows = db.prepare('SELECT * FROM daily ORDER BY day').all()
    const uv = db.prepare('SELECT day, COUNT(*) AS n FROM visitors GROUP BY day').all()
    const days = Array.from({ length: 30 }, (_, i) => {
      const key = date(now - (29 - i) * day)
      return { day: key, tracked: key >= date(start), users: uv.find(r => r.day === key)?.n ?? 0, ...rows.find(r => r.day === key) }
    })
    return {
      now, start, policy, days, playing,
      sessions: active.map(({ id, user, started, seen, expires, device }) => ({ id, user, started, seen, expires, device })),
      access: db.prepare('SELECT * FROM access').all(),
      audit: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 500').all(),
    }
  }
  function hostSample() {
    const sample = cpus().reduce((acc, { times }) => {
      acc.total += times.idle + times.user + times.nice + times.sys + times.irq
      acc.idle += times.idle
      return acc
    }, { total:0, idle:0 })
    return sample
  }
  let host = hostSample(), hostCpu = 0
  let cpu = process.cpuUsage(), sampled = performance.now(), percent = 0
  async function health() {
    const run = process.env.KAZUMI_RUN_DIR
    const ai = process.env.KAZUMI_AI_DIR
    const [web, verify, ask] = await Promise.all([
      run ? probe(join(run,'web.sock')) : null, run ? probe(join(run,'verify.sock')) : null,
      ai && process.env.KAZUMI_AI === '1' ? probe(join(ai,'ask.sock')) : null,
    ])
    const fs = statfsSync(directory)
    const elapsed = performance.now() - sampled
    if (elapsed > 1000) {
      const sample = hostSample()
      if (sample.total > host.total) hostCpu = Math.round(100 * (1 - (sample.idle - host.idle) / (sample.total - host.total)))
      host = sample
      const next = process.cpuUsage()
      percent = Math.round((next.user + next.system - cpu.user - cpu.system) / elapsed / 10)
      cpu = next
      sampled = performance.now()
    }
    return {
      web, verify, ask, build, node: process.version, uptime: process.uptime(), load: loadavg(), cores: cpus().length,
      hostCpu, cpu: percent, rss: process.memoryUsage.rss(), memory: cgroup('memory.current'), limit: cgroup('memory.max'),
      total: totalmem(), free: freemem(), disk: fs.blocks * fs.bsize, available: fs.bavail * fs.bsize,
      dbSize: statSync(join(directory,'members.sqlite')).size,
    }
  }
  return { audit, configure, sessions, count, visit, kick, open, snapshot, health,
    policy: () => policy, close() { clearInterval(timer); flush() } }
}
