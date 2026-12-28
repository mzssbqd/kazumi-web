import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { ServiceError } from './metadata.ts'
import type { Members } from './members.ts'

const assets = new Map([
  ['/', ['text/html; charset=utf-8', 'admin.html']],
  ['/admin.css', ['text/css; charset=utf-8', 'admin.css']],
  ['/admin.js', ['text/javascript; charset=utf-8', 'admin.js']],
  ['/symbol.svg', ['image/svg+xml', '../dist/symbol.svg']],
  ['/display.woff2', ['font/woff2', '../dist/fonts/display.woff2']],
])

export async function readCommand(req: IncomingMessage, origin: string) {
  if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-kazumi'] !== 'web' ||
      req.headers['content-type'] !== 'application/json' ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
    throw new ServiceError('仅接受本站请求', 403)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 4096) {
      req.resume()
      throw new ServiceError('请求过长', 413)
    }
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString())
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { /* Reject malformed JSON without echoing any input. */ }
  throw new ServiceError('请求格式有误')
}

export function reply(res: ServerResponse, result: unknown) {
  const status = result instanceof ServiceError ? result.status : result instanceof Error ? 503 : 200
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(result instanceof Error ?
    { error: result instanceof ServiceError ? result.message : '服务暂不可用，请稍后重试。' } : result))
}

// This listener is never mounted in Caddy. The SSH user reads a single-use
// ticket out of band so other local users cannot ride an open loopback tunnel.
export function listenAdmin(dir: string, origin: string, store: Members) {
  const socket = join(dir, 'accounts.sock')
  const file = join(dir, 'ticket')
  const secret = () => randomBytes(32).toString('base64url')
  function rotate() {
    const value = secret()
    const tmp = file + '.' + secret()
    writeFileSync(tmp, value, { flag: 'wx', mode: 0o600 })
    chmodSync(tmp, 0o640)
    renameSync(tmp, file)
    return value
  }
  let ticket = rotate()
  const sessions = new Map<string, number>()
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Referrer-Policy', 'same-origin')
    const host = req.headers.host || ''
    const local = /^127\.0\.0\.1:([1-9]\d{3,4})$/.exec(host)
    if (req.socket.remoteAddress !== undefined || !local || Number(local[1]) < 1024 || Number(local[1]) > 65535 ||
        (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        !['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site']))
      throw new ServiceError('拒绝访问', 403)
    if (req.method === 'GET') {
      if (req.url === '/health') return reply(res, { service: 'fanying-admin' })
      const asset = assets.get(req.url || '')
      if (!asset) throw new ServiceError('没有此页面', 404)
      const body = readFileSync(new URL(asset[1], import.meta.url))
      res.writeHead(200, { 'Content-Type': asset[0] }).end(body)
      return
    }
    if (req.url !== '/manage') throw new ServiceError('没有此操作', 404)
    const body = await readCommand(req, 'http://' + host)
    if (body.op === 'enter' && body.ticket === ticket) {
      ticket = rotate()
      if (sessions.size >= 8) sessions.delete(sessions.keys().next().value!)
      const session = secret()
      sessions.set(session, Date.now() + 2 * 3600000)
      store.ops.audit('安全','登录管理后台','SSH')
      return reply(res, { session })
    }
    const key = req.headers['x-admin-session']
    if (typeof key !== 'string' || (sessions.get(key) ?? 0) <= Date.now())
      throw new ServiceError('请通过 SSH 启动器重新打开后台。', 401)
    const { op, name } = body
    if (op === 'exit') {
      sessions.delete(key)
      store.ops.audit('安全','退出管理后台','SSH')
      return reply(res, { ok: true })
    }
    const result: Record<string, unknown> = {}
    if (op === 'invite') {
      const { token, id } = store.invite(body.hours, body.note)
      result.id = id
      result.link = origin + '/login?join#' + token
    } else if (op === 'revoke') store.revoke(body.id)
    else if (op === 'create') await store.create(name, body.password, 'admin')
    else if (op === 'settings') store.ops.configure(body)
    else if (op === 'kick') {
      if (typeof name !== 'string' || (body.id !== undefined && (typeof body.id !== 'string' || !body.id)))
        throw new ServiceError('请选择会话')
      if (!store.ops.kick(name,body.id)) throw new ServiceError('会话已经结束，请刷新列表。',409)
    } else if (op !== 'list') await store.manage(body)
    reply(res, { ...store.snapshot(), ...result, health: await store.ops.health() })
  }
  if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket)
  const server = createServer((req, res) => handle(req, res).catch(error => reply(res, error)))
  return server.listen(socket, () => chmodSync(socket, 0o660))
}
