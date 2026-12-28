// Run from site/ with the directory printed by build-server.mjs. Only loopback and fixture data.
import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { request as httpRequest, createServer as createProxy } from 'node:http'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium, devices, webkit } from 'playwright'

const build = resolve(process.argv[2])
const caddy = process.env.CADDY_BIN || 'caddy'
const host = 'player.example.org'
const origin = 'https://' + host
const password = 'mock-only-for-browser-test'
const basic = 'Basic ' + Buffer.from('fixture:' + password).toString('base64')
const dir = mkdtempSync(join(tmpdir(), 'kz-gate-'))
const env = {
  PATH: process.env.PATH,
  HOME: dir,
  TMPDIR: dir,
  XDG_CONFIG_HOME: dir,
  XDG_DATA_HOME: dir,
  KAZUMI_PUBLIC_ORIGIN: origin,
  KAZUMI_RUN_DIR: dir,
  KAZUMI_ADMIN_DIR: dir,
  KAZUMI_GATEWAY_USERS: 'fixture,fixture-two',
  KAZUMI_AI: '1',
  KAZUMI_AI_SECRET: 'ac'.repeat(32),
  KAZUMI_AI_DIR: dir,
  KAZUMI_PROFILE_DIR: join(dir, 'profiles'),
  KAZUMI_GATE_DIR: dir,
  KAZUMI_ACCOUNTS: join(dir, 'fixture.caddy'),
}
const local = createServer().listen(0, '127.0.0.1')
await once(local, 'listening')
const port = local.address().port
local.close()
let browser,
  logs = ''
