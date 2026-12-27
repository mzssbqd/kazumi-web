// Run from site/ with node test/center.browser.mjs <cloud dist> [sites dist] [local dist].
// Every URL is fulfilled locally. Never attach to the user's browser or use a real account.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { checkDav } from './center-dav.mjs'
import { index, watchKey } from '../src/data/model.ts'

const origin = 'https://preview.invalid'
const [cloud, ...other] = process.argv.slice(2)
assert(cloud, 'Supply a server frontend build directory')
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({
  ...(existsSync(chrome) && { executablePath: chrome }),
  args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
})
const show = (id, title) => ({
  id, title, original: '', tags: [], kind: '', eps: 3, date: '', cover: 'https://lain.bgm.tv/ignored.jpg',
})
const history = {}
function record(id, title, episode, at, deleted = false, overrides = {}) {
  const entry = { rule: 'mock', title, road: 0, episode, source: 'local-only', label: '第 ' + (episode + 1) + ' 集', ...overrides }
  history[watchKey(id, entry)] = {
    show: show(id, title), entry, at, deleted, duration: 1500, seconds: 720, complete: false,
  }
}
const unsafe = '<img src=x onerror="window.injected=true">'
record(311, '模拟影片甲', 0, 100)
record(311, '模拟影片甲', 1, 130)
record(311, '模拟影片甲', 2, 105, false, { road: 1, label: 'EP01' })
record(312, '模拟影片乙', 0, 120)
record(9900001, unsafe, 0, 110)
record(9900002, '已删除的记录', 0, 150, true)
const mock = {
  schema: 1, history, cleared: 0,
  items: { 311: { show: show(311, '模拟影片甲'), status: '在看', favorite: true, watched: false, at: 120 } },
}
const raw = JSON.stringify(mock)
const scope = 'a'.repeat(64)
const libraryKey = 'kazumi:library:' + scope + ':0'
const errors = []
const unexpected = []

