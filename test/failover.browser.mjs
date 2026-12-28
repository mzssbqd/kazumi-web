// Run with npm run test:failover. Set CHROME_CHANNEL=chrome to use an installed Chrome.
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { app, source, show, rule, clip, serveMp4 } from './player-fixture.mjs'

const dist = join(import.meta.dirname, '../.local/failover')
const { sample, playlist, fragments } = clip()
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL })

// Strings denote single-episode roads. Arrays denote several episodes on the same road.
async function scenario(name, roads, check, prefs = {}) {
  const ctx = await browser.newContext({
    serviceWorkers: 'block',
    ...(prefs.touchFixture && { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } }),
  })
  const page = await ctx.newPage()
  const attempts = [], errors = [], danmaku = []
  let detailCount = 0, caps = 0, comments = 0
  const pending = Promise.withResolvers()
  const release = Promise.withResolvers()
  const chapters = roads.map((road) =>
    '<ul>' + [road].flat().map((entry, i) =>
      '<a href="/' + (entry.path ?? entry) + '">' + (entry.label ?? '第' + (i + 1) + '集') + '</a>',
    ).join('') + '</ul>',
  ).join('')
  page.setDefaultTimeout(5000)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.clock.install()
  await page.addInitScript(({ rule, prefs }) => {
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      if (this.currentSrc.endsWith('/blocked.mp4'))
        return Promise.reject(new DOMException('模拟浏览器播放限制', 'NotAllowedError'))
      return play.call(this)
    }
    const scope = ':' + 'a'.repeat(64)
    if (navigator.serviceWorker) Object.defineProperty(navigator.serviceWorker, 'register', {
      value: async () => ({ active: null, waiting: null, addEventListener() {} }),
    })
    localStorage.setItem('kazumi:rules-seeded' + scope, 'true')
    const rules = [rule]
    if (prefs.externalFixture) rules.push({
      ...rule, name: '备用源', searchURL: rule.baseURL + 'alternate?q=@keyword',
    })
    localStorage.setItem('kazumi:rules' + scope, JSON.stringify(rules))
    localStorage.setItem('kazumi:prefs' + scope, JSON.stringify({
      muted: true, autoNext: false, autoUpdate: false, ...prefs,
    }))
  }, { rule, prefs })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.slice(1)
    const document = path === 'api/document' && url.origin === app
    if (url.origin === app && !document) {
      if (path === 'api/profile' && req.method() === 'POST') return route.fulfill({
        json: { scope: 'a'.repeat(64), revision: 0, generation: 0,
          data: { schema: 1, history: {}, items: {}, cleared: 0 }, backups: [] },
      })
      if (path === 'api/capabilities' && ++caps <= prefs.failCapabilities) {
        await route.abort()
        if (caps === 2) pending.resolve()
        return
      }
      if (path === 'api/capabilities') return route.fulfill({ json: {
        danmaku: prefs.danmakuFixture !== false,
        danmakuProviders: prefs.multiFixture ? ['Bilibili', 'Gamer', 'Animeko'] :
          prefs.seasonFixture ? ['Animeko'] : prefs.pairFixture ? ['Bilibili', 'Animeko'] : undefined,
      } })
      if (path === 'api/danmaku') {
        const q = req.postDataJSON()
        danmaku.push(q)
        if (q.episode && prefs.partialFixture) return route.fulfill({
          json: { comments: [{ m: '已到达的分段', p: '1,1,16777215,iqiyi' }], warning: '仅加载了 1/2 个分片' },
        })
        if (prefs.manualFixture && q.q) return route.fulfill({ json: { animes: [{ animeId: 77, animeTitle: '手选版本' }] } })
        if (prefs.manualFixture && q.series === 77) return route.fulfill({ json: { bangumi: { episodes: [
          { episodeId: 38877, episodeTitle: '手选第一集' },
        ] } } })
        if (q.episode && ++comments <= prefs.failComments) {
          await route.fulfill({ status: prefs.failStatus ?? 502, json: { error: '模拟弹幕故障' } })
          pending.resolve()
          return
        }
        if (q.episode && prefs.cutReply && comments === 1)
          return route.fulfill({ contentType: 'application/json', body: '{"comments":[' })
        if (q.episode && prefs.emptyRetry && comments > 1) return route.fulfill({ json: { comments: [] } })
        if (prefs.seasonFixture) {
          if (q.bgm === show.id) return route.fulfill({ json: { bangumi: {
            source: q.source, total: 13, episodes: Array.from({ length: 13 }, (_, i) =>
              ({ episodeId: 1700 + i, number: 12 + i, seasonNumber: 1 + i, episodeTitle: '第' + (i + 1) + '集' })),
          } } })
          if (q.episode === 1700) {
            pending.resolve()
            await release.promise
          }
          return route.fulfill({ json: { comments: Array.from({ length: q.episode === 1711 ? 2 : 1 }, (_, i) =>
            ({ m: '模拟' + i, p: '1,1,16777215,Animeko' })) } })
        }
        if (prefs.pairFixture) {
          const pair = q.source === 'Bilibili'
          if (q.bgm === show.id) return route.fulfill({ json: { bangumi: {
            source: q.source, total: pair ? 2 : 4,
            episodes: Array.from({ length: pair ? 2 : 4 }, (_, i) => ({
              episodeId: (pair ? 301 : 701) + i, seconds: pair ? 120 : 60,
              number: !pair && prefs.pairSequel ? i + 12 : i + 1,
              seasonNumber: !pair && prefs.pairSequel ? i + 1 : undefined,
              episodeTitle: pair ? '前篇 / 后篇' : '第' + (i + 1) + '集',
            })),
          } } })
          return route.fulfill({ json: { comments: pair ? [2, 62, 80].map(t =>
            ({ m: '时间' + t, p: t + ',1,16777215,Bilibili' })) : [] } })
        }
        if (prefs.multiFixture) {
          if (q.source === 'Bilibili') return route.fulfill({ status: 502, json: { error: '模拟上游失败' } })
          if (q.bgm === show.id) return route.fulfill({ json: { bangumi: { source: q.source, episodes: [
            { episodeId: 7, number: 1, episodeTitle: '第1集' },
          ] } } })
          if (q.episode === 7) {
            if (q.source === 'Animeko') {
              pending.resolve()
              await release.promise
            }
            return route.fulfill({ json: { comments: [{ m: q.source, p: '2,1,16777215,' + q.source }] } })
          }
        }
        if (q.bgm === show.id) return route.fulfill({ json: { bangumi: { episodes: [
          { episodeId: 17003, episodeTitle: '第1集' },
          { episodeId: 38877, episodeTitle: '第2集' },
        ] } } })
        if (q.episode === 17003 || q.episode === 38877) return route.fulfill({
          json: { comments: Array.from({ length: q.episode === 17003 ? 1 : 2 }, (_, i) =>
            ({ m: '模拟弹幕' + i, p: '1,1,16777215,Bilibili' })) },
        })
        errors.push('意外弹幕请求 ' + JSON.stringify(q))
        return route.abort()
      }
      if (path === 'api/detail' && prefs.holdDetail && !detailCount++) {
        pending.resolve()
        await release.promise
        return route.fulfill({ json: { ...show, title: '过期资料' } })
      }
      if (path === 'api/detail') return route.fulfill({ json: prefs.sequelFixture
        ? { ...show, title: '模拟作品 第2季', aliases: ['模拟作品 第二季'] }
        : prefs.movieFixture ? { ...show, eps: 1 } : show })
      if (!path || /^(assets\/|fonts\/|symbol\.svg$|manifest\.webmanifest$)/.test(path))
        return route.fulfill({ path: join(dist, path || 'index.html') })
    }
    const target = document ? new URL(req.postDataJSON().url) : url
    if (target.origin !== source) {
      errors.push('意外请求 ' + target.href)
      return route.abort()
    }
    const file = target.pathname.slice(1)
    if (req.isNavigationRequest() && file === 'watch-2')
      return route.fulfill({ contentType: 'text/html', body: '<title>第 2 集来源页</title>' })
    if (!['search', 'chapters'].includes(file)) attempts.push(file)
    if (file.startsWith('hold') || (prefs.slowChapters && file === 'chapters') ||
        (prefs.slowPreview && file === 'resume.m3u8' && attempts.filter(f => f === file).length === 2)) {
      pending.resolve()
      await release.promise
    }
    if (document) {
      const html = {
        search: prefs.sequelFixture
          ? target.searchParams.get('q') === '模拟作品'
            ? '<li><span>模拟作品</span><a href="/wrong-season"></a></li><li><span>模拟作品第二季</span><a href="/chapters"></a></li>'
            : ''
          : '<li><span>模拟作品</span><a href="/chapters"></a></li><li><span>手选作品</span><a href="/manual"></a></li>',
        chapters,
        alternate: '<li><span>模拟作品 第二季</span><a href="/wrong-season"></a></li>' +
          '<li><span>模拟作品</span><a href="/' + (prefs.waitForBackup ? 'hold-backup' : 'backup') + '"></a></li>',
        backup: prefs.movieFixture
          ? '<ul><a href="/movie.mp4">1080P</a></ul>'
          : '<ul><a href="/sp.mp4">SP1</a><a href="/second.mp4">02</a><a href="/first.mp4">01</a></ul>',
        'hold-backup': '<ul><a href="/late.mp4">01</a></ul>',
        manual: '<ul><a href="/manual.mp4">第1集</a></ul>',
        'watch-1': '<video src="/first.mp4"></video>',
        'watch-2': '<video src="/second.mp4"></video>',
        hold: '<video src="/late.mp4"></video>',
        retry: attempts.filter((v) => v === 'retry').length === 2 ? '<video src="/ok.mp4"></video>' : '',
        duplicate: '<video src="/bad.mp4"></video>',
        invalid: '<video src="https://fixture:fake@video.example.org/unsafe.mp4"></video>',
        insecure: '<video src="http://insecure.example.org/unsafe.mp4"></video>',
      }
      return route.fulfill({ json: { url: target.href, mime: 'text/html', content: html[file] ?? '<p>无视频</p>' } })
    }
    const cors = { 'Access-Control-Allow-Origin': '*' }
    if (file === 'resume.m3u8' || file === 'broken-frag.m3u8')
      return route.fulfill({ headers: cors, contentType: 'application/vnd.apple.mpegurl',
        body: file === 'resume.m3u8' ? playlist : playlist.replace(/resume\d+\.ts/g, 'broken.ts') })
    if (file === 'broken.ts') return route.fulfill({ status: 503, headers: cors })
    if (fragments.has(file))
      return route.fulfill({ headers: cors, body: fragments.get(file), contentType: 'video/mp2t' })
    if (file === 'down.m3u8') return route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': '*' } })
    if (file === 'bad.m3u8')
      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*' },
        contentType: 'application/vnd.apple.mpegurl',
        body: 'invalid playlist',
      })
    if (file === 'deny.mp4' && req.headers().origin === app) return route.fulfill({ status: 403 })
    if (file === 'bad.mp4') return route.fulfill({ status: 404 })
    return serveMp4(route, sample, file === 'allow.mp4' ? cors : {})
  })
  const playing = (file) => page.waitForFunction((path) => {
    const v = document.querySelector('video')
    return v?.currentSrc.endsWith('/' + path) && !v.paused && v.currentTime > 0.05
  }, file)
  try {
    if (prefs.historyLabel) {
      const entry = { rule: rule.name, source: '/chapters', title: show.title, road: 0, episode: 0, label: prefs.historyLabel }
      const key = JSON.stringify([show.id, entry.rule, entry.source, 0, 0])
      const watch = { show, entry, at: 100, seconds: 24, duration: 60, complete: false }
      await page.goto(app + '/symbol.svg')
      await page.evaluate(async ({ key, watch, cachedLabel }) => {
        const scope = 'a'.repeat(64)
        localStorage.setItem('kazumi:library:' + scope + ':0', JSON.stringify({
          schema: 1, items: {}, history: { [key]: watch }, cleared: 0,
        }))
        if (!cachedLabel) return
        const id = scope + '-fixture'
        const cache = await caches.open('kazumi-media-' + id)
        await cache.put('/offline/' + id + '/info.json', Response.json({
          id, show: watch.show, entry: { ...watch.entry, label: cachedLabel },
          url: 'https://video.example.org/cached.mp4', hls: false,
        }))
      }, { key, watch, cachedLabel: prefs.cachedLabel })
    }
    await page.goto(app + '/#/play/' + show.id + (prefs.route || ''))
    assert.equal(await page.getByRole('dialog', { name: '选择播放方式' }).count(), 0)
    const waitForHold = () => Promise.race([
      pending.promise,
      new Promise((_, reject) => setTimeout(() => reject(Error('未收到预期请求')), 5000).unref()),
    ])
    await check({ page, attempts, playing, waitForHold, release: release.resolve, danmaku, probes: () => caps })
    assert.deepEqual(errors, [])
    console.log('✓ ' + name)
  } catch (e) {
    console.error(name, { attempts, errors })
    throw e
  } finally {
    release.resolve()
    await ctx.close()
  }
}