const children = []
function start(bin, args) {
  const child = spawn(bin, args, { env })
  children.push(child)
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      logs += data
    })
}
async function http(path, status, headers = {}, body) {
  const req = request({
    host: '127.0.0.1',
    port,
    path,
    method: body ? 'POST' : 'GET',
    servername: host,
    rejectUnauthorized: false,
    headers: { host, ...headers },
  })
  const response = once(req, 'response')
  req.end(body)
  const [res] = await response
  res.resume()
  assert.equal(res.statusCode, status, path + ' returned ' + res.statusCode)
  assert.equal(res.headers['www-authenticate'], undefined)
  return res.headers
}
// Hold replies already accepted by the gateway. A later sign-in changes the shared cookie
// without changing the document that started the requests.
async function checkDelayedIdentity() {
  for (const mode of ['resume', 'boot', 'background', 'logout', 'late-main']) {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(7000)
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      const main = Promise.withResolvers()
      if (mode === 'late-main') await page.route(/\/assets\/main-.*\.js$/, async route => {
        await main.promise
        await route.continue()
      })
      await page.addInitScript(mode => {
        if (location.pathname !== '/' || sessionStorage.race) return
        sessionStorage.race = 'started'
        let visible = mode !== 'background'
        Object.defineProperty(document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' })
        window.visibility = value => {
          visible = value
          document.dispatchEvent(new Event('visibilitychange'))
        }
        const send = window.fetch
        let checks = 0
        window.fetch = async (url, options) => {
          if (url !== '/api/profile') return send(url, options)
          const q = JSON.parse(options.body)
          // The regular poll must not resolve this race for the identity check.
          if (q.scope) {
            window.sentScoped = true
            return new Promise(() => {})
          }
          const response = await send(url, options)
          if (mode === 'boot' && q.op === 'read') await new Promise(resolve => { window.releaseBoot = resolve })
          if (mode !== 'boot' && q.op === 'identity') {
            if ((mode === 'resume' || mode === 'logout') && ++checks === 1) {
              const read = response.json.bind(response)
              response.json = async () => {
                const value = await read()
                await new Promise(resolve => { window.releaseOld = resolve })
                return value
              }
            } else await new Promise(resolve => { window.releaseNew = resolve })
          }
          return response
        }
      }, mode)
      await page.goto(origin + '/#/my')
      await page.getByLabel('账号', { exact: true }).fill('fixture')
      await page.getByLabel('密码', { exact: true }).fill(password)
      await page.getByRole('button', { name: '登录' }).click()
      if (mode === 'late-main') {
        await page.waitForFunction(() => document.documentElement.dataset.profile && document.querySelector('#server-account'))
        await page.evaluate(() => {
          const key = 'kazumi:library:' + document.documentElement.dataset.profile + ':0'
          localStorage.setItem(key, JSON.stringify({
            schema: 1, items: {}, history: {}, cleared: 0, shield: { at: 1, text: '尚未同步' },
          }))
        })
      } else if (mode === 'boot') await page.waitForFunction(() => window.releaseBoot && document.querySelector('#server-account'))
      else if (mode === 'background') await page.locator('.viewing-center').waitFor({ state: 'attached' })
      else {
        await page.locator('.viewing-center').waitFor()
        await page.evaluate(() => { window.visibility(false); window.visibility(true) })
        await page.waitForFunction(() => !!window.releaseOld)
      }
      if (mode === 'logout' || mode === 'late-main') {
        // Keep the old document alive when navigation to the sign-in page fails.
        await page.route(origin + '/login', route => route.fulfill({ status: 204 }))
        const left = page.waitForResponse(r => r.url() === origin + '/login' && r.status() === 204)
        await page.evaluate(() => {
          const channel = new BroadcastChannel('kazumi-session')
          channel.postMessage('logout')
          channel.close()
        })
        await left
        if (mode === 'late-main') {
          main.resolve()
          await page.locator('#root > p, .viewing-center').first().waitFor({ state: 'attached' })
          assert(!await page.evaluate(() => window.sentScoped))
          assert.equal(await page.locator('.viewing-center').count(), 0)
        } else await page.evaluate(() => window.releaseOld())
        assert(await page.evaluate(() => document.documentElement.hidden))
        assert(!await page.locator('.viewing-center').isVisible())
        assert.deepEqual(errors, [])
        continue
      }
      if (mode !== 'background') await page.evaluate(() => window.visibility(false))
      const switched = await page.evaluate(async password => {
        const reply = await fetch('/login', {
          method: 'POST', redirect: 'manual', referrerPolicy: 'same-origin',
          body: new URLSearchParams({ username: 'fixture-two', password }),
        })
        return reply.type
      }, password)
      assert.equal(switched, 'opaqueredirect')
      await page.evaluate(() => window.visibility(true))
      if (mode === 'boot') {
        await page.waitForFunction(() => !!document.documentElement.dataset.profile)
        await page.evaluate(() => window.releaseBoot())
      } else {
        await page.waitForFunction(() => !!window.releaseNew)
        if (mode === 'resume') await page.evaluate(() => window.releaseOld())
        assert(!await page.locator('.viewing-center').isVisible())
        await page.evaluate(() => window.releaseNew())
      }
      await page.getByRole('heading', { name: 'fixture-two', exact: true }).waitFor()
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
  console.log('Delayed profile, identity and main module responses remain isolated after account changes and logout')
}

// Simulate the SSH tunnel without binding the user's actual local admin port.
async function accountPanel() {
  const page = await browser.newPage({ viewport: { width: 1260, height: 840 } })
  page.setDefaultTimeout(8000)
  const url = 'http://127.0.0.1:25775'
  await page.route(url + '/**', async route => {
    const input = route.request()
    const req = httpRequest({
      method: input.method(), path: new URL(input.url()).pathname, socketPath: join(dir, 'accounts.sock'),
      headers: { ...await input.allHeaders(), host: '127.0.0.1:25775' },
    })
    const response = once(req, 'response')
    req.end(input.postDataBuffer())
    const [res] = await response
    const chunks = []
    for await (const chunk of res) chunks.push(chunk)
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
  })
  await page.goto(url + '/#' + readFileSync(join(dir, 'ticket'), 'utf8'))
  await page.getByText('SSH 已连接').waitFor()
  assert.equal(page.url(), url + '/')
  const nav = key => page.locator('nav [data-value="' + key + '"]').click()
  const shot = async key => {
    if (process.env.ADMIN_SHOTS) await page.screenshot({ path: join(process.env.ADMIN_SHOTS, key + '.png'), fullPage: true })
  }
  await shot('overview')
  await page.locator('#actions [data-op=create]').click()
  await page.locator('#name').fill('fixture3')
  await page.locator('#password').fill(password)
  await page.locator('#save').click()
  await page.locator('#members').getByText('fixture3').waitFor()
  await page.locator('[data-op=edit]').click()
  await page.locator('dialog [name=note]').fill('测试成员')
  await page.locator('#save').click()
  await page.getByText('测试成员',{exact:true}).waitFor()
  await page.locator('[data-op=disable]').click()
  await page.locator('#save').click()
  await page.getByText('已停用',{exact:true}).waitFor()
  await page.locator('[data-op=enable]').click()
  await page.locator('#save').click()
  await page.locator('[data-op=disable]').waitFor()
  await shot('members')
  await nav('settings')
  await page.locator('[name=announcement]').fill('测试公告 <hello>')
  await page.getByText('保存设置').click()
  await page.getByText('站点设置已保存').waitFor()
  await shot('settings')
  await page.locator('[name=relay]').uncheck()
  await page.locator('[name=ai]').uncheck()
  await page.getByText('保存设置').click()
  await page.getByText('站点设置已保存').waitFor()
  await http('/api/stream',403,{origin,authorization:basic,'content-type':'application/json','x-kazumi':'web'},'{}')
  await page.locator('[name=relay]').check()
  await page.locator('[name=ai]').check()
  await page.getByText('保存设置').click()
  await page.getByText('站点设置已保存').waitFor()
  await nav('invites')
  await page.locator('#invite').click()
  await page.locator('#link').waitFor()
  const revoked = await page.locator('#link').inputValue()
  await page.getByText('撤销', { exact: true }).click()
  await page.locator('#save').click()
  await page.locator('#link').waitFor({ state: 'hidden' })
  const guest = await browser.newPage()
  guest.setDefaultTimeout(8000)
  await guest.goto(revoked)
  await guest.getByText(/邀请已使用/).waitFor()
  await page.locator('#invite').click()
  await page.locator('#link').waitFor()
  const link = await page.locator('#link').inputValue()
  assert.ok(link.startsWith(origin + '/login?join#') && link !== revoked)
  await guest.goto(link)
  await guest.getByRole('button', { name: '注册并登录' }).waitFor()
  await guest.goto(origin + '/login')
  await guest.getByText('测试公告 <hello>',{exact:true}).waitFor()
  await guest.locator('#username').fill('fixture3')
  await guest.locator('#password').fill(password)
  await guest.locator('button[type=submit]').click()
  // Exercise the built player listener with and without the server's opt-in flag.
  async function playerEvents() {
    await guest.waitForFunction(() => document.documentElement.dataset.profile && document.querySelector('#server-account'))
    return guest.evaluate(() => {
      const events = []
      const original = window.fetch
      window.fetch = (url, init) => {
        if (url !== '/login?activity') return original(url, init)
        events.push(JSON.parse(init.body))
        return Promise.resolve(new Response())
      }
      const stage = document.createElement('div')
      stage.className = 'stage'
      const video = stage.appendChild(document.createElement('video'))
      document.body.append(stage)
      const play = () => video.dispatchEvent(new Event('playing'))
      play()
      Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true })
      play()
      delete navigator.doNotTrack
      Object.defineProperty(navigator, 'globalPrivacyControl', { value: true, configurable: true })
      play()
      delete navigator.globalPrivacyControl
      const key = 'kazumi:prefs:' + document.documentElement.dataset.profile
      const saved = localStorage.getItem(key)
      localStorage.setItem(key, JSON.stringify({ privateMode: true }))
      play()
      if (saved === null) localStorage.removeItem(key)
      else localStorage.setItem(key, saved)
      stage.remove()
      window.fetch = original
      return events
    })
  }
  assert.deepEqual(await playerEvents(), [{ event: 'play' }])
  await guest.addInitScript(() => {
    const original = window.fetch
    window.fetch = async (url, init) => {
      const response = await original(url, init)
      if (url !== '/api/profile' || !response.ok) return response
      const body = await response.json()
      delete body.activity
      return Response.json(body)
    }
  })
  await guest.reload()
  assert.deepEqual(await playerEvents(), [])
  await nav('sessions')
  await page.locator('#refresh').click()
  await page.locator('[data-op=disconnect]').waitFor()
  await shot('sessions')
  await page.locator('[data-op=disconnect]').click()
  await page.locator('#save').click()
  await page.getByText('没有有效的网站登录会话。').waitFor()
  await guest.reload()
  await guest.waitForURL(u => u.pathname === '/login')
  await guest.close()
  await nav('stats')
  await page.getByText('30 天',{exact:true}).click()
  await page.locator('#metric').selectOption('logins')
  const download = page.waitForEvent('download')
  await page.getByText('导出 CSV').click()
  assert.match((await download).suggestedFilename(),/使用统计.*csv/)
  await shot('stats')
  await nav('monitor')
  await shot('monitor')
  await nav('audit')
  await page.locator('#query').fill('结束单个')
  await page.getByText('结束单个会话').waitFor()
  await nav('invites')
  if (process.env.ADMIN_SHOTS) await page.screenshot({ path: join(process.env.ADMIN_SHOTS, 'panel.png') })
  await page.setViewportSize({ width: 320, height: 640 })
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
  await shot('narrow')
  for (const key of ['home','members','stats','monitor','settings','audit','sessions']) {
    await nav(key)
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), key + ' overflows')
    if (key === 'home') await shot('mobile-home')
  }
  await page.locator('#exit').click()
  await page.getByText(/已退出。请通过 SSH/).waitFor()
  await page.close()
  console.log('Private SSH panel, manual account login, invitation creation and revocation passed')
  return link
}

