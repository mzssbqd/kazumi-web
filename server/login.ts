import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { profileRequest } from './profile-api.ts'
import { profileStore } from './profiles.ts'
import { fromSiteProxy } from './ingress.ts'
import { listenAdmin, readCommand, reply } from './admin.ts'
import type { Login } from './operations.ts'
import { members, type Members } from './members.ts'
import { ServiceError } from './metadata.ts'
import { gateAsk } from './ask-api.ts'

const cookie = '__Host-kazumi'
const flags = '; Path=/; Secure; HttpOnly; SameSite=Lax'
const lifetime = 12 * 60 * 60 * 1000
const template = readFileSync(new URL('login.html', import.meta.url), 'utf8')
const picture = readFileSync(new URL('coast.webp', import.meta.url))
const joinPage = template
  .replace('登录 · 番映', '受邀注册 · 番映')
  .replace('欢迎回来', '欢迎加入')
  .replace('登录番映，继续追番。', '设置你的番映账号。每份邀请仅限一人使用。')
  .replace('action="/login"', 'action="/login?join"')
  .replace('placeholder="请输入账号"', 'pattern="[a-zA-Z0-9_]{3,24}" maxlength="24" placeholder="3–24 位字母、数字或下划线"')
  .replace('current-password', 'new-password')
  .replace('placeholder="请输入密码"', 'minlength="10" maxlength="128" placeholder="至少 10 位"')
  .replace('<button type="submit"><span>登录', '<button type="submit" disabled><span>注册并登录')
  .replace(/<script>[\s\S]*?<\/script>/, () => '<script>' + readFileSync(new URL('join.js', import.meta.url), 'utf8') + '</script>')
function inlineHash(template: string, tag: 'script' | 'style') {
  const source = template.split('<' + tag + '>')[1].split('</' + tag + '>')[0]
  return "'sha256-" + createHash('sha256').update(source.replaceAll('\r\n', '\n')).digest('base64') + "'"
}
const policy = (template: string) =>
  "default-src 'none'; img-src 'self' data:; style-src " +
  inlineHash(template, 'style') +
  '; script-src ' +
  inlineHash(template, 'script') +
  "; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

const csp = policy(template)
const joinCsp = policy(joinPage)

// Caddy continues to verify the original gateway accounts.
function verify(socketPath: string, authorization: string) {
  return new Promise<boolean>((resolve, reject) => {
    get(
      { socketPath, path: '/verify', headers: { authorization }, signal: AbortSignal.timeout(5000) },
      (reply) => {
        reply.resume()
        if (reply.statusCode === 204) resolve(true)
        else if (reply.statusCode === 401) resolve(false)
        else reject(new Error('登录验证暂不可用'))
      },
    ).on('error', reject)
  })
}

async function formCredentials(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') return 415
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 8192) {
      req.resume()
      return 413
    }
    chunks.push(chunk)
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString())
  const user = form.get('username')
  const password = form.get('password')
  if (!user || !password || user.includes(':') || form.size !== 2 || /[\0\r\n]/.test(user + password))
    return 400
  return { user, password, authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') }
}