try {
  for (const cached of [false, true]) {
    await scenario('列表重排后按详情页集号播放，不误用旧' + (cached ? '缓存' : '进度'),
      [['first.mp4', 'second.mp4']], async ({ page, playing, attempts }) => {
        await playing('first.mp4')
        assert.ok(await page.locator('video').evaluate(v => v.currentTime < 2))
        assert.deepEqual(attempts, ['first.mp4'])
      }, { route: '?ep=0', historyLabel: '第2集', cachedLabel: cached && '第2集', danmakuFixture: false })
  }

  await scenario('同集标签格式变化时保留进度，仍优先使用匹配的缓存',
    [['first.mp4']], async ({ page, playing, attempts }) => {
      await playing('cached.mp4')
      assert.ok(await page.locator('video').evaluate(v => Math.abs(v.currentTime - 24) < 2))
      assert.deepEqual(attempts, ['cached.mp4'])
    }, { route: '?ep=0', historyLabel: 'EP01', cachedLabel: '第1集', danmakuFixture: false })

  await scenario('从已失效的特典历史返回时不把列表位置当正片',
    [['first.mp4']], async ({ page, attempts }) => {
      await page.locator('.stage-error').getByText(/核对分集/).waitFor()
      assert.deepEqual(attempts, [])
    }, { historyLabel: 'SP1', danmakuFixture: false })

  await scenario('HLS 预览超时后，指针仍能查看已缓存的画面',
    ['resume.m3u8'], async ({ page, waitForHold }) => {
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.5)
      const at = await page.locator('video').evaluate(v => { v.pause(); return v.currentTime })
      const box = await page.getByRole('slider', { name: '播放进度' }).boundingBox()
      const hover = t => page.mouse.move(box.x + box.width * t / 60, box.y + box.height / 2)
      const cached = page.locator('.seek-preview img[data-time="0"]')
      await hover(0.5)
      const src = await cached.getAttribute('src')
      await hover(40)
      await waitForHold()
      await page.clock.fastForward(13000)
      await page.getByText('预览不可用').waitFor()
      await hover(0.5)
      assert.equal(await cached.getAttribute('src'), src)
      assert.equal(await page.locator('video').evaluate(v => v.currentTime), at)
    }, { slowPreview: true, danmakuFixture: false })

  await scenario('手动换源沿用实际集号和进度，跳过倒序列表开头的特典',
    [['original.mp4', 'unused.mp4']], async ({ page, playing }) => {
      await playing('original.mp4')
      const video = page.locator('video')
      await video.evaluate(v => { v.pause(); v.currentTime = 16 })
      await page.locator('.channel').getByRole('button', { name: '换源' }).click()
      await page.getByRole('button', { name: '模拟作品', exact: true }).last().click()
      await playing('first.mp4')
      const at = await video.evaluate(v => v.currentTime)
      assert.ok(Math.abs(at - 16) < 2, String(at))
    }, { externalFixture: true, danmakuFixture: false })

  await scenario('同源备用线路兼容中文集号，跳过预告和歧义集号',
    [['empty'], [{ path: 'pv.mp4', label: '第一集 预告' }],
      [{ path: 'ambiguous.mp4', label: '第一集' }, { path: 'duplicate.mp4', label: '01' }],
      [{ path: 'wrong.mp4', label: '第二集' }, { path: 'correct.mp4', label: '第一話' }]],
    async ({ attempts, playing }) => {
      await playing('correct.mp4')
      assert.deepEqual(attempts, ['empty', 'correct.mp4'])
    }, { danmakuFixture: false })

  for (const same of [true, false]) {
    await scenario('手动切换倒序线路' + (same ? '保留同集进度' : '不把进度带到另一集'),
      [['first.mp4', 'unused.mp4'], [{ path: 'other.mp4', label: '02' }, { path: 'same.mp4', label: '01' }]],
      async ({ page, playing }) => {
        await playing('first.mp4')
        const video = page.locator('video')
        await video.evaluate(v => { v.pause(); v.currentTime = 24 })
        await page.waitForFunction(() => !document.querySelector('video').seeking)
        await page.getByRole('combobox', { name: '切换线路' }).click()
        await page.getByRole('option').nth(1).click()
        await page.locator('.chapter-list').getByText(same ? '01' : '02', { exact: true }).click()
        await playing(same ? 'same.mp4' : 'other.mp4')
        const at = await video.evaluate(v => v.currentTime)
        assert.ok(Math.abs(at - (same ? 24 : 0)) < 2, String(at))
      }, { danmakuFixture: false })
  }

  for (const autoplay of [true, false]) {
    await scenario((autoplay ? '暂停后' : '首次播放前') + '回到零点再换线，保留暂停与零点',
      ['first.mp4', 'backup.mp4'], async ({ page, playing }) => {
        if (autoplay) await playing('first.mp4')
        else await page.waitForFunction(() => document.querySelector('video')?.currentTime === 12)
        const video = page.locator('video')
        await video.evaluate(v => v.pause())
        const slider = page.getByRole('slider', { name: '播放进度' })
        await slider.press('Home')
        await page.waitForFunction(() => {
          const v = document.querySelector('video')
          return v.currentTime === 0 && !v.seeking
        })
        await video.evaluate(v => v.dispatchEvent(new Event('error')))
        await page.waitForFunction(() => {
          const v = document.querySelector('video')
          return v.currentSrc.endsWith('/backup.mp4') && v.readyState >= 1 && !v.seeking
        })
        assert.deepEqual(await video.evaluate(v => [v.paused, v.currentTime]), [true, 0])
      }, { autoplay, intro: 12, danmakuFixture: false })
  }

  for (const file of ['allow.mp4', 'resume.m3u8']) {
    await scenario(file + ' 触屏拖动只在松手时跳转一次', [file], async ({ page }) => {
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1)
      const video = page.locator('video')
      const start = await video.evaluate(v => {
        v.pause()
        window.seeks = []
        v.addEventListener('seeking', () => window.seeks.push(v.currentTime))
        return v.currentTime
      })
      const box = await page.getByRole('slider', { name: '播放进度' }).boundingBox()
      const cdp = await page.context().newCDPSession(page)
      const touch = (type, at) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: at == null ? [] : [{ x: box.x + box.width * at, y: box.y + box.height / 2 }],
      })
      await touch('touchStart', 0.2)
      await touch('touchMove', 0.61)
      await page.locator('.seek-preview img[data-time="36"]').waitFor()
      assert.equal(await video.evaluate(v => v.currentTime), start)
      await touch('touchEnd')
      await page.waitForFunction(() => window.seeks.length && !document.querySelector('video').seeking)
      await page.clock.runFor(500)
      const result = await video.evaluate(v => ({ at: v.currentTime, seeks: window.seeks }))
      assert.ok(Math.abs(result.at - 36.6) < 0.3 && result.seeks.length === 1, JSON.stringify(result))
    }, { touchFixture: true, danmakuFixture: false })

    await scenario(file + ' 连续移动时更新缩略图，停下后命中目标', [file], async ({ page, attempts }) => {
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1)
      const at = await page.locator('video').evaluate(v => { v.pause(); return v.currentTime })
      const slider = page.getByRole('slider', { name: '播放进度' })
      const box = await slider.boundingBox()
      const before = attempts.filter(path => path === file).length
      const frames = new Set()
      for (let i = 0; i <= 20; i++) {
        await page.mouse.move(box.x + box.width * (0.11 + i * 0.04), box.y + box.height / 2)
        await page.waitForTimeout(40)
        const src = await page.evaluate(() => document.querySelector('.seek-preview img')?.currentSrc)
        if (src) frames.add(src)
      }
      assert.ok(frames.size >= 3, '移动中仅出现 ' + frames.size + ' 张预览图')
      const frame = time => page.locator('.seek-preview img[data-time="' + time + '"]').getAttribute('src')
      const last = await frame(54)
      await page.mouse.move(box.x + box.width * 0.03, box.y + box.height / 2)
      assert.notEqual(await frame(1), last)
      await page.mouse.move(box.x + box.width * 0.91, box.y + box.height / 2)
      assert.equal(await frame(54), last)
      if (file.endsWith('.m3u8')) assert.equal(attempts.filter(path => path === file).length - before, 1)
      assert.equal(await page.locator('video').evaluate(v => v.currentTime), at)
      await slider.press('ArrowRight')
      await page.waitForFunction(t => document.querySelector('video').currentTime > t, at)
    }, { danmakuFixture: false })
  }

  await scenario('宽屏、关灯、弹幕输入与时间跳转、长列表定位及手机选集面板',
    [Array.from({ length: 120 }, (_, i) => 'ep-' + i + '.mp4')], async ({ page, playing }) => {
      const button = name => page.getByRole('button', { name, exact: true })
      await playing('ep-0.mp4')
      const video = page.locator('video')
      const original = await video.elementHandle()
      await page.locator('.dan-options').click()
      await button('写弹幕').click()
      const field = page.getByLabel('弹幕内容')
      await field.fill('模拟私密弹幕')
      await page.waitForFunction(() => document.querySelector('video').paused)
      await field.press('Enter')
      await page.locator('.live-note', { hasText: '模拟私密弹幕' }).waitFor()
      await playing('ep-0.mp4')
      assert(!await page.evaluate(() => JSON.stringify(localStorage).includes('模拟私密弹幕')))
      await video.evaluate(v => { v.pause(); v.currentTime = 7 })
      const before = await video.boundingBox()
      await button('宽屏模式').click()
      assert((await video.boundingBox()).width > before.width)
      await button('退出宽屏').click()
      await button('播放器菜单').click()
      await button('关灯').click()
      await button('开灯').click()
      assert(await original.evaluate(v => v.isConnected && v.paused && Math.abs(v.currentTime - 7) < 0.1))
      await button('弹幕列表').click()
      await page.locator('.dan-list button').first().click()
      await page.waitForFunction(() => Math.abs(document.querySelector('video').currentTime - 3) < 0.1)
      await button('选集').click()
      await page.getByRole('combobox', { name: '分段定位' }).click()
      await page.getByRole('option', { name: '101–120' }).click()
      assert(await page.locator('.chapter-list').evaluate(el => el.scrollTop > 0))
      await button('定位当前集').click()
      await page.waitForFunction(() => document.activeElement.matches('.chapter-list [aria-pressed=true]'))
      assert.equal(await page.locator('.chapter-list').evaluate(el => el.scrollTop), 0)
      for (const width of [320, 390, 768, 960, 1024, 1440]) {
        await page.setViewportSize({ width, height: 800 })
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
        assert(await page.locator('.source-scroll').evaluate(el => el.scrollWidth === el.clientWidth))
        assert(await button('全屏').evaluate(el => el.getBoundingClientRect().right <= innerWidth))
        assert.equal(await button('宽屏模式').isVisible(), width > 960)
      }
      await page.setViewportSize({ width: 390, height: 844 })
      await button('打开选集面板').click()
      await page.locator('.panel-sheet .chapter-list button').nth(1).click()
      await playing('ep-1.mp4')
      assert.equal(await page.locator('.panel-sheet').count(), 0)
    }, { danmakuOffset: 2 })

  await scenario('手机横屏选集可分段跳转和定位，保留完整标签，切集后保持横屏',
    [Array.from({ length: 72 }, (_, i) => 'ep-' + i + '.mp4')], async ({ page, playing }) => {
      const button = name => page.getByRole('button', { name, exact: true })
      await playing('ep-0.mp4')
      await page.locator('.stage video').evaluate(v => v.pause())
      await button('全屏').tap()
      await button('打开选集面板').tap()
      const dialog = page.getByRole('dialog', { name: '选集' })
      const list = dialog.locator('.chapter-list')
      await dialog.getByRole('combobox', { name: '分段定位' }).tap()
      await page.getByRole('option', { name: '51–72' }).tap()
      await page.waitForFunction(() => document.querySelector('dialog .chapter-list').scrollTop > 0)
      await button('定位当前集').tap()
      await page.waitForFunction(() => document.querySelector('dialog .chapter-list').scrollTop === 0)
      await button('按降序排列').tap()
      await page.waitForFunction(() => document.querySelector('dialog .chapter-list').scrollTop > 0)
      const second = list.getByRole('button', { name: '第2集', exact: true })
      assert.equal(await second.innerText(), '2')
      await second.tap()
      await playing('ep-1.mp4')
      assert(await page.locator('.stage.theater').isVisible())
      await button('退出全屏').tap()
      assert.equal(await page.locator('.watch-episode').innerText(), '第2集')
    }, { touchFixture: true, danmakuFixture: false })

  await scenario('全屏倍速面板停留超过控件隐藏时间，轻点一次即可退出全屏',
    ['first.mp4'], async ({ page, playing }) => {
      const button = name => page.getByRole('button', { name, exact: true })
      await playing('first.mp4')
      await button('全屏').tap()
      await button('倍速').tap()
      await page.getByRole('slider', { name: '播放速度' }).waitFor()
      await page.clock.fastForward(4500)
      await button('退出全屏').tap()
      await page.locator('.theater').waitFor({ state: 'detached' })
      assert.equal(await page.locator('.speed-panel').count(), 0)
      await playing('first.mp4')
    }, { touchFixture: true, controls: 3, danmakuFixture: false })

  await scenario('手机全屏失败后可直接另选剧集，加载新集时也能退出',
    [['first.mp4', 'bad.mp4', 'hold']], async ({ page, playing, waitForHold, release }) => {
      const button = name => page.getByRole('button', { name, exact: true })
      await playing('first.mp4')
      await button('全屏').tap()
      await button('打开选集面板').tap()
      await button('第2集').tap()
      await page.locator('.theater .stage-error').waitFor()
      assert(await button('退出全屏').isVisible())
      await button('打开选集面板').tap()
      await button('第3集').tap()
      await waitForHold()
      await page.locator('.theater .stage-busy').waitFor()
      await button('退出全屏').tap()
      await page.locator('.theater').waitFor({ state: 'detached' })
      release()
      await playing('late.mp4')
      assert.equal(await page.locator('.watch-episode').innerText(), '第3集')
    }, { touchFixture: true, danmakuFixture: false })

  await scenario('直连预览请求被拒绝时保留时间、提示不可用且正常播放',
    [['allow.mp4', 'deny.mp4']], async ({ page, playing }) => {
      const slider = page.getByRole('slider', { name: '播放进度' })
      await playing('allow.mp4')
      await slider.hover()
      await page.locator('.seek-preview img').waitFor()
      await page.locator('.chapter-list button').nth(1).click()
      await playing('deny.mp4')
      const denied = page.waitForResponse(source + '/deny.mp4')
      await slider.hover()
      assert.equal((await denied).status(), 403)
      await page.clock.runFor(500)
      await page.locator('.seek-preview span').waitFor()
      await page.getByText('预览不可用').waitFor()
      assert.equal(await page.locator('.seek-preview img').count(), 0)
      await playing('deny.mp4')
    })

  async function delayParsedReply(page, endpoint) {
    // Hold the parsed result after the browser has already consumed the body.
    await page.evaluate(endpoint => {
      const parse = Response.prototype.json
      Response.prototype.json = async function () {
        const reply = await parse.call(this)
        if (window.releaseReply || !this.url.endsWith('/api/' + endpoint)) return reply
        if (endpoint === 'document' && !reply.url?.endsWith('/backup')) return reply
        if (endpoint === 'danmaku' && !reply.comments) return reply
        if (endpoint === 'danmaku') reply.comments = [{ m: '旧集的迟到弹幕', p: '20,1,16777215,Bilibili' }]
        if (endpoint === 'capabilities') reply.danmaku = false
        await new Promise(resolve => { window.releaseReply = resolve })
        return reply
      }
    }, endpoint)
  }
  const failPlaying = page => page.locator('.stage video').first().evaluate(v => v.dispatchEvent(new Event('error')))
  await scenario('跨源查找已读完的旧分集列表迟到时，保留新集的播放地址与弹幕',
    [['one.mp4', 'two.mp4']], async ({ page, attempts, playing }) => {
      await playing('one.mp4')
      await delayParsedReply(page, 'document')
      await failPlaying(page)
      await page.waitForFunction(() => !!window.releaseReply)
      await page.locator('.chapter-list').getByText('第2集').click()
      await playing('two.mp4')
      const label = page.locator('.dan-options')
      await label.filter({ hasText: '弹幕 2' }).waitFor()
      await page.locator('.stage video').first().evaluate(v => v.pause())
      await page.evaluate(() => window.releaseReply())
      await page.clock.fastForward(30000)
      assert(await page.locator('.stage video').first().evaluate(v => v.currentSrc.endsWith('/two.mp4')))
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '第2集')
      assert.equal(await label.innerText(), '弹幕 2')
      assert.equal(await page.locator('.stage-error, .stage-busy').count(), 0)
      assert(!attempts.includes('first.mp4'))
    }, { externalFixture: true })

  for (const manual of [false, true]) {
    await scenario((manual ? '手选弹幕' : '恢复联网补取弹幕') + '迟到时不覆盖切集和换线后的弹幕及高能条',
      [['one.mp4', 'two.mp4'], ['other-one.mp4', 'other-two.mp4'], ['last-one.mp4', 'last-two.mp4']],
      async ({ page, playing, danmaku }) => {
        await playing('one.mp4')
        const label = page.locator('.dan-options')
        await label.filter({ hasText: manual ? '弹幕 1' : '待重试' }).waitFor()
        await delayParsedReply(page, 'danmaku')
        if (manual) {
          await label.click()
          const dialog = page.getByRole('dialog')
          await dialog.getByLabel('匹配弹幕').press('Enter')
          await dialog.getByText('手选版本').click()
          await dialog.getByText('手选第一集').click()
          await page.keyboard.press('Escape')
        } else await page.evaluate(() => window.dispatchEvent(new Event('online')))
        await page.waitForFunction(() => !!window.releaseReply)
        await page.locator('.chapter-list').getByText('第2集').click()
        await playing('two.mp4')
        await label.filter({ hasText: '弹幕 2' }).waitFor()
        const curve = page.locator('.dan-curve path')
        const shape = await curve.getAttribute('d')
        const before = danmaku.length
        await failPlaying(page)
        await playing('other-two.mp4')
        await label.filter({ hasText: '弹幕 2' }).waitFor()
        await page.evaluate(() => {
          window.releaseReply()
          window.dispatchEvent(new Event('online'))
        })
        await page.clock.fastForward(2400)
        assert.equal(await label.innerText(), '弹幕 2')
        assert.equal(await curve.getAttribute('d'), shape)
        // A late reply must not evict the new episode from the next failover's cache either.
        await failPlaying(page)
        await playing('last-two.mp4')
        await label.filter({ hasText: '弹幕 2' }).waitFor()
        assert.equal(await curve.getAttribute('d'), shape)
        assert.equal(danmaku.length, before)
        assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '第2集')
      }, { manualFixture: manual, failComments: manual ? 0 : 2, controls: 10 })
  }

  await scenario('切集后原弹幕重试定时器不能在恢复联网时再发请求',
    [['one.mp4', 'two.mp4']], async ({ page, waitForHold, playing, danmaku }) => {
      await waitForHold()
      assert.deepEqual(danmaku.filter(q => q.episode).map(q => q.episode), [17003])
      await page.locator('.chapter-list').getByText('第2集').click()
      await playing('two.mp4')
      await page.locator('.dan-options').filter({ hasText: '弹幕 2' }).waitFor()
      await page.locator('.stage video').first().evaluate(v => v.pause())
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await page.clock.fastForward(30000)
      assert.deepEqual(danmaku.filter(q => q.episode).map(q => q.episode), [17003, 38877])
    }, { failComments: 1 })

  await scenario('弹幕源探测连续失败后，同集换线不反复请求，切到新集可重新探测',
    [['one.mp4', 'two.mp4'], ['other-one.mp4', 'other-two.mp4']],
    async ({ page, playing, waitForHold, probes, danmaku }) => {
      await playing('one.mp4')
      const label = page.locator('.dan-options')
      await label.filter({ hasText: '待重试' }).waitFor()
      await page.clock.fastForward(1500)
      await waitForHold()
      await failPlaying(page)
      await playing('other-one.mp4')
      await label.filter({ hasText: '待重试' }).waitFor()
      await page.clock.fastForward(3000)
      assert.equal(probes(), 2)
      assert.equal(danmaku.length, 0)
      await page.locator('.chapter-list').getByText('第2集').click()
      await page.locator('.dan-options').filter({ hasText: '弹幕 2' }).waitFor()
      assert.equal(probes(), 3)
      assert.deepEqual(danmaku.map(q => q.episode ?? q.bgm), [show.id, 38877])
      await page.locator('.dan-curve path').waitFor()
    }, { failCapabilities: 2, controls: 10 })

  await scenario('切集途中旧探测超时，恢复后的新集不受迟到的停用响应影响',
    [['one.mp4', 'two.mp4']], async ({ page, playing, probes, danmaku }) => {
      await delayParsedReply(page, 'capabilities')
      await playing('one.mp4')
      const label = page.locator('.dan-options')
      await label.filter({ hasText: '待重试' }).waitFor()
      await page.clock.fastForward(1500)
      await page.waitForFunction(() => !!window.releaseReply)
      await page.locator('.chapter-list').getByText('第2集').click()
      await playing('two.mp4')
      await page.locator('.stage video').first().evaluate(v => v.pause())
      await page.clock.fastForward(5100)
      await label.filter({ hasText: '待重试' }).waitFor()
      await page.clock.fastForward(1500)
      await label.filter({ hasText: '弹幕 2' }).waitFor()
      const curve = page.locator('.dan-curve path')
      const shape = await curve.getAttribute('d')
      await page.evaluate(() => window.releaseReply())
      await page.clock.fastForward(30000)
      assert.equal(await label.innerText(), '弹幕 2')
      assert.equal(await curve.getAttribute('d'), shape)
      assert.equal(probes(), 3)
      assert.deepEqual(danmaku.map(q => q.episode ?? q.bgm), [show.id, 38877])
    }, { failCapabilities: 1, controls: 10 })

  await scenario('弹幕源探测断线和分集请求临时故障后恢复高能条', ['ok.mp4'],
    async ({ page, playing, danmaku }) => {
      await playing('ok.mp4')
      await page.locator('.dan-curve path').waitFor()
      assert.deepEqual(danmaku.map(q => q.episode ?? q.bgm), [show.id, 17003, 17003])
      assert.equal(await page.locator('.dan-options').innerText(), '弹幕 1')
    }, { failCapabilities: 1, failComments: 1, controls: 10 })

  await scenario('失败重试有上限，恢复联网时补取失败来源', ['ok.mp4'],
    async ({ page, playing, danmaku }) => {
      await playing('ok.mp4')
      await page.locator('.dan-options').click()
      const dialog = page.getByRole('dialog', { name: '弹幕' })
      await dialog.getByText(/模拟弹幕故障/).waitFor()
      assert.equal(await page.locator('.dan-options').innerText(), '弹幕 · 待重试')
      await page.clock.fastForward(30000)
      assert.equal(danmaku.length, 3)
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await page.locator('.dan-curve path').waitFor()
      assert.equal(danmaku.length, 4)
    }, { failComments: 2 })

  await scenario('无对应分集不循环请求，支持手动重新匹配', ['ok.mp4'],
    async ({ page, playing, danmaku }) => {
      await playing('ok.mp4')
      await page.locator('.dan-options').click()
      const dialog = page.getByRole('dialog', { name: '弹幕' })
      await dialog.getByText(/模拟弹幕故障/).waitFor()
      assert.equal(await page.locator('.dan-options').innerText(), '弹幕 · 未匹配')
      await page.clock.fastForward(10000)
      assert.equal(danmaku.length, 2)
      await dialog.getByRole('button', { name: '重新匹配本集' }).click()
      await page.locator('.dan-curve path').waitFor()
      assert.equal(danmaku.length, 4)
    }, { failComments: 1, failStatus: 404 })

  await scenario('传输中断留下不完整的弹幕响应时重取本集', ['ok.mp4'],
    async ({ page, playing, danmaku }) => {
      await playing('ok.mp4')
      await page.getByText('弹幕 1', { exact: true }).first().waitFor()
      assert.deepEqual(danmaku.map(q => q.episode ?? q.bgm), [show.id, 17003, 17003])
      assert.equal(await page.locator('.dan-curve path').count(), 1)
    }, { cutReply: true, controls: 10 })

  await scenario('长时间播放后换线，以及空结果后再次换线，均复用本集弹幕', ['first.mp4', 'next.mp4', 'third.mp4'],
    async ({ page, playing, danmaku }) => {
      await playing('first.mp4')
      const curve = page.locator('.dan-curve path')
      const shape = await curve.getAttribute('d')
      await page.waitForFunction(() => document.querySelector('video').currentTime > 1)
      await page.clock.setSystemTime(Date.now() + 20 * 60_000)
      await page.locator('.stage video').first().evaluate(v => v.dispatchEvent(new Event('error')))
      await playing('next.mp4')
      assert.equal(await curve.getAttribute('d'), shape)
      assert.equal(danmaku.length, 2)
      await page.locator('.dan-options').click()
      await page.getByRole('button', { name: '重新匹配本集' }).click()
      await page.getByRole('dialog').getByText(/保留原有内容/).waitFor()
      assert.equal(await curve.getAttribute('d'), shape)
      await page.keyboard.press('Escape')
      await playing('next.mp4')
      await page.locator('.stage video').first().evaluate(v => v.dispatchEvent(new Event('error')))
      await playing('third.mp4')
      assert.equal(danmaku.length, 4)
      assert.equal(await curve.getAttribute('d'), shape)
    }, { emptyRetry: true })

  await scenario('自动换线保留手选弹幕和外挂字幕，切到下一集时清除',
    [['first.mp4', 'ep2.mp4'], ['next.mp4', 'ep2b.mp4']], async ({ page, playing, danmaku }) => {
      await playing('first.mp4')
      const dialog = page.getByRole('dialog')
      await page.getByRole('button', { name: '字幕', exact: true }).click()
      await page.getByLabel('导入字幕').setInputFiles({
        name: 'caption.srt', mimeType: 'text/plain',
        buffer: Buffer.from('1\n00:00:00,000 --> 00:00:58,000\n我的字幕\n'),
      })
      await dialog.getByText('1 条', { exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await page.locator('.caption').filter({ hasText: '我的字幕' }).waitFor()
      await page.locator('.dan-options').click()
      await dialog.getByLabel('匹配弹幕').press('Enter')
      await dialog.getByText('手选版本').click()
      await dialog.getByText('手选第一集').click()
      await dialog.getByText(/手选第一集.*2 条/).waitFor()
      await page.keyboard.press('Escape')
      await playing('first.mp4')
      const curve = page.locator('.dan-curve path')
      const shape = await curve.getAttribute('d')
      await page.locator('.stage video').first().evaluate(v => v.dispatchEvent(new Event('error')))
      await playing('next.mp4')
      assert.equal(await page.locator('.dan-options').innerText(), '弹幕 2')
      assert.equal(await curve.getAttribute('d'), shape)
      assert.equal(await page.locator('.caption').textContent(), '我的字幕')
      assert.equal(danmaku.length, 3)
      await page.locator('.chapter-list').getByText('第2集').click()
      await playing('ep2b.mp4')
      assert.equal(await page.locator('.dan-options').innerText(), '弹幕')
      assert.equal(await curve.count(), 0)
      assert.equal(await page.locator('.caption').textContent(), '')
    }, { manualFixture: true, danmakuAuto: false, controls: 10 })

  await scenario('只有部分分片可用的弹幕也能随本集换线',
    ['first.mp4', 'next.mp4'], async ({ page, playing, danmaku }) => {
      await playing('first.mp4')
      const curve = page.locator('.dan-curve path')
      const shape = await curve.getAttribute('d')
      await page.locator('.stage video').first().evaluate(v => v.dispatchEvent(new Event('error')))
      await playing('next.mp4')
      assert.equal(danmaku.length, 2)
      assert.equal(await curve.getAttribute('d'), shape)
      await page.locator('.dan-options').click()
      await page.getByRole('dialog').getByText(/仅加载了 1\/2 个分片/).waitFor()
    }, { partialFixture: true, controls: 10 })

  await scenario('时长短暂失效、从后台及系统全屏返回、画布恢复后继续显示弹幕', ['ok.mp4'],
    async ({ page, playing }) => {
      await playing('ok.mp4')
      await page.locator('.dan-curve path').waitFor()
      const v = page.locator('.stage video').first()
      await v.evaluate(video => { video.pause(); video.currentTime = 2 })
      await page.waitForFunction(() => !document.querySelector('video').seeking)
      await v.evaluate(video => {
        Object.defineProperty(video, 'duration', { value: Infinity, configurable: true })
        video.dispatchEvent(new Event('durationchange'))
      })
      await page.keyboard.press('ArrowDown')
      assert.equal(await page.locator('.dan-curve path').count(), 1)
      assert.equal(await page.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'))
        const library = JSON.parse(localStorage.getItem('kazumi:library:' + 'a'.repeat(64) + ':0'))
        return Object.values(library.history)[0].duration
      }), 60)
      const painted = () => page.locator('canvas.barrage').evaluate(c => {
        const ctx = c.getContext('2d')
        return ctx.getImageData(0, 0, c.width, c.height).data.some(n => n > 0)
      })
      assert(await painted())
      for (const event of ['visibilitychange', 'webkitendfullscreen', 'contextrestored', 'pageshow', 'timeupdate']) {
        await page.evaluate(name => {
          const c = document.querySelector('canvas.barrage')
          c.getContext('2d').clearRect(0, 0, c.width, c.height)
          const video = document.querySelector('video')
          if (name === 'timeupdate') video.dispatchEvent(new Event('seeking'))
          const target = name === 'contextrestored' ? c : name === 'pageshow' ? window :
            name === 'visibilitychange' ? document : video
          target.dispatchEvent(new Event(name))
        }, event)
        assert(await painted(), event)
      }
    })

  await scenario('隐藏画面弹幕时仍为电影加载高能条，慢速 HLS 能返回预览',
    [[{ path: 'resume.m3u8', label: '1080P' }]], async ({ page, waitForHold, release, danmaku }) => {
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1)
      const at = await page.locator('video').evaluate(v => { v.pause(); return v.currentTime })
      await page.locator('.dan-curve path').waitFor()
      assert.deepEqual(danmaku.filter(q => q.episode).map(q => q.episode), [17003])
      assert.equal(await page.locator('.bullet-btn').getAttribute('aria-pressed'), 'false')
      await page.getByRole('button', { name: '全屏', exact: true }).click()
      await page.locator('.theater .dan-curve').waitFor()
      await page.getByRole('slider', { name: '播放进度' }).hover()
      await waitForHold()
      await page.clock.runFor(4500)
      assert.equal(await page.locator('.seek-preview small').textContent(), '加载预览中…')
      release()
      await page.locator('.seek-preview img').waitFor()
      // Seek to the final second of a different fragment without leaving the progress bar.
      const box = await page.getByRole('slider', { name: '播放进度' }).boundingBox()
      await page.mouse.move(box.x + box.width * 51.2 / 60, box.y + box.height / 2)
      await page.locator('.seek-preview img[data-time="51"]').waitFor()
      assert.equal(await page.locator('video').evaluate(v => v.currentTime), at)
    }, { movieFixture: true, danmaku: false, heatBar: true, slowPreview: true })

  await scenario('关闭自动匹配时高能条不触发弹幕请求', ['ok.mp4'], async ({ page, playing, danmaku }) => {
    await playing('ok.mp4')
    await page.getByRole('button', { name: '播放设置', exact: true }).click()
    await page.getByText(/暂无弹幕，可在弹幕设置中/).waitFor()
    assert.deepEqual(danmaku, [])
    assert.equal(await page.locator('.dan-curve').count(), 0)
  }, { danmakuAuto: false, heatBar: true })

  await scenario('跨域 HLS 悬停取帧，预览不改播放进度', ['resume.m3u8'], async ({ page }) => {
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1)
    const at = await page.locator('video').evaluate(v => { v.pause(); return v.currentTime })
    await page.getByRole('slider', { name: '播放进度' }).hover()
    await page.locator('.seek-preview img').waitFor()
    assert.equal(await page.locator('video').evaluate(v => v.currentTime), at)
  }, { danmakuFixture: false })

  await scenario('来源网页按钮随分集更新，在新标签打开且保留播放器',
    [['watch-1', 'watch-2']], async ({ page, playing }) => {
      await playing('first.mp4')
      const link = page.getByRole('link', { name: '打开来源网页', exact: true })
      assert.equal(await link.getAttribute('href'), source + '/watch-1')
      await page.locator('.chapter-list button').filter({ hasText: '第2集' }).click()
      await playing('second.mp4')
      await page.setViewportSize({ width: 320, height: 640 })
      assert.equal(await link.getAttribute('href'), source + '/watch-2')
      assert(await link.evaluate(a => {
        const box = a.getBoundingClientRect()
        return box.height >= 36 && box.left >= 0 && box.right <= innerWidth &&
          a.getClientRects().length === 1 && getComputedStyle(a).borderStyle === 'solid'
      }))
      const opened = page.waitForEvent('popup')
      await link.click()
      const tab = await opened
      await tab.waitForLoadState()
      assert.equal(tab.url(), source + '/watch-2')
      assert(await tab.evaluate(() => !window.opener && !document.referrer))
      await tab.close()
      assert(await page.locator('video').evaluate(v => v.currentSrc.endsWith('/second.mp4')))
    }, { danmakuFixture: false })

  await scenario('作品资料无响应时停止转圈，重试后忽略过期响应',
    ['ok.mp4'], async ({ page, attempts, playing, waitForHold, release }) => {
      await waitForHold()
      await page.clock.fastForward(10500)
      const error = page.locator('.stage-error')
      await error.waitFor()
      assert.match(await error.innerText(), /读取资料超时/)
      assert.equal(await page.locator('.stage-busy').count(), 0)
      await error.getByRole('button', { name: '重试' }).click()
      await playing('ok.mp4')
      release()
      await page.clock.fastForward(1000)
      assert.equal(await page.locator('.watch-crumbs').innerText(), show.title)
      assert.deepEqual(attempts, ['ok.mp4'])
    }, { holdDetail: true, danmakuFixture: false })

  await scenario('慢分集列表不会阻塞另一来源，迟到结果不覆盖已播视频',
    ['late.mp4'], async ({ page, attempts, playing, waitForHold, release }) => {
      await waitForHold()
      await page.clock.fastForward(950)
      await playing('first.mp4')
      release()
      await page.clock.fastForward(1000)
      assert.equal(attempts.includes('late.mp4'), false)
      assert.equal(await page.locator('.channel small').textContent(), '备用源')
    }, { externalFixture: true, slowChapters: true, danmakuFixture: false })

  await scenario('HLS 续播直接加载对应分片', ['resume.m3u8'], async ({ page, attempts }) => {
    await page.waitForFunction(() => {
      const video = document.querySelector('video')
      return video?.currentTime > 12.6 && !video.paused && video.videoWidth === 160
    })
    assert.deepEqual(attempts.slice(0, 2), ['resume.m3u8', 'resume3.ts'])
  }, { intro: 12.5, danmakuFixture: false })

  await scenario('HLS 分片错误不再长时间循环重试', ['broken-frag.m3u8', 'ok.mp4'],
    async ({ attempts, playing }) => {
      await playing('ok.mp4')
      assert.equal(attempts[0], 'broken-frag.m3u8')
      const errors = attempts.filter(f => f === 'broken.ts').length
      assert.ok(errors > 0 && errors <= 2)
    })

  await scenario('整轮启动有总时限，最后一次也不能一直转圈',
    ['hold1.mp4', 'hold2.mp4', 'hold3.mp4', 'unused.mp4'],
    async ({ page, attempts, waitForHold, release }) => {
      await waitForHold()
      for (const file of ['hold2.mp4', 'hold3.mp4']) {
        const requested = page.waitForRequest(source + '/' + file)
        await page.clock.fastForward(9100)
        await requested
      }
      await page.clock.fastForward(6100)
      await page.locator('.stage-error').waitFor()
      assert.equal(await page.locator('.stage-busy').count(), 0)
      assert.match(await page.locator('.stage-error').innerText(), /加载超时/)
      release()
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['hold1.mp4', 'hold2.mp4', 'hold3.mp4'])
    })

  await scenario('续季用短片名检索，严格核对季数和分集',
    [['first.mp4', 'target.mp4']], async ({ attempts, playing }) => {
      await playing('target.mp4')
      assert.deepEqual(attempts, ['target.mp4'])
    }, { route: '?ep=1', sequelFixture: true, danmakuFixture: false })

  await scenario('首选线路倒序夹有特典时，自动连播下一集正片',
    [[{ path: 'second.mp4', label: '02' }, { path: 'special.mp4', label: 'SP1' },
      { path: 'first.mp4', label: '01' }]], async ({ page, attempts, playing }) => {
      await playing('first.mp4')
      await page.locator('video').evaluate(v => v.dispatchEvent(new Event('ended')))
      await playing('second.mp4')
      assert.deepEqual(attempts, ['first.mp4', 'second.mp4'])
      await page.locator('video').evaluate(v => v.pause())
      assert.ok(await page.locator('.transport').getByRole('button', { name: '下一集' }).isDisabled())
    }, { autoNext: true, danmakuFixture: false })

  await scenario('特别篇只按明确类型和编号播放，忽略位置相同的正片和预告',
    [[{ path: 'main.mp4', label: '第2集' }, { path: 'pv.mp4', label: 'PV2' },
      { path: 'extra.mp4', label: 'SP02' }]], async ({ attempts, playing }) => {
      await playing('extra.mp4')
      assert.deepEqual(attempts, ['extra.mp4'])
    }, { route: '?ep=0&type=1&sort=2', danmakuFixture: false })

  await scenario('无需选源，按详情页指定的集号播放，跳过特典和倒序列表中的其他集',
    [[{ path: 'trailer.mp4', label: '预告' }, { path: 'other.mp4', label: '第03集' },
      { path: 'target.mp4', label: '第02集' }, { path: 'first.mp4', label: '第01集' }]],
    async ({ page, attempts, playing }) => {
      await playing('target.mp4')
      assert.deepEqual(attempts, ['target.mp4'])
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '第02集')
    }, { route: '?ep=1&type=0', danmakuFixture: false })

  await scenario('剧场版无直链时复用已有的同名源，清晰度标签可以不同',
    [[{ path: 'empty', label: 'HD高清' }]], async ({ page, attempts, playing }) => {
      await playing('movie.mp4')
      assert.equal(await page.locator('.channel small').textContent(), '备用源')
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '1080P')
      assert.equal(attempts.filter(a => a === 'alternate').length, 1)
      assert.deepEqual(attempts.filter(a => a !== 'alternate'), ['empty', 'backup', 'movie.mp4'])
    }, { externalFixture: true, movieFixture: true, danmakuFixture: false })

  await scenario('同源线路用尽后按集号跨源，下一集沿用可播放来源和原顺序',
    [['empty', 'unused'], ['other', 'wrong']], async ({ page, attempts, playing }) => {
      await playing('first.mp4')
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '01')
      await page.locator('video').evaluate(v => v.dispatchEvent(new Event('ended')))
      await playing('second.mp4')
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '02')
      assert.deepEqual(attempts.filter(a => a !== 'alternate'), ['empty', 'other', 'backup', 'first.mp4', 'second.mp4'])
      await page.locator('video').evaluate(v => v.pause())
      assert.ok(await page.locator('.transport').getByRole('button', { name: '下一集' }).isDisabled())
    }, { externalFixture: true, autoNext: true, danmakuFixture: false })

  await scenario('配音未知时等待用户确认，确认后播放同名影片',
    [[{ path: 'empty', label: 'HD日语' }, { path: 'another', label: 'HD国语' }]],
    async ({ page, attempts, playing }) => {
      const button = page.getByRole('button', { name: '尝试 备用源' })
      await button.waitFor()
      assert.match(await page.locator('.stage-error').innerText(), /未标明配音语言/)
      assert.deepEqual(attempts.filter(a => a !== 'alternate'), ['empty', 'backup'])
      await button.click()
      await playing('movie.mp4')
      assert.deepEqual(attempts.filter(a => a !== 'alternate'), ['empty', 'backup', 'movie.mp4'])
    }, { externalFixture: true, movieFixture: true, danmakuFixture: false })

  await scenario('跨源期间手动选集，迟到的备用源不覆盖选择',
    [['empty', 'chosen.mp4']], async ({ page, attempts, playing, waitForHold, release }) => {
      await waitForHold()
      await page.locator('.chapter-list').getByText('第2集').click()
      await playing('chosen.mp4')
      release()
      await page.locator('video').evaluate(v => v.pause())
      await page.clock.fastForward(20000)
      assert.deepEqual(attempts.filter(a => a !== 'alternate'), ['empty', 'hold-backup', 'chosen.mp4'])
      assert.equal(await page.locator('.stage-error').count(), 0)
    }, { externalFixture: true, waitForBackup: true, danmakuFixture: false })

  await scenario('续季切集按季内集号取弹幕，迟到的上一集和预告不混入正片',
    [[{ path: 'ok.mp4', label: '第2季 01' }, { path: 'ep2.mp4', label: 'S02E12' },
      { path: 'tail.mp4', label: '第13集 预告' }]],
    async ({ page, playing, waitForHold, release, danmaku }) => {
      await playing('ok.mp4')
      await waitForHold()
      await page.locator('.chapter-list').getByText('S02E12', { exact: true }).click()
      await playing('ep2.mp4')
      await page.getByRole('button', { name: '弹幕 2', exact: true }).waitFor()
      release()
      await page.locator('.chapter-list').getByText('第13集 预告', { exact: true }).click()
      await playing('tail.mp4')
      await page.getByRole('button', { name: '弹幕 · 未匹配', exact: true }).click()
      await page.getByText(/特典、预告或合并集/).waitFor()
      assert.deepEqual(danmaku.filter(q => q.bgm).map(q => q.number), [1, 12])
      assert.deepEqual(danmaku.filter(q => q.episode).map(q => q.episode), [1700, 1711])
    }, { seasonFixture: true })
  await scenario('两集合并时第 2 集只展示第一个视频后半段的弹幕',
    [[{ path: 'ok.mp4', label: '第2集' }]], async ({ page, playing, danmaku }) => {
      await playing('ok.mp4')
      await page.getByRole('button', { name: '弹幕 2', exact: true }).click()
      await page.getByText(/已按时长估算合并集分界/).waitFor()
      assert.deepEqual(danmaku.filter(q => q.episode).map(q => q.episode).sort(), [301, 702])
    }, { pairFixture: true, route: '?ep=1' })
  await scenario('续季从总第 12 集起编号，第二集只取合并视频的后半段弹幕',
    [[{ path: 'ok.mp4', label: 'S02E02' }]], async ({ page, playing, danmaku }) => {
      await playing('ok.mp4')
      await page.getByRole('button', { name: '弹幕 2', exact: true }).waitFor()
      assert.deepEqual(danmaku.filter(q => q.episode).map(q => q.episode).sort(), [301, 702])
    }, { pairFixture: true, pairSequel: true, route: '?ep=1' })
  await scenario('多源弹幕独立加载，单源失败和慢响应不阻塞其他来源',
    ['ok.mp4'], async ({ page, playing, waitForHold, release }) => {
      await playing('ok.mp4')
      await waitForHold()
      await page.getByRole('button', { name: '弹幕 1', exact: true }).click()
      const status = page.getByRole('dialog', { name: '弹幕' }).locator('p.hint').first()
      await status.filter({ hasText: 'Bilibili 暂不可用' }).waitFor()
      assert.match(await status.innerText(), /Gamer 1 条/)
      release()
      await status.filter({ hasText: 'Animeko 1 条' }).waitFor()
      assert.match(await status.innerText(), /Gamer 1 条/)
      await page.getByRole('button', { name: '显示设置' }).click()
      assert(await page.getByRole('checkbox', { name: 'Animeko' }).isChecked())
      assert(!(await page.getByRole('checkbox', { name: 'Bilibili' }).isChecked()))
    }, { multiFixture: true, danmakuSources: ['Gamer', '其他'] })
  await scenario('服务器：自动按集匹配在线弹幕且无本地导入入口',
    [['ok.mp4', 'ep2.mp4']], async ({ page, playing }) => {
      await playing('ok.mp4')
      assert.equal(await page.getByLabel('选择本地视频').count(), 0)
      await page.locator('.bullet-btn').evaluate((el) => el.focus())
      const first = page.waitForResponse(r => r.url().endsWith('/api/danmaku') && r.request().postDataJSON().episode === 38877)
      await page.getByRole('button', { name: /第2集/ }).first().click()
      await first
      await playing('ep2.mp4')
      assert.equal(await page.locator('.bullet-btn').getAttribute('aria-pressed'), 'true')
      await page.getByRole('button', { name: /^弹幕(?: \d+)?$/ }).click()
      assert.equal(await page.getByRole('button', { name: '在线匹配' }).getAttribute('aria-pressed'), 'true')
      assert.equal(await page.getByLabel('导入弹幕').count(), 0)
    })
  await scenario('服务器：在线源不可用时明确提示，保留播放',
    ['ok.mp4'], async ({ page, playing }) => {
      await playing('ok.mp4')
      await page.getByRole('button', { name: '弹幕 · 未启用', exact: true }).click()
      await page.getByText('服务器尚未启用在线弹幕源。').waitFor()
      assert.equal(await page.getByLabel('导入弹幕').count(), 0)
    }, { danmakuFixture: false })
  await scenario('解析失败、HTTPS 限制、原生错误、HLS 致命错误立即切换，成功即停',
    ['empty', 'empty', 'insecure', 'invalid', 'bad.mp4', 'duplicate', 'bad.m3u8', 'down.m3u8', 'ok.mp4', 'unused.mp4'],
    async ({ page, attempts, playing }) => {
      // The 5 s Playwright limit is shorter than one watchdog period.
      await playing('ok.mp4')
      assert.deepEqual(attempts, ['empty', 'insecure', 'invalid', 'bad.mp4', 'duplicate', 'bad.m3u8', 'down.m3u8', 'ok.mp4'])
      await page.getByRole('combobox', { name: '切换线路' }).click()
      assert.equal(await page.getByRole('option').nth(8).getAttribute('aria-selected'), 'true')
      assert.equal(await page.locator('.stage-error').count(), 0)
    })

  for (const held of ['hold', 'hold.mp4']) {
    await scenario(held === 'hold' ? '解析无响应后换线' : '媒体无响应后换线',
      [held, 'ok.mp4', 'unused.mp4'], async ({ page, attempts, playing, waitForHold, release }) => {
        await waitForHold()
        await page.clock.fastForward(5000)
        assert.deepEqual(attempts, [held])
        await page.clock.fastForward(16000)
        await playing('ok.mp4')
        await page.locator('video').evaluate((v) => v.pause())
        release()
        await page.clock.fastForward(25000)
        assert.deepEqual(attempts, [held, 'ok.mp4'])
      })
  }

  await scenario('暂停不换线，播放中持续卡住后保留进度', ['first.mp4', 'next.mp4', 'unused.mp4'],
    async ({ page, attempts, playing }) => {
      await playing('first.mp4')
      const video = page.locator('video')
      await video.evaluate((v) => {
        v.dispatchEvent(new Event('waiting'))
        v.pause()
      })
      await page.clock.fastForward(30000)
      assert.equal(await page.locator('.stage-busy').count(), 0)
      assert.deepEqual(attempts, ['first.mp4'])
      await video.evaluate(async (v) => {
        await v.play()
        // Freeze only the first stream's clock, while retaining real media events and decoder.
        const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
        Object.defineProperty(v, 'currentTime', {
          ...time,
          get() { return this.currentSrc.endsWith('/first.mp4') ? 6 : time.get.call(this) },
        })
        v.dispatchEvent(new Event('timeupdate'))
        v.dispatchEvent(new Event('waiting'))
      })
      await page.clock.fastForward(8500)
      await playing('next.mp4')
      assert.ok(await video.evaluate((v) => v.currentTime >= 5.9))
      assert.deepEqual(attempts, ['first.mp4', 'next.mp4'])
    })

  await scenario('关闭自动播放后等待用户操作', ['first.mp4', 'unused.mp4'],
    async ({ page, attempts }) => {
      await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1)
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['first.mp4'])
      assert.ok(await page.locator('video').evaluate((v) => v.paused))
    }, { autoplay: false })

  await scenario('浏览器拒绝自动播放时保留当前线路', ['blocked.mp4', 'unused.mp4'],
    async ({ page, attempts }) => {
      await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1)
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['blocked.mp4'])
      assert.equal(await page.locator('.stage-error, .stage-busy').count(), 0)
    })

  await scenario('全部失败后停止，仍可手动换源', ['empty', 'other', 'empty'],
    async ({ page, attempts, playing }) => {
      const failure = page.locator('.stage-error')
      await failure.waitFor()
      assert.match(await failure.innerText(), /全部.*线路.*失败/)
      await page.clock.fastForward(60000)
      assert.deepEqual(attempts, ['empty', 'other'])
      assert.ok(await failure.getByRole('button', { name: '重试' }).isEnabled())
      await failure.getByRole('button', { name: '换源' }).click()
      await page.getByRole('button', { name: '手选作品' }).click()
      await playing('manual.mp4')
      assert.deepEqual(attempts, ['empty', 'other', 'manual', 'manual.mp4'])
    })

  await scenario('最后一条线路超时后停止并显示原因', ['empty', 'hold.mp4'],
    async ({ page, attempts, waitForHold }) => {
      await waitForHold()
      await page.clock.fastForward(20000)
      const failure = page.locator('.stage-error')
      await failure.waitFor()
      assert.match(await failure.innerText(), /全部.*线路.*失败.*超时/)
      await page.clock.fastForward(60000)
      assert.deepEqual(attempts, ['empty', 'hold.mp4'])
    })

  await scenario('重试允许新一轮尝试', ['empty', 'retry'], async ({ page, attempts, playing }) => {
    await page.locator('.stage-error').getByRole('button', { name: '重试' }).click()
    await playing('ok.mp4')
    assert.equal(attempts.filter((path) => path === 'retry').length, 2)
  })

  await scenario('手动切集取消旧请求与超时，迟到结果不覆盖新集',
    [['hold', 'chosen.mp4'], ['wrong.mp4', 'unused.mp4']],
    async ({ page, attempts, playing, waitForHold, release }) => {
      await waitForHold()
      await page.locator('.chapter-list').getByText('第2集').click()
      await playing('chosen.mp4')
      await page.locator('video').evaluate((v) => v.pause())
      release()
      await page.clock.fastForward(30000)
      assert.ok(await page.locator('video').evaluate((v) => v.currentSrc.endsWith('/chosen.mp4')))
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), '第2集')
      assert.deepEqual(attempts, ['hold', 'chosen.mp4'])
    })
  await scenario('反序备用线路按原顺序连播，播完不回到上一集',
    [['first.mp4', 'empty'], [{ path: 'second.mp4', label: 'EP02' }, { path: 'wrong.mp4', label: '01' }]],
    async ({ page, attempts, playing }) => {
      const video = page.locator('video')
      await playing('first.mp4')
      await video.evaluate((v) => v.dispatchEvent(new Event('ended')))
      await playing('second.mp4')
      assert.equal(await page.locator('.chapter-list [aria-pressed=true]').innerText(), 'EP02')
      await video.evaluate((v) => v.pause())
      assert.ok(await page.locator('.transport').getByRole('button', { name: '下一集' }).isDisabled())
      await video.evaluate((v) => {
        v.dispatchEvent(new Event('ended'))
        v.dispatchEvent(new Event('error'))
      })
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['first.mp4', 'empty', 'second.mp4'])
      assert.equal(await page.locator('.stage-error').count(), 0)
    }, { autoNext: true })

  await scenario('连续错误只推进一次，旧播放器事件失效', ['first.mp4', 'ok.mp4', 'unused.mp4'],
    async ({ page, attempts, playing }) => {
      await playing('first.mp4')
      const old = await page.locator('video').elementHandle()
      await old.evaluate((v) => {
        v.dispatchEvent(new Event('error'))
        v.dispatchEvent(new Event('error'))
      })
      await playing('ok.mp4')
      await old.evaluate((v) => {
        v.dispatchEvent(new Event('waiting'))
        v.dispatchEvent(new Event('error'))
      })
      await page.locator('video').evaluate((v) => v.pause())
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['first.mp4', 'ok.mp4'])
    })

  await scenario('换线期间手选另一个来源，原来的迟到请求不再生效',
    ['empty', 'hold', 'unused.mp4'], async ({ page, attempts, playing, waitForHold, release }) => {
      await waitForHold()
      await page.locator('.channel').getByRole('button', { name: '换源' }).click()
      await page.getByRole('button', { name: '手选作品' }).click()
      await playing('manual.mp4')
      release()
      await page.locator('video').evaluate((v) => v.pause())
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['empty', 'hold', 'manual', 'manual.mp4'])
    })
  await scenario('离开播放页面后请求和计时器不再换线', ['hold', 'unused.mp4'],
    async ({ page, attempts, waitForHold, release }) => {
      await waitForHold()
      await page.evaluate(() => { location.hash = '#/open' })
      await page.locator('.stage-idle').waitFor()
      release()
      await page.clock.fastForward(30000)
      assert.deepEqual(attempts, ['hold'])
      assert.equal(await page.locator('.stage-error, .stage-busy').count(), 0)
    })
} finally {
  await browser.close()
}