async function visit(dir, {
  access = 'allow', library = raw, privateMode = false, dav, start = 'my', blocked, profileLayout, server,
} = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1360, height: 920 } })
  const state = {
    access, blocked, checks: 0, revision: 0, scenes: [], data: {schema: 1, history: {}, items: {}, cleared: 0},
    ...server,
  }
  await context.route('**/*', async (route) => {
    const request = route.request()
    const { origin: host, pathname: path } = new URL(request.url())
    if (state.blocked?.test(path)) return route.abort()
    if (path === '/login' && host === origin) return route.fulfill({ contentType: 'text/html', body: '<p>Mock login</p>' })
    if (host === origin && path === '/api/capabilities' && request.method() === 'POST') {
      assert.deepEqual(request.postDataJSON(), {})
      return route.fulfill({ json: { ai: false } })
    }
    if (path === '/api/search' && host === origin && request.method() === 'POST') {
      state.query = request.postDataJSON().q
      return route.fulfill({ json: { total: 0, items: [] } })
    }
    if (host === origin && path === '/api/profile' && request.method() === 'POST') {
      const task = request.postDataJSON()
      state.checks++
      if (state.access === 'offline') return route.abort()
      if (state.access === 'redirect') return route.fulfill({ status: 302, headers: { location: '/login' } })
      if (state.access === 'html') return route.fulfill({ contentType: 'text/html', body: '<p>Mock login</p>' })
      if (state.access !== 'allow') return route.fulfill({ status: Number(state.access), body: '' })
      assert(!request.postData().includes('dav-fixture-'))
      if (task.op === 'identity') return route.fulfill({ json: {scope} })
      if (server) assert(['read', 'write'].includes(task.op), 'Unexpected profile operation ' + task.op)
      if (task.op === 'write') {
        assert.equal(task.scope, scope)
        assert.equal(task.revision, state.revision)
        if (state.rejectWrite) {
          state.rejectWrite.resolve()
          return route.fulfill({ status: 503, body: 'offline' })
        }
        state.revision++
        state.data = task.data
      }
      const current = { scope, revision: state.revision, generation: 0 }
      return route.fulfill({json: task.op === 'read' && task.revision === state.revision
        ? {...current,unchanged:true} : {...current, data: state.data, personal: state.personal, backups: []}})
    }
    if (dav && host === origin && path === '/api/webdav' && request.method() === 'POST') {
      assert.equal(request.headers()['x-kazumi'], 'web')
      try {
        return route.fulfill({ json: await dav(request.postDataJSON()) })
      } catch (error) {
        if (error instanceof assert.AssertionError) errors.push(error.message)
        return route.fulfill({ status: 502, json: { error: error.message } })
      }
    }
    // Only the about page uses the TMDB attribution logo.
    if (host === 'https://www.themoviedb.org' && path.startsWith('/assets/2/v4/logos/') &&
      request.resourceType() === 'image' && request.frame().url().endsWith('#/settings?tab=about'))
      return route.fulfill({ path: join(dir, 'symbol.svg') })
    if (request.url().startsWith('https://lain.bgm.tv/r/') && !request.frame().url().endsWith('#/my'))
      return route.abort()
    if (request.url() === 'https://lain.bgm.tv/ignored.jpg' && request.frame().url().endsWith('#/history'))
      return route.fulfill({ path: join(dir, 'symbol.svg') })
    if (host !== origin || request.method() !== 'GET') {
      unexpected.push(request.method() + ' ' + host)
      return route.abort()
    }
    if (path === '/version.json') {
      state.checks++
      if (state.access === 'offline') return route.abort()
      if (state.access === 'redirect') return route.fulfill({ status: 302, headers: { location: '/login' } })
      if (state.access === 'html') return route.fulfill({ contentType: 'text/html', body: '<p>Mock login</p>' })
      if (state.access !== 'allow') return route.fulfill({ status: Number(state.access), body: '' })
      return route.fulfill({ json: { version: '1.0', hash: '123456789abcdef0' } })
    }
    if (path.startsWith('/assets/profile-')) state.scenes.push(path)
    if (path === '/' || /^\/(assets|covers|film|fonts)\//.test(path) || path === '/symbol.svg' || path === '/manifest.webmanifest')
      return route.fulfill({ path: join(dir, path === '/' ? 'index.html' : path) })
    unexpected.push(path)
    return route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(4500)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(({ library, privateMode, scope, libraryKey, profileLayout }) => {
    // Playwright blocks real workers in this route-only fixture. The gateway test runs the worker.
    Object.defineProperty(navigator.serviceWorker, 'register', {
      value: async () => ({ active: null, waiting: null, addEventListener() {} }),
    })
    // A recovery reload must not recreate records that the app may have lost.
    if (sessionStorage.getItem('fixture-seeded')) return
    sessionStorage.setItem('fixture-seeded', '1')
    localStorage.setItem('kazumi:library', 'unclaimed-device-data')
    if (!localStorage.getItem(libraryKey)) localStorage.setItem(libraryKey, library)
    if (!localStorage.getItem('kazumi:prefs:' + scope))
      localStorage.setItem('kazumi:prefs:' + scope, JSON.stringify({ privateMode, profileLayout }))
    if (!localStorage.getItem('kazumi:rules-seeded:' + scope))
      localStorage.setItem('kazumi:rules-seeded:' + scope, 'true')
  }, { library, privateMode, scope, libraryKey, profileLayout })
  await page.goto(origin + '/#/' + start)
  return { page, state, context }
}
const text = (page, selector) => page.locator(selector).allTextContents()
async function checkRuleUpgrade() {
  const { page, context } = await visit(cloud)
  await page.waitForSelector('.viewing-center')
  const key = 'kazumi:rules:' + scope
  const previous = [{ name: 'Example', baseURL: 'https://v.example.org', searchURL: '/?s=@keyword',
    searchList: '//li', searchName: '//a/text()', searchResult: '//a', chapterRoads: '//ul', chapterResult: '//a' }]
  await page.evaluate(({ key, previous, scope }) => {
    localStorage.setItem(key, JSON.stringify(previous))
    localStorage.setItem('kazumi:rules-seeded:' + scope, 'true')
  }, { key, previous, scope })
  const readRules = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key)
  await page.reload()
  await page.waitForSelector('.viewing-center')
  const upgraded = await readRules()
  assert.deepEqual(upgraded, previous)
  await page.evaluate(({ key, rules }) => localStorage.setItem(key, JSON.stringify(rules)), {
    key, rules: upgraded.slice(0, -1),
  })
  await page.reload()
  await page.waitForSelector('.viewing-center')
  assert.deepEqual(await readRules(), upgraded.slice(0, -1))
  await context.close()
}
async function checkProfileLayouts() {
  const items = { ...mock.items }
  for (let i = 0; i < 7; i++) {
    const id = 9901000 + i
    items[id] = { show: show(id, '收藏作品 ' + i), status: '想看', favorite: true, watched: false, at: 200 + i }
  }
  const { page, context, state } = await visit(cloud, { library: JSON.stringify({ ...mock, items }) })
  const current = (id) => page.locator('.viewing-center[data-layout=' + id + ']').waitFor()
  await current('journal')
  await page.locator('.profile-scene > img').evaluate(img => img.decode())
  assert.equal(state.scenes.length, 1)
  assert.match(state.scenes[0], /^\/assets\/profile-journal-/)
  assert.doesNotMatch(readFileSync(join(cloud, 'sw.js'), 'utf8'), /assets\/profile-.*?\.webp/)
  assert.equal(await page.locator('.profile-posters .cover-type').count(), 6)
  // Populate local cache without requesting any image from the mock remote host.
  await page.evaluate(async () => {
    const cache = await caches.open('kazumi-posters-v1')
    const canvas = document.createElement('canvas')
    const png = await new Promise(resolve => canvas.toBlob(resolve))
    await cache.put('https://lain.bgm.tv/ignored.jpg', new Response(png))
  })
  await page.reload()
  await page.locator('.profile-posters img[src^="blob:"]').first().waitFor()
  await page.getByRole('button', { name: /再看/ }).click()
  assert.equal(await page.locator('.profile-posters a').count(), 8)
  await page.getByRole('button', { name: '收起', exact: true }).click()
  assert.equal(await page.locator('.profile-posters a').count(), 6)
  await page.locator('.shelf-choices button').filter({ hasText: '在看' }).click()
  assert.deepEqual(await text(page, '.profile-posters .poster-caption b'), ['模拟影片甲'])
  await page.locator('.shelf-choices button').filter({ hasText: '喜欢' }).click()
  for (const [id, label] of [['coast', '海风展柜'], ['night', '屋顶放映室'], ['journal', '追番手帐']]) {
    await page.getByRole('button', { name: '主页样式' }).click()
    const picker = page.getByRole('dialog', { name: '主页样式' })
    assert.equal(await picker.locator('button[aria-pressed=true]').count(), 1)
    await picker.getByRole('button', { name: new RegExp(label) }).click()
    await current(id)
    await page.reload()
    await current(id)
    if (id === 'journal') {
      assert.equal(await page.locator('.profile-posters a').count(), 6)
      await page.locator('.shelf-choices button').filter({ hasText: '在看' }).click()
      assert.equal(await page.locator('.profile-posters a').count(), 1)
      const summary = index.get(311)?.summary
      assert.deepEqual(await text(page, '.poster-blurb'), summary ? [summary] : [])
      await page.locator('.shelf-choices button').filter({ hasText: '喜欢' }).click()
      assert.equal(await page.locator('.poster-blurb').count(), 0)
    }
    for (const width of [1440, 1024, 881, 768, 760, 390, 320]) {
      await page.setViewportSize({ width, height: 860 })
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), id + ' overflow at ' + width)
      assert(await page.locator('.profile-scene img').first().evaluate(img => img.complete && img.naturalWidth > 0))
    }
    await page.locator('.profile-days button').first().click()
    const dialog = page.getByRole('dialog')
    assert.equal(await dialog.locator('.center-record').count(), 4)
    assert.equal(await dialog.locator('.center-record').first().getAttribute('href'), '#/play/311?resume=130')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '编辑资料' }).click()
    await page.getByRole('dialog', { name: '编辑个人资料' }).waitFor()
    await page.keyboard.press('Escape')
  }
  await page.getByRole('button', { name: '写短评', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '模拟影片乙' }).click()
  const review = page.getByRole('dialog', { name: '模拟影片乙' })
  await review.getByRole('button', { name: '9 分', exact: true }).click()
  await review.locator('textarea').fill('喜欢夏天的片段')
  await review.getByRole('button', { name: '保存' }).click()
  await page.locator('.profile-review').filter({ hasText: '喜欢夏天的片段' }).click()
  assert.equal(await review.locator('textarea').inputValue(), '喜欢夏天的片段')
  // Treat an unknown saved layout like an unset one without replacing unrelated account settings.
  await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ profileLayout: 'retired', speed: 1.5 })), 'kazumi:prefs:' + scope)
  await page.reload()
  await current('journal')
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).speed, 'kazumi:prefs:' + scope), 1.5)
  await context.close()
  console.log('PASS · three layouts, local preferences, cached and missing artwork, calendar links and reviews')
}
async function checkJournal() {
  const entries = {}
  const at = (day, hour = 12) => new Date(2026, 0, day, hour).getTime()
  const add = (n, day, hour, label = '01') => {
    const subject = show(9902000 + n, '手帐样片' + n)
    const entry = { rule: 'mock', title: subject.title, road: 0, episode: 0, source: 'local-only', label }
    entries[watchKey(subject.id, entry)] = {
      show: subject, entry, at: at(day, hour), duration: 1200, seconds: 600, complete: n === 3,
    }
  }
  for (let i = 1; i <= 6; i++) add(i, i)
  add(7, 2, 17, '特别篇')
  add(8, 0)
  const data = { ...mock, history: entries, items: {} }
  const options = { profileLayout: 'journal', library: JSON.stringify(data) }
  const { page, context } = await visit(cloud, options)
  try {
    const recent = page.locator('.profile-recents .center-record')
    await recent.first().waitFor()
    assert.deepEqual(await recent.locator('h3').allTextContents(), [6, 5, 4, 3, 7, 2].map(n => '手帐样片' + n))
    assert.equal(await recent.first().getAttribute('href'), '#/play/9902006?resume=' + at(6))
    assert.equal(await recent.nth(3).locator('progress').getAttribute('value'), '1200')
    assert.equal(await recent.nth(4).locator('.record-episode span').innerText(), '特别篇')
    assert.equal(await recent.first().locator('.record-episode span').innerText(), '第 1 集')
    assert.deepEqual(await text(page, '.month-summary b'), ['6', '7', '7'])
    await page.getByRole('button', { name: '2026 年 1 月 2 日，2 集' }).hover()
    await page.locator('.day-preview strong').filter({ hasText: '手帐样片7' }).waitFor()
    const third = page.getByRole('button', { name: '2026 年 1 月 3 日，1 集' })
    await third.focus()
    await page.locator('.day-preview strong').filter({ hasText: '手帐样片3' }).waitFor()
    await page.getByRole('button', { name: '2026 年 1 月 2 日，2 集' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    assert.deepEqual(await dialog.locator('time').allTextContents(), ['17:00', '12:00'])
    assert.equal(await dialog.locator('.center-record').first().getAttribute('href'), '#/play/9902007?resume=' + at(2, 17))
    await page.keyboard.press('Escape')

    for (const [width, columns] of [[1440, 3], [390, 2], [320, 2]]) {
      await page.setViewportSize({ width, height: 844 })
      assert.equal(await recent.evaluateAll(links => new Set(links.map(l => l.getBoundingClientRect().left)).size), columns)
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    await page.getByRole('button', { name: '上一个有记录的月份' }).click()
    await page.locator('.day-agenda .day-preview').click()
    await page.getByRole('dialog', { name: '2025 年 12 月 31 日' }).waitFor()
    assert.equal(await dialog.locator('.center-record').getAttribute('href'), '#/play/9902008?resume=' + at(0))
    await page.keyboard.press('Escape')
    assert.deepEqual(await text(page, '.month-summary b'), ['1', '1', '1'])
    await page.getByRole('button', { name: '下一个有记录的月份' }).click()
    await page.locator('.day-preview strong').filter({ hasText: '手帐样片6' }).waitFor()
    assert.deepEqual(await page.evaluate(k => JSON.parse(localStorage.getItem(k)), libraryKey), data)
    const prompts = page.locator('.journal-prompts .first-note')
    assert.equal(await prompts.count(), 3)
    assert.equal(await prompts.evaluateAll(cards => new Set(cards.map(card => card.offsetTop)).size), 1)
    await prompts.first().click()
    await page.getByRole('dialog', { name: '手帐样片3' }).waitFor()
    await dialog.locator('textarea').fill('手帐里的第一条短评')
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.locator('.profile-review').filter({ hasText: '手帐里的第一条短评' }).click()
    assert.equal(await dialog.locator('textarea').inputValue(), '手帐里的第一条短评')
  } finally {
    await context.close()
  }
  const hidden = await visit(cloud, { ...options, privateMode: true })
  try {
    await hidden.page.getByText(/已隐藏观看记录/).waitFor()
    assert.equal(await hidden.page.locator('.profile-calendar, .center-record, .journal-prompts').count(), 0)
    assert(!(await hidden.page.locator('.viewing-center').innerText()).includes('手帐样片'))
    assert.deepEqual(await text(hidden.page, '.center-stats dd'), ['—', '—', '0', '0'])
    assert.equal(await hidden.page.locator('.profile-showcase h2').innerText(), '片单精选')
  } finally {
    await hidden.context.close()
  }
  const sparse = await visit(cloud, {
    profileLayout: 'journal', library: JSON.stringify({ ...mock, history: Object.fromEntries(Object.entries(entries).slice(0, 1)) }),
  })
  try {
    await sparse.page.locator('.day-agenda .day-preview').waitFor()
    const top = selector => sparse.page.locator(selector).evaluate(el => el.getBoundingClientRect().top)
    assert.equal(await top('.profile-recents'), await top('.profile-showcase'))
    assert.equal(await top('.profile-calendar'), await top('.profile-notes'))
    await sparse.page.setViewportSize({ width: 390, height: 844 })
    assert(await top('.profile-showcase') > await top('.profile-recents'))
    assert(await top('.profile-notes') > await top('.profile-calendar'))
  } finally {
    await sparse.context.close()
  }
  console.log('PASS · journal density, month navigation, dated playback, private activity and editable notes')
}
async function checkRouteRecovery() {
  for (const [start, blocked, name, selector] of [
    ['history', /^\/assets\/center-.*\.js$/, '个人主页', '.viewing-center'],
    ['my', /^\/assets\/center-.*\.css$/, '个人主页', '.viewing-center'],
    ['open', /^\/assets\/watch-.*\.js$/, '播放器', '.stage'],
  ]) {
    const { page, state, context } = await visit(cloud, { start, blocked })
    if (start === 'history') {
      await page.getByText('模拟影片甲', { exact: true }).first().waitFor()
      await page.getByRole('link', { name: '个人主页', exact: true }).click()
    }
    const alert = page.getByRole('alert')
    await alert.getByText(name + '加载失败').waitFor()
    await alert.getByRole('button', { name: '返回' }).waitFor()
    state.blocked = undefined
    await alert.getByRole('button', { name: '重新加载' }).click()
    await page.locator(selector).waitFor()
    await context.close()
  }
  console.log('PASS · failed profile and player downloads stay within the route and reload in place')
}
async function checkProfileRetention() {
  const key = (id, episode = 0) => Object.keys(history)
    .find(k => history[k].show.id === id && history[k].entry.episode === episode)
  const combined = structuredClone(mock)
  Object.assign(combined.items[311], { at: 210, note: '尚未上传的短评', rating: 9 })
  Object.assign(combined.history[key(311, 1)], { at: 240, seconds: 917 })
  combined.shield = { at: 201, text: '模拟屏蔽词' }
  const local = structuredClone(combined)
  delete local.history[key(312)] // The other device alone has this episode.
  const remote = structuredClone(mock)
  delete remote.history[key(9900001)]
  Object.assign(remote.history[key(9900002)], { deleted: false, at: 75 })
  const personal = { nickname: '隔离账号', bio: '服务器上的签名', avatar: 'rabbit' }
  for (const profileLayout of ['coast', 'night', 'journal']) {
    for (const blocked of [/^\/assets\/center-.*\.js$/, /^\/assets\/center-.*\.css$/]) {
      const server = { revision: 4, personal, data: structuredClone(remote), rejectWrite: Promise.withResolvers() }
      const { page, context, state } = await visit(cloud, {
        profileLayout, blocked, server, library: JSON.stringify(local),
      })
      const stored = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), libraryKey)
      try {
        const alert = page.getByRole('alert')
        await alert.getByText('个人主页加载失败').waitFor()
        await Promise.race([server.rejectWrite.promise, new Promise((_, reject) =>
          setTimeout(() => reject(Error('未收到待同步记录')), 4500).unref())])
        assert.deepEqual(await stored(), combined)
        assert.deepEqual(state.data, remote)
        assert.equal(state.revision, 4)

        // Another device edits the profile while the route is broken. Keep writes offline
        // through the reload and fail the selected layout's illustration independently.
        state.personal = { ...personal, bio: '另一台设备更新的签名' }
        state.revision++
        state.blocked = new RegExp('^/assets/profile-' + profileLayout + '-.*\\.webp$')
        await alert.getByRole('button', { name: '重新加载' }).click()
        await page.locator('.viewing-center[data-layout=' + profileLayout + ']').waitFor()
        await page.locator('.center-server [role=status]').filter({ hasText: '连接中断' }).waitFor()
        await page.waitForFunction(() => document.querySelector('.profile-scene > img')?.complete)
        assert.equal(await page.locator('.profile-scene > img').evaluate(img => img.naturalWidth), 0)
        assert.deepEqual(await stored(), combined)
        assert.deepEqual(state.data, remote)
        assert.equal(await page.locator('.profile-identity h1').innerText(), personal.nickname)
        assert.equal(await page.locator('.profile-identity p').innerText(), state.personal.bio)
        assert.equal(await page.locator('.personal-card .lucide-rabbit').count(), 1)
        assert.deepEqual(await text(page, '.center-record h3'), ['模拟影片甲', '模拟影片乙', unsafe])
        assert.equal(await page.locator('.center-record').first().getAttribute('href'), '#/play/311?resume=240')
        assert.equal(await page.locator('.center-record progress').first().getAttribute('value'), '917')
        assert.deepEqual(await text(page, '.profile-review p'), [combined.items[311].note])
        state.rejectWrite = undefined
        await page.getByRole('button', { name: '立即同步' }).click()
        await page.locator('.center-server [role=status]').filter({ hasText: '已同步至服务器' }).waitFor()
        assert.equal(state.revision, 6)
        assert.deepEqual(state.data, combined)
        assert.deepEqual(await stored(), combined)
        assert.equal(await page.evaluate(() => localStorage.getItem('kazumi:library')), 'unclaimed-device-data')
      } finally {
        await context.close()
      }
    }
  }
  console.log('PASS · three layouts keep personal details and unsynced records across JS, CSS and artwork failures')
}
async function checkApp() {
  const { page, state, context } = await visit(cloud)
  await page.waitForSelector('.viewing-center')
  assert.equal(await page.title(), '个人主页 · 番映')
  const search = page.getByRole('searchbox', { name: '搜索番剧' })
  await search.click()
  assert.equal(new URL(page.url()).hash, '#/my')
  assert(await search.evaluate(el => el === document.activeElement && !!el.closest('header')))
  await search.fill('  千与千寻  ')
  await search.press('Enter')
  await page.locator('.poster a[href="#/show/311"]').first().waitFor()
  assert.equal(await search.count(), 1)
  assert.equal(await search.inputValue(), '千与千寻')
  assert.equal(state.query, '千与千寻')
  await page.keyboard.press('/')
  assert(await search.evaluate(el => el === document.activeElement))
  await search.fill('冰菓')
  await page.getByRole('button', { name: '搜索', exact: true }).click()
  await page.locator('.poster a[href="#/show/27364"]').first().waitFor()
  assert.equal(state.query, '冰菓')
  await page.setViewportSize({ width: 390, height: 850 })
  await page.locator('main #query').waitFor()
  assert.equal(await search.count(), 1)
  assert.equal(await search.inputValue(), '冰菓')
  await page.getByRole('link', { name: '个人主页' }).click()
  await page.waitForSelector('.viewing-center')
  assert.equal(await page.locator('.wordmark').innerText(), '番映')
  assert.deepEqual(await text(page, '.center-stats dd'), ['3', '4', '1', '1'])
  assert.deepEqual(await text(page, '.center-record h3'), ['模拟影片甲', '模拟影片乙', unsafe])
  assert.equal(await page.evaluate(() => window.injected), undefined)
  assert.match(await page.locator('.center-record').first().getAttribute('href'), /^#\/play\/311\?resume=130$/)
  assert.equal(await page.evaluate(() => localStorage.getItem('kazumi:library')), 'unclaimed-device-data')
  assert(state.checks >= 1)
  assert.deepEqual(await page.locator('.center-tools a').evaluateAll((as) => as.map((a) => a.hash)),
    ['#/shelf', '#/downloads', '#/settings?tab=rules', '#/settings?tab=sync', '#/settings?tab=storage', '#/settings'])
  for (const width of [1360, 1191, 1100, 1021, 960, 911, 820, 761, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    const profile = page.getByRole('link', { name: '个人主页', exact: true })
    assert.equal(await profile.getAttribute('href'), '#/my')
    assert.equal(await profile.getAttribute('aria-current'), 'page')
    assert(await profile.isVisible())
    assert(await profile.evaluate(el => el === el.parentElement.lastElementChild &&
      el.getBoundingClientRect().right <= innerWidth && el.closest('header') !== null), 'avatar clipped at ' + width)
    if (width <= 760) assert(await page.locator('.bottom-nav a[href="#/my"]').isVisible())
    assert(await page.locator('.wordmark span').evaluate((el) => el.offsetHeight < 40), 'brand wrapped at ' + width)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow at ' + width)
    assert(await page.evaluate(() => {
      const line = document.querySelector('.top-line')
      return [...line.children].every((e) => e.getBoundingClientRect().right <= innerWidth)
    }), 'header clipped at ' + width)
  }
  await page.getByRole('link', { name: '观看历史', exact: true }).filter({ visible: true }).last().click()
  await page.getByRole('heading', { name: '观看历史' }).waitFor()
  await page.locator('.bottom-nav [href="#/my"]').click()
  await page.waitForSelector('.viewing-center')
  await page.locator('.center-tools a[href="#/shelf"]').click()
  await page.getByRole('heading', { name: '我的番单' }).waitFor()
  await page.setViewportSize({ width: 1360, height: 900 })
  await page.getByRole('link', { name: '个人主页' }).click()
  await page.locator('.center-tools a[href="#/settings"]').click()
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor()
  await page.locator('[href="#/settings?tab=about"]').first().click()
  await page.getByRole('link', { name: 'Kazumi 原项目' }).waitFor()
  assert.equal(await page.title(), '番映')
  await page.getByRole('link', { name: '个人主页' }).click()
  await page.waitForSelector('.viewing-center')
  state.access = '401'
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText('Mock login').waitFor()
  assert.equal(await page.locator('.center-record').count(), 0)
  await context.close()
}
try {
  const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'manifest.webmanifest'), 'utf8'))
  const original = manifest('public')
  assert.deepEqual(manifest(cloud), { ...original, name: '番映', short_name: '番映' })
  assert.match(readFileSync(join(cloud, 'index.html'), 'utf8'), /<title>番映<\/title>/)
  await checkRuleUpgrade()
  await checkProfileLayouts()
  await checkJournal()
  await checkRouteRecovery()
  await checkProfileRetention()
  await checkApp()
  await checkDav(visit, cloud)
  for (const access of ['401', '403', 'html', 'offline', 'redirect']) {
    const { page, context } = await visit(cloud, { access })
    await page.getByText(/Mock login|暂时无法确认账号/).waitFor()
    assert.equal(await page.locator('.viewing-center').count(), 0)
    assert(!await page.locator('body').innerText().then((s) => s.includes('模拟影片')))
    await context.close()
  }
  for (const options of [{ privateMode: true }, { library: '{' }, { library: JSON.stringify({ ...mock, history: {}, items: {} }) }]) {
    const { page, context } = await visit(cloud, options)
    await page.waitForSelector('.viewing-center')
    assert.equal(await page.locator('.center-record').count(), 0)
    if (options.privateMode) {
      assert.deepEqual(await text(page, '.center-stats dd'), ['—', '—', '1', '1'])
      assert.equal(await page.locator('.profile-calendar, .first-note, .center-art img[src^="blob:"]').count(), 0)
      assert(!(await page.locator('.viewing-center').innerText()).includes('模拟影片乙'))
    }
    else if (options.library === '{') {
      await page.locator('.viewing-center [role=alert]').waitFor()
      assert.deepEqual(await text(page, '.center-stats dd'), [])
      assert.equal(await page.evaluate(k => localStorage.getItem(k), libraryKey), '{')
    } else assert.deepEqual(await text(page, '.center-stats dd'), ['0', '0', '0', '0'])
    await context.close()
  }
  for (const dir of other) {
    assert.deepEqual(manifest(dir), original)
    const { page, state, context } = await visit(dir)
    await page.getByText('找不到这个页面').waitFor()
    assert.equal(await page.title(), '番映')
    assert.equal(await page.locator('[href="#/my"]').count(), 0)
    assert.equal(state.checks, 0)
    await context.close()
  }
  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
  console.log('PASS · cloud navigation, browser data, access checks, injection, privacy and build isolation')
} finally {
  await browser.close()
}