// WebKit has no Chromium host resolver rules. Tunnel only the fixture origin to local Caddy.
async function mobileLogin(invite) {
  const proxy = createProxy((_, res) => res.writeHead(403).end())
  proxy.on('connect', (req, client, head) => {
    if (req.url !== host + ':443') return client.destroy()
    const target = connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      client.pipe(target).pipe(client)
    })
    client.on('error', () => target.destroy())
    target.on('error', () => client.destroy())
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  let mobile
  try {
    mobile = await webkit.launch({ proxy: { server: 'http://127.0.0.1:' + proxy.address().port } })
    const guest = await mobile.newPage({ ...devices['iPhone 15'], ignoreHTTPSErrors: true })
    guest.setDefaultTimeout(9000)
    await guest.goto(invite)
    await guest.getByRole('button', { name: '注册并登录' }).waitFor()
    assert.equal(guest.url(), origin + '/login?join')
    await guest.locator('.art img').evaluate(image => image.decode())
    if (process.env.ADMIN_SHOTS) await guest.screenshot({ path: join(process.env.ADMIN_SHOTS, 'join.png') })
    await guest.locator('#username').fill('fixture4')
    await guest.locator('#password').fill(password)
    await guest.locator('button[type=submit]').click()
    await guest.locator('#server-account').waitFor({ state: 'attached' })
    await guest.locator('.bottom-nav [href="#/my"]').click()
    await guest.getByRole('heading', { name: 'fixture4' }).waitFor()
    assert.equal(await guest.getByText('管理后台').count(), 0)
    await guest.close()
    const page = await mobile.newPage({ ...devices['iPhone 15'], ignoreHTTPSErrors: true })
    page.setDefaultTimeout(10000)
    await page.goto(invite)
    await page.getByText(/邀请已使用/).waitFor()
    await page.goto(origin + '/')
    await page.getByLabel('账号', { exact: true }).fill('fixture')
    await page.getByLabel('密码', { exact: true }).fill(password)
    const readProfile = () => page.waitForResponse(r => r.url() === origin + '/api/profile' &&
      r.request().postDataJSON().op === 'read' && !('revision' in r.request().postDataJSON()))
    const initial = readProfile()
    await page.getByRole('button', { name: '登录', exact: true }).click()
    assert.equal((await initial).status(), 200)
    await page.locator('.bottom-nav [href="#/my"]').click()
    await page.locator('.viewing-center[data-layout=journal]').waitFor()
    await page.getByRole('button', { name: '主页样式' }).click()
    await page.getByRole('dialog').getByRole('button', { name: /屋顶放映室/ }).click()
    await page.locator('.viewing-center[data-layout=night]').waitFor()
    const refreshed = readProfile()
    await page.reload()
    assert.equal((await refreshed).status(), 200)
    await page.locator('.viewing-center[data-layout=night]').waitFor()
    await page.goto(origin + '/#/ask')
    await page.locator('.ask-setup a').click()
    await page.getByText('未配置', { exact: true }).waitFor()
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
    await page.locator('#ai-address').fill('https://models.example.org/v1/chat/completions')
    await page.locator('#ai-model').fill('demo/mini')
    await page.locator('#ai-key').fill('mobile-key')
    await page.getByRole('button', { name: '测试连接' }).click()
    await page.locator('.ai-settings [role=alert]').filter({ hasText: '暂时不可用' }).waitFor()
    await page.getByText('未配置', { exact: true }).waitFor()
    await page.getByRole('button', { name: '保存设置' }).click()
    await page.getByRole('button', { name: '移除配置' }).waitFor()
    await page.locator('.ai-controls a').click()
    await page.locator('.ask-intro').waitFor()
    await page.goto(origin + '/#/settings?tab=ai')
    await page.getByText('已配置', { exact: true }).waitFor()
    assert.equal(await page.locator('#ai-address').inputValue(), 'https://models.example.org/v1')
    assert.equal(await page.locator('#ai-model').inputValue(), 'demo/mini')
    assert.equal(await page.locator('#ai-key').inputValue(), '')
    await page.locator('#ai-address').fill('https://other.example.org/v1')
    assert.ok(await page.getByRole('button', { name: '测试连接' }).isDisabled())
    await page.getByRole('button', { name: '移除配置' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '移除配置' }).click()
    await page.getByText('未配置', { exact: true }).waitFor()
    console.log('Mobile WebKit login, profile, reload and AI credential setup/removal passed')
  } finally {
    await mobile?.close()
    proxy.close()
  }
}
try {
  const hash = execFileSync(caddy, ['hash-password', '--plaintext', password], { env, encoding: 'utf8' })
  writeFileSync(env.KAZUMI_ACCOUNTS, ['fixture', 'fixture-two'].map((u) => u + ' ' + hash.trim() + '\n').join(''), { mode: 0o600 })
  const config = join(dir, 'Caddyfile')
  writeFileSync(
    config,
    [
      '{',
      ' admin off',
      ' auto_https disable_redirects',
      ' skip_install_trust',
      '}',
      'import "' + resolve('login.caddy') + '"',
      origin + ':' + port + ' {',
      ' bind 127.0.0.1',
      ' tls internal',
      ' log',
      ' import kazumi_login',
      '}',
    ].join('\n'),
  )
  start(caddy, ['run', '--config', config])
  const mock = join(dir, 'offline.mjs')
  writeFileSync(mock, 'globalThis.fetch = async () => Response.json({})')
  if (existsSync(join(build, 'kazumi'))) {
    start(join(build, 'kazumi'), ['--login', '--prewarm=false', '--dist', join(build, 'dist')])
  } else {
    start(process.execPath, ['--import', mock, join(build, 'server/login.ts')])
  }
  for (let n = 0; n < 100; n++) {
    if (existsSync(join(dir, 'web.sock')) && existsSync(join(dir, 'verify.sock'))) break
    await sleep(50)
  }
  await sleep(400)
  const api = { origin, 'content-type': 'application/json', 'x-kazumi': 'web' }
  for (const path of [
    '/',
    '/index.html',
    '/version.json',
    '/sw.js',
    '/symbol.svg',
    '/assets/private.js',
    '/media/demo/0.ts',
    '/offline/abc/0.mp4',
    '/check',
    '/verify',
    '/register',
    '/login/../version.json',
  ])
    await http(path, 401)
  await http(
    '/api/capabilities',
    401,
    { ...api, 'x-kazumi-verified': '1', cookie: '__Host-kazumi=invalid' },
    '{}',
  )
  await http('/version.json', 401, { authorization: 'Basic ZmFrZTpmYWtl' })
  await http('/version.json', 200, { authorization: basic })
  await http(
    '/login',
    403,
    { origin: 'https://other.example.org', 'content-type': 'application/x-www-form-urlencoded' },
    'username=fixture&password=invalid',
  )
  console.log(
    'Anonymous pages, data, media, private endpoints, legacy Basic and cross-origin rejection passed',
  )

  // Route the reserved example name to our test listener. Do not install the test CA.
  browser = await chromium.launch({
    headless: true,
    channel: process.env.CHROME_CHANNEL || undefined,
    args: [
      '--host-resolver-rules=MAP ' + host + ' 127.0.0.1:' + port + ',MAP * ~NOTFOUND',
      '--no-proxy-server',
      '--disable-background-networking',
      '--disable-quic',
      '--ignore-certificate-errors',
    ],
  })
  const invite = await accountPanel()
  await mobileLogin(invite)
  assert.ok(!logs.includes(new URL(invite).hash.slice(1)))
  await checkDelayedIdentity()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  context.setDefaultTimeout(7500)
  const page = await context.newPage()
  const problems = []
  page.on('pageerror', (e) => problems.push(e.name))
  page.on('dialog', (d) => {
    problems.push('dialog')
    void d.dismiss()
  })
  page.on('popup', () => problems.push('popup'))
  page.on('response', (r) => {
    if (r.headers()['www-authenticate'] || r.url().includes(password)) problems.push('sensitive response')
  })
  await page.goto(origin + '/#/settings')
  assert.equal(page.url(), origin + '/login#/settings')
  assert.equal(await page.locator('dialog, [role=dialog], a').count(), 0)
  assert.equal(await page.locator('form[method=post] input').count(), 2)
  const user = page.getByLabel('账号', { exact: true })
  const secret = page.getByLabel('密码', { exact: true })
  assert.equal(await user.getAttribute('autocomplete'), 'username')
  assert.equal(await secret.getAttribute('autocomplete'), 'current-password')
  for (const [width, height] of [
    [1440, 900],
    [768, 1024],
    [390, 844],
    [320, 568],
    [844, 390],
  ]) {
    await page.setViewportSize({ width, height })
    assert.ok(
      await page.evaluate(
        () =>
          document.body.scrollWidth <= innerWidth &&
          document.querySelector('[type=submit]').getBoundingClientRect().bottom <= innerHeight,
      ),
    )
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await user.fill('fixture')
  await secret.fill('bad-password')
  await page.getByRole('button', { name: '显示密码' }).click()
  assert.equal(await secret.getAttribute('type'), 'text')
  await secret.press('Enter')
  await page.getByRole('alert').waitFor()
  assert.equal(await secret.inputValue(), '')
  assert.equal((await context.cookies()).length, 0)
  await user.fill('fixture')
  await secret.fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL(origin + '/#/settings')
  const logout = page.getByRole('button', { name: '退出登录' })
  await logout.waitFor()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  const [session] = await context.cookies()
  assert.ok(session.httpOnly && session.secure && session.sameSite === 'Lax' && session.expires === -1)
  const cookie = session.name + '=' + session.value
  const state = await page.evaluate(() =>
    JSON.stringify([localStorage, sessionStorage, document.cookie, history.state]),
  )
  for (const value of [password, basic, session.value]) assert.ok(!state.includes(value))
  await http('/version.json', 200, { cookie })
  await http('/api/capabilities', 200, { ...api, cookie }, '{}')
  const fixtureKey = 'sk-' + 'fixture'.repeat(4)
  const saveKey = JSON.stringify({ op: "save", key: fixtureKey })
  const question = JSON.stringify({ question: '冰菓' })
  await http('/api/ask', 401, api, saveKey)
  await http('/api/ask', 403, { ...api, cookie, origin: 'https://other.example.org' }, saveKey)
  await http('/api/ask', 409, { ...api, cookie }, question)
  await http('/api/ask', 200, { ...api, cookie }, saveKey)
  await http('/api/ask', 503, { ...api, cookie }, question)
  await http('/api/ask', 200, { ...api, cookie }, '{"op":"delete"}')
  await http('/api/ask', 409, { ...api, cookie }, question)
  await http('/api/capabilities', 403, { ...api, cookie, origin: 'https://other.example.org' }, '{}')
  for (const action of ['cast', 'resolve', 'proxy-test'])
    await http('/api/' + action, 404, { ...api, cookie }, '{}')
  await http('/register', 404, { cookie })
  await http('/media/demo/0.ts', 410, { cookie })
  await http('/logout', 403, { cookie, origin: 'https://other.example.org' }, 'x')
  await page.locator('.settings').waitFor()
  const owner = await page.evaluate(() => document.documentElement.dataset.profile)
  assert.match(owner, /^[a-f0-9]{64}$/)
  const media = '/offline/' + owner + '-abc/0.mp4'
  await page.evaluate(async (path) => {
    const cache = await caches.open('kazumi-media-' + path.split('/')[2])
    await cache.put(path, new Response('mock', { headers: { 'x-bytes': '4', 'content-type': 'video/mp4' } }))
  }, media)
  // The login document forbids fetch via CSP. Test the worker from the public illustration instead.
  const probe = await context.newPage()
  await probe.goto(origin + '/login/coast.webp')
  assert.ok(await probe.evaluate(() => !!navigator.serviceWorker.controller))
  const read = (path) => probe.evaluate(async (url) => (await fetch(url)).status, path)
  assert.equal(await read(media), 200)
  assert.equal(await read('/offline/abc/0.mp4'), 403)
  console.log(
    'Responsive forms, failure, keyboard submission, return route, private API scope and local media passed',
  )

  // Separate browser storage, same verified login. Import a synthetic library offline.
  const second = await browser.newContext({ viewport: { width: 1360, height: 820 } })
  second.setDefaultTimeout(8500)
  const desktop = await second.newPage()
  desktop.on('pageerror', (e) => problems.push(e.name))
  const action = (p, name) => p.getByRole('button', { name, exact: true })
  async function signIn(name) {
    await desktop.goto(origin + '/#/my')
    await desktop.getByLabel('账号', { exact: true }).fill(name)
    await desktop.getByLabel('密码', { exact: true }).fill(password)
    await action(desktop, '登录').click()
    await desktop.locator('.viewing-center').waitFor()
  }
  async function stats(p, value) {
    await p.waitForFunction((v) => document.querySelectorAll('.center-stats dd')[3]?.textContent === v, value)
  }
  await signIn('fixture')
  await stats(desktop, '0')
  assert.equal(await desktop.locator('.viewing-center').getAttribute('data-layout'), 'journal')
  assert.equal(await desktop.evaluate(() => document.documentElement.dataset.profile), owner)
  const homeProfile = p => p.getByRole('link', { name: '个人主页', exact: true })
  await desktop.goto(origin + '/#/home')
  await homeProfile(desktop).click()
  await action(desktop, '编辑资料').click()
  const editor = desktop.getByRole('dialog', { name: '编辑个人资料' })
  await editor.getByLabel('昵称').fill('跨设备头像测试')
  await editor.getByLabel('个性签名').fill('周末看番')
  await action(editor, '小鸟').click()
  await editor.locator('input[type=file]').setInputFiles('public/icon-192.png')
  await editor.locator('img.profile-avatar').waitFor()
  await action(editor, '保存资料').click()
  await editor.waitFor({ state: 'hidden' })
  await homeProfile(page).locator('img').waitFor()
  await desktop.reload()
  await desktop.getByText('跨设备头像测试', { exact: true }).waitFor()
  await desktop.getByText('周末看番', { exact: true }).waitFor()
  assert.equal(await homeProfile(desktop).locator('img').evaluate(img => img.naturalWidth), 192)
  console.log('Homepage avatar, nickname, signature, upload, cross-device sync and reload passed')
  await action(desktop, '服务器备份').click()
  await action(desktop, '创建服务器备份').click()
  await action(desktop, '预览恢复').waitFor()
  await page.goto(origin + '/#/settings?tab=sync')
  const input = page.locator('input[aria-label="导入备份"]')
  await input.waitFor({ state: 'attached' })
  await context.setOffline(true)
  const show = { id: 875, title: '模拟作品', original: '', tags: [], kind: '', eps: 1, date: '', cover: '' }
  const item = { show, status: '在看', watched: false, favorite: true, at: 500 }
  const library = { schema: 1, cleared: 0, history: {}, items: { 875: item } }
  await input.setInputFiles({ name: 'mock.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(library)) })
  await action(page, '合并到本地').click()
  await page.locator('.bottom-nav [href="#/my"]').click()
  await stats(page, '1')
  await page.getByText(/连接中断/).waitFor()
  await stats(desktop, '0')
  const online = Date.now()
  await context.setOffline(false)
  await stats(desktop, '1')
  console.log('Automatic cross-device recovery after reconnect passed in ' + (Date.now() - online) + ' ms')
  await action(desktop, '预览恢复').click()
  await action(desktop, '确认恢复').click()
  await Promise.all([stats(page, '0'), stats(desktop, '0')])
  await action(desktop, '服务器备份').click()
  await desktop.locator('.center-points time').nth(1).waitFor()
  // Undo using the automatically created safety copy. Leave A nonempty before switching to B.
  await action(desktop, '预览恢复').first().click()
  await action(desktop, '确认恢复').click()
  await Promise.all([stats(page, '1'), stats(desktop, '1')])
  await desktop.goto(origin + '/#/settings')
  // The gateway has cleared the cookie, but the logout handler has not received its response.
  // Let profile sync observe the expired session first, while the old tab still has a route.
  await desktop.evaluate(() => {
    const send = window.fetch
    window.fetch = async (url, init) => {
      const response = await send(url, init)
      if (url !== '/logout') return response
      window.dispatchEvent(new Event('online'))
      return new Promise(() => {})
    }
  })
  const expired = desktop.waitForResponse(r => r.url() === origin + '/api/profile' && r.status() === 401)
  await action(desktop, '退出登录').click()
  await expired
  await desktop.waitForURL(origin + '/login')
  await signIn('fixture-two')
  await stats(desktop, '0')
  assert.equal(await homeProfile(desktop).locator('img').count(), 0)
  assert.equal(await desktop.getByText('跨设备头像测试').count(), 0)
  const scopeB = await desktop.evaluate(() => document.documentElement.dataset.profile)
  assert.notEqual(scopeB, owner)
  await action(desktop, '服务器备份').click()
  await desktop.getByText('还没有服务器备份').waitFor()
  assert.equal(await desktop.evaluate(async (url) => (await fetch(url)).status, media), 403)
  const foreign = await desktop.evaluate(async ({ scope, data }) => {
    const statuses = []
    for (const body of [{ op: 'read', scope }, { op: 'write', scope, data, revision: 0 }]) {
      const response = await fetch('/api/profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kazumi': 'web',
          'X-Forwarded-User': 'fixture', 'X-Kazumi-Principal': 'fixture' },
        body: JSON.stringify(body),
      })
      statuses.push(response.status)
    }
    return statuses
  }, { scope: owner, data: library })
  assert.deepEqual(foreign, [403, 403])
  await stats(page, '1')
  await stats(desktop, '0')
  await second.close()
  console.log('Server backup, preview, restore, account switch and foreign media/read/write denial passed')
  await page.goto(origin + '/#/settings')
  await page.locator('.settings').waitFor()
  const other = await context.newPage()
  await other.goto(origin + '/#/settings')
  await other.locator('#server-account button').waitFor()
  await logout.click()
  await Promise.all([page, other].map((p) => p.waitForURL(origin + '/login')))
  assert.equal((await context.cookies()).length, 0)
  await http('/api/capabilities', 401, { ...api, cookie }, '{}')
  await http('/version.json', 401, { cookie, authorization: basic, 'sec-fetch-site': 'same-origin' })
  assert.equal(await read(media), 401)
  assert.equal(await read('/version.json'), 401)
  await page.goBack()
  assert.equal(await page.locator('.settings').count(), 0)
  await context.setOffline(true)
  const allowed = await probe.evaluate(async () =>
    fetch('/').then(
      (r) => r.ok,
      () => false,
    ),
  )
  assert.equal(allowed, false)
  assert.deepEqual(problems, [])
  await http('/api/ask', 401, { ...api, cookie }, saveKey)
  for (const value of [fixtureKey, password, 'bad-password', basic, session.value]) assert.ok(!logs.includes(value))
  console.log(
    'Multi-tab logout, replay, revoked media, back navigation, offline denial and log checks passed',
  )
} finally {
  await browser?.close()
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode) return
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }),
  )
  rmSync(dir, { recursive: true, force: true })
}