export function loginServer(origin: string, verifySocket: string, profileDir?: string, rename = '', store?: Members) {
  // Keep both the on-disk ID and browser storage scope stable across a login rename.
  // Only the administrator may configure this binding. Retire the former login.
  const [previous, current] = rename.split(':')
  if (rename && (!/^[^:\s]+:[^:\s]+$/.test(rename) || previous === current))
    throw Error('请将 KAZUMI_PROFILE_RENAME 设置为旧登录名:新登录名')
  const binding = rename ? { previous, current } : undefined
  const profiles = profileDir ? profileStore(profileDir) : undefined
  const ask = gateAsk(profileDir)
  const sessions = store?.ops.sessions ?? new Map<string, Login>()
  const attempts = new Map<string, { count: number; until: number }>()

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const send = (code: number, body?: string | Buffer) => {
      res.statusCode = code
      res.end(body)
    }
    if (!fromSiteProxy(req, origin, true)) return send(403)
    const url = new URL(req.url!, origin)
    const redirect = (location: string) => {
      res.setHeader('Location', location)
      send(303)
    }
    const page = (status: number, message: string) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Content-Security-Policy', csp)
      const announcement = store?.ops.policy().announcement
      const html = announcement ? template.replace('登录番映，继续追番。', () =>
        announcement.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')) : template
      send(status, html.replace('<!--error-->', message))
    }
    if (url.pathname === '/login/coast.webp' && req.method === 'GET') {
      res.setHeader('Content-Type', 'image/webp')
      res.setHeader('Cache-Control', 'private, max-age=86400')
      return send(200, picture)
    }

    const token = req.headers.cookie
      ?.split(/;\s*/)
      .find((s) => s.startsWith(cookie + '='))
      ?.slice(cookie.length + 1)
    const current = token && createHash('sha256').update(token).digest('hex')
    const now = Date.now()
    const session = () => {
      const session = current ? sessions.get(current) : undefined
      return session && session.expires > Date.now() ? session : undefined
    }
    const verifiedUser = () => session()?.user
    const issue = (user: string, principal?: string) => {
      if (current) sessions.delete(current)
      const fresh = randomBytes(32).toString('base64url')
      const key = createHash('sha256').update(fresh).digest('hex')
      if (store) store.ops.open(key, user, req.headers['user-agent'] || '', principal)
      else {
        for (const [id, { expires }] of sessions) if (expires <= Date.now()) sessions.delete(id)
        if (sessions.size >= 128) sessions.delete(sessions.keys().next().value!)
        sessions.set(key, { user, principal, expires: now + lifetime, id: '', started: now, seen: now, device: '' })
      }
      res.setHeader('Set-Cookie', cookie + '=' + fresh + flags)
    }
    if (store && req.url === '/login?join') {
      if (req.method === 'GET') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Content-Security-Policy', joinCsp)
        return send(200, joinPage)
      }
      try {
        const body = await readCommand(req, origin)
        if (verifiedUser()) throw new ServiceError('已登录，请使用无痕窗口打开邀请链接。', 409)
        if (body.op === 'check') store.check(body.token)
        else if (body.op === 'join') {
          const member = await store.create(body.name, body.password, { token: body.token })
          issue(member.name, member.principal)
        } else throw new ServiceError('无效请求')
        return reply(res, { ok: true })
      } catch (error) {
        return reply(res, error)
      }
    }
    if (store && req.url === '/login?activity') {
      try {
        const { event } = await readCommand(req, origin)
        const item = session()
        if (!item) return send(401)
        if (!['play','error','pulse','stop'].includes(String(event))) return send(400)
        if (event === 'stop') item.playing = undefined
        else {
          if (event !== 'error') item.playing = now
          if (event !== 'pulse' && now - (item.lastPulse || 0) > 2000) {
            store.ops.count(event === 'play' ? 'plays' : 'errors')
            item.lastPulse = now
          }
        }
        return send(204)
      } catch (error) { return reply(res,error) }
    }
    if (url.pathname === '/api/ask') {
      const user = verifiedUser()
      if (store && user && !store.canAsk(user)) return reply(res, new ServiceError('管理员已暂停 AI 找番。',403))
      return ask(req, res, origin, session()?.principal ?? (binding && user === binding.current ? binding.previous : user))
    }
    if (url.pathname === '/api/profile') return profileRequest(req, res, origin, verifiedUser, profiles, binding, session()?.principal, !!store)
    const active = !!verifiedUser()
    let member: { name: string; principal: string } | undefined
    const authenticate = async (authorization: string, credentials?: { user: string; password: string }) => {
      const client = req.headers['x-kazumi-client']?.toString() || 'unknown'
      let bucket = attempts.get(client)
      if (!bucket || bucket.until <= now) {
        if (attempts.size >= 1024) attempts.delete(attempts.keys().next().value!)
        bucket = { count: 0, until: now + 60000 }
        attempts.set(client, bucket)
      }
      if (bucket.count >= 10) {
        res.setHeader('Retry-After', Math.ceil((bucket.until - now) / 1000))
        return 429
      }
      bucket.count++
      try {
        const match = credentials && await store?.authenticate(credentials.user, credentials.password)
        if (match === false || (!match && !(await verify(verifySocket, authorization)))) return 401
        member = match
        attempts.delete(client)
        return 204
      } catch {
        // Never pass on a verifier challenge, request headers or internal error details.
        return 503
      }
    }

    // Only the proxy's forward_auth subrequest reaches this path.
    if (url.pathname === '/check' && req.method === 'GET') {
      const verified = session()
      if (verified) {
        const uri = req.headers['x-forwarded-uri']?.toString().split('?')[0]
        const view = req.headers['x-forwarded-method'] === 'GET' && (uri === '/' || uri === '/index.html')
        store?.ops.visit(verified, view)
        return send(204)
      }
      // Browsers can silently replay HTTP auth cached before the switch to forms.
      // A browser must not be logged straight back in by that header after logout.
      const basic = req.headers.authorization
      if (basic && !req.headers['sec-fetch-site'] && req.headers['sec-fetch-mode'] !== 'navigate')
        return send(/^Basic /i.test(basic) ? await authenticate(basic) : 401)
      const path = req.headers['x-forwarded-uri']?.toString().split('?')[0]
      if (
        req.headers['x-forwarded-method'] === 'GET' &&
        (path === '/' || path === '/index.html') &&
        req.headers.accept?.includes('text/html')
      )
        return redirect('/login')
      return send(401)
    }
    if (url.pathname !== '/login' && url.pathname !== '/logout') return send(404)
    if (req.method === 'GET' && url.pathname === '/login') {
      if (active) return redirect('/')
      const failure = url.searchParams.get('error')
      if (failure === 'invalid') return page(200, '账号或密码有误，请重新输入。')
      if (failure === 'limit') return page(429, '尝试次数过多，请稍后再试。')
      if (failure === 'unavailable') return page(503, '登录服务暂不可用，请稍后重试。')
      return page(200, '')
    }
    if (req.method !== 'POST') return send(405)
    if (
      req.headers.origin !== origin ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
    )
      return send(403)
    if (url.pathname === '/logout') {
      const user = verifiedUser()
      if (user) store?.ops.audit('会话','主动退出',user)
      if (current) sessions.delete(current)
      res.setHeader('Set-Cookie', cookie + '=; Max-Age=0' + flags)
      res.setHeader('Clear-Site-Data', '"cache"')
      return redirect('/login')
    }
    const credentials = await formCredentials(req)
    if (typeof credentials === 'number') return send(credentials)
    if (credentials.user === binding?.previous) return redirect('/login?error=invalid')
    const status = await authenticate(credentials.authorization, credentials)
    if (status === 401 || status === 429) store?.ops.count('failures')
    if (status === 401) return redirect('/login?error=invalid')
    if (status !== 204) {
      if (req.headers['sec-fetch-mode'] !== 'navigate') return send(status)
      return redirect(status === 429 ? '/login?error=limit' : '/login?error=unavailable')
    }

    issue(member?.name ?? credentials.user, member?.principal)
    redirect('/')
  }

  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    handle(req, res).catch(() => {
      if (res.destroyed) return
      if (res.headersSent) return res.destroy()
      res.writeHead(500)
      res.end()
    })
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { siteOrigin } = await import('./hosting.ts')
  const origin = siteOrigin(process.env.KAZUMI_PUBLIC_ORIGIN)
  const dir = process.env.KAZUMI_RUN_DIR
  if (!dir || !isAbsolute(dir)) throw Error('KAZUMI_RUN_DIR 必须是私有目录的绝对路径')
  const { makeServer } = await import('./index.ts')
  process.umask(0o077)
  const profiles = process.env.KAZUMI_PROFILE_DIR
  if (!profiles || !isAbsolute(profiles)) throw Error('请配置独立的私有资料目录')
  const rename = process.env.KAZUMI_PROFILE_RENAME || ''
  const admin = process.env.KAZUMI_ADMIN_DIR
  let store: Members | undefined
  if (admin) {
    const gateway = process.env.KAZUMI_GATEWAY_USERS?.split(',').map(name => name.trim())
    if (!isAbsolute(admin) || !gateway?.every(Boolean)) throw Error('请配置独立后台目录和网关账号保留名单')
    store = members(join(profiles, 'accounts'), [...gateway, ...rename.split(':')])
    listenAdmin(admin, origin, store)
  }
  loginServer(origin, join(dir, 'verify.sock'), profiles, rename, store).listen(join(dir, 'login.sock'))
  makeServer({ origin, ops: store?.ops }).listen(join(dir, 'web.sock'))
}
