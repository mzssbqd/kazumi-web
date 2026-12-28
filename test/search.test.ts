import { strict as assert } from 'node:assert'
import test from 'node:test'
import { index, type Show } from '../src/data/model.ts'
import { firstSearchPage, indexedRelease, indexedTitles, localReleases, searchHits, searchIntent, searchSeries, titles } from '../src/data/search.ts'

const title = '我心里危险的东西'
function item(id: number, name: string, date = '', kind = 'TV'): Show {
  return { id, title: name, original: name, date, kind, cover: '', tags: [], eps: 0 }
}
const rows = [
  item(1, '另一部作品', '2022'),
  item(515869, '剧场版 ' + title, '2026', '剧场版'),
  item(394260, title, '2023'),
  item(635266, title + ' 第三季'),
  item(441795, title + ' 第二季', '2024'),
]
test('title variants expand to the same series and prefer the requested season', () => {
  for (const q of ['我内心的糟糕念头 第2季', '我內心的糟糕念頭 S02', '僕の心のヤバイやつ(第2期)', title + ' Season 2']) {
    const intent = searchIntent(q)
    assert.equal(intent.keyword, title)
    assert.equal(intent.season, 2)
    const hits = searchHits([...rows, rows[0]], intent, 'match')
    assert.deepEqual(hits.map(r => r.show.id), [441795, 394260, 635266, 515869, 1])
    assert.deepEqual(hits.map(r => r.season), [2, 1, 3, 0, 0])
    assert.equal(hits.at(-1)?.matches, false)
  }
})
test('an alias can identify a sequel even if the release has its own subtitle', () => {
  const hits = searchHits([item(317613, '辉夜大小姐想让我告白-超级浪漫-')], searchIntent('辉夜大小姐想让我告白 第三季'), 'match')
  assert.equal(hits[0].season, 3)
})
test('numeric, ambiguous and mistyped titles do not trigger speculative rewrites', () => {
  for (const q of ['86', '自由之翼', '无关作品2', '进击的巨人 第三季 Part.2']) assert.equal(searchIntent(q).keyword, q)
  assert.equal(searchIntent('葬送的芙莉连').suggestion, '葬送的芙莉莲')
  assert.equal(searchIntent('葬送的芙莉连').keyword, '葬送的芙莉连')
  assert.equal(searchHits([item(987, '另一部作品 第二季')], searchIntent('另一'), 'match')[0].season, 0)
})
test('date sorting leaves unknown dates last and remote orders stay intact', () => {
  const query = searchIntent(title)
  for (const sort of ['heat', 'rank', 'score']) assert.deepEqual(searchHits(rows, query, sort).map(h => h.show), rows)
  assert.deepEqual(searchHits(rows, query, 'new').map(h => h.show.date), ['2026', '2024', '2023', '2022', ''])
  assert.deepEqual(searchHits(rows, query, 'old').map(h => h.show.date), ['2022', '2023', '2024', '2026', ''])
})

function series(query: string, shows: Show[]) {
  const intent = searchIntent(query)
  return searchSeries(searchHits(shows, intent, 'match'), intent)
}

test('timeline matching accepts the typed alias when results have different IDs from the name index', () => {
  const alias = '我内心的糟糕念头'
  assert.equal(searchIntent(alias).keyword, title)
  const entries = series(alias, [
    item(990060, alias, '2023'),
    item(990061, '剧场版 ' + alias + '～序曲～', '2026', '剧场版'),
    item(990062, '其他作品', '2024'),
  ])
  assert.deepEqual(entries.map(e => e.label), ['本篇', '序曲'])
})

test('a subtitled title outside the catalogue needs a numbered sequel to infer season one', () => {
  const name = '样片列车'
  const base = item(990070, name + '～返程～', '2021')
  const part = item(990071, name + '～返程～ 第2部分', '2022')
  const sequel = item(990072, name + ' 第二季 ～返程～', '2023')
  assert.deepEqual(series(name, [base, part, sequel]).map(e => e.season), [1, 0, 2])
  assert.deepEqual(series(name, [part, sequel]).map(e => e.season), [0, 2])
  assert(searchHits([base, part], searchIntent(name), 'match').every(h => !h.season))
})

test('a partial title resolves numbered sequels, with other releases on the same timeline', () => {
  const name = '擅长捉弄的高木同学'
  const shows = [
    item(347888, name + ' 剧场版', '2022-06', '剧场版'),
    item(271151, name + ' 第二季', '2019'),
    item(219200, name, '2018-01'),
    item(990001, name + ' OVA', '2018-07', 'OVA'),
    item(347887, name + ' 第三季', '2022-01'),
    item(990002, '高桥留美子剧场', '2003'),
  ]
  for (const term of ['高木同学', '高木同学 第二季', name]) {
    const found = series(term, shows)
    assert.deepEqual(found.map(e => e.season), [1, 0, 2, 3, 0])
    assert.deepEqual(found.map(e => e.label), ['第 1 季', 'OVA', '第 2 季', '第 3 季', '剧场版'])
  }
  const entries = series(title, [...rows, item(990003, title + ' 推危短篇', '2023-12', 'WEB')])
  assert.deepEqual(entries.map(e => e.label), ['第 1 季', '推危短篇', '第 2 季', '剧场版', '第 3 季'])
})

test('named arcs, split releases and prefixed titles retain their own labels without speculative seasons', () => {
  const name = 'JOJO的奇妙冒险'
  const shows = [
    item(38326, name, '1993', 'OVA'),
    item(43558, name, '2012'),
    item(99859, name + ' 总集篇', '2014-01'),
    item(85631, name + ' 星尘斗士', '2014-04'),
    item(113292, name + ' 星尘斗士 埃及篇', '2015'),
    item(332261, name + ' 石之海', '2022-01'),
    item(375913, name + ' 石之海 第2部分', '2022-10'),
    item(395782, name + ' 石之海 第3部分', '2023'),
    item(551918, '飙马野郎 ' + name + ' 第一赛段', '2026', 'WEB'),
  ]
  const entries = series('jojo', [...shows.reverse(), shows[0]])
  const arcs = entries.filter(e => !e.format)
  assert.deepEqual(arcs.map(e => e.label), ['第 1 季', '星尘斗士', '星尘斗士 埃及篇', '石之海',
    '石之海 第2部分', '石之海 第3部分', '飙马野郎 第一赛段'])
  assert.ok(arcs.slice(2).every(e => e.season === 0))
  assert.equal(entries.length, shows.length)
  assert.equal(entries[0].label, 'OVA')
  assert.equal(entries[2].label, '总集篇')
  assert.deepEqual(series('jojo 石之海', shows).map(e => e.show.id), [332261, 375913, 395782])
})

test('the title takes precedence over conflicting season aliases and recap tags', () => {
  const found = series('无职转生', [
    item(277554, '无职转生～到了异世界就拿出真本事～', '2021-01'),
    item(325585, '无职转生～到了异世界就拿出真本事～ 第2部分', '2021-10'),
    item(373247, '无职转生 第二季 ～到了异世界就拿出真本事～', '2023'),
    item(444557, '无职转生 第二季 ～到了异世界就拿出真本事～ 第2部分', '2024'),
  ])
  assert.deepEqual(found.map(e => e.season), [1, 0, 2, 2])
  assert.equal(new Set(found.map(e => e.label)).size, found.length)
  const arcs = series('鬼灭之刃', [
    item(245665, '鬼灭之刃', '2019'),
    { ...item(317002, '鬼灭之刃 那田蜘蛛山篇', '2020'), tags: ['总集篇'] },
    item(328195, '鬼灭之刃 游郭篇', '2021'),
    item(369768, '鬼灭之刃 刀匠村篇', '2023'),
  ])
  assert.deepEqual(arcs.filter(e => !e.format).map(e => e.label), ['本篇', '游郭篇', '刀匠村篇'])
  assert.ok(arcs.every(e => !e.season))
})

test('unrelated keyword hits stay outside the series, even when they have sequels', () => {
  const unrelated = ['死神少爷与黑女仆', '死神少爷与黑女仆 第二季', '死神少年'].map((s, i) => item(990010 + i, s))
  assert.deepEqual(series('死神', [...unrelated, item(990020, '死神'), item(990021, '死神 千年血战篇')])
    .map(e => e.show.id), [990020, 990021])
  assert.deepEqual(series('少女', ['少女革命', '少女革命 第二季', '少女们向荒野进发', '少女与战车']
    .map((s, i) => item(990030 + i, s))), [])
  assert.deepEqual(series('', rows), [])
})

test('movie-only results keep their subtitles and distinct adaptations keep their dates', () => {
  const movies = ['大雄的恐龙', '大雄的宇宙开拓史', '大雄的大魔境']
  assert.deepEqual(series('哆啦A梦', movies.map((s, i) =>
    item(990040 + i, '哆啦A梦：' + s, String(1980 + i), '剧场版'))).map(e => e.label), movies)
  const name = '吹响吧！上低音号'
  const entries = series(name, [
    item(990050, name, '2015'),
    item(990051, '剧场版 ' + name + '～想要传达的旋律～', '2017', '剧场版'),
    item(990052, '剧场版 ' + name + '～誓言的终章～', '2019', '剧场版'),
  ])
  assert.deepEqual(entries.map(e => e.label), ['本篇', '想要传达的旋律', '誓言的终章'])
  assert.deepEqual(entries.map(e => e.show.date), ['2015', '2017', '2019'])
})

test('a slow expanded title can be replaced by the original term without losing later pages', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const term = 'ジョジョの奇妙な冒険'
  const intent = searchIntent(term)
  assert.equal(intent.id, 43558)
  const seen: string[] = []
  const signal = new AbortController().signal
  const result = firstSearchPage(term, intent, signal, async (q, pending) => {
    seen.push(q)
    if (q === intent.keyword) return new Promise((_, reject) =>
      pending.addEventListener('abort', () => reject(Error('cancelled'))))
    return { total: 28, items: [item(43558, 'JOJO的奇妙冒险'), item(235128, 'JOJO的奇妙冒险 黄金之风')] }
  })
  t.mock.timers.tick(1100)
  assert.deepEqual(seen, [intent.keyword])
  t.mock.timers.tick(100)
  const { keyword, page } = await result
  assert.equal(keyword, term)
  assert.equal(page.total, 28)
  assert.equal(searchSeries(searchHits(page.items, intent, 'match'), intent).length, 2)
  assert.deepEqual(seen, [intent.keyword, term])
})

test('search retries only on a slow, failed or irrelevant expansion and preserves usable results', async () => {
  const signal = new AbortController().signal
  const term = '我内心的糟糕念头 S2'
  const intent = searchIntent(term)
  const good = { total: 2, items: [rows[1], rows[3]] }
  const other = { total: 1, items: [rows[0]] }
  for (const behavior of ['matched', 'unrelated', 'timeout', 'empty', 'both', 'rejected', 'rate', 'secondFailed']) {
    const calls: string[] = []
    const result = firstSearchPage(term, intent, signal, async q => {
      calls.push(q)
      if (behavior === 'both') throw Error('both failed')
      if (q === term) {
        if (behavior === 'secondFailed') throw Error('original failed')
        return good
      }
      if (behavior === 'timeout') throw Object.assign(Error('upstream unavailable'), { status: 502 })
      if (behavior === 'rejected') throw Object.assign(Error('not allowed'), { status: 403 })
      if (behavior === 'rate') throw Object.assign(Error('upstream 429'), { status: 502 })
      if (behavior === 'empty') return { total: 0, items: [] }
      return behavior === 'matched' ? good : other
    })
    if (['both', 'rejected', 'rate'].includes(behavior)) await assert.rejects(result)
    else assert.deepEqual((await result).page, behavior === 'secondFailed' ? other : good)
    assert.deepEqual(calls, ['matched', 'rejected', 'rate'].includes(behavior) ? [title] : [title, term])
  }
})

test('a cancelled search cannot start a second request or replace a newer result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  const term = '我内心的糟糕念头 S2'
  const seen: string[] = []
  const pending = firstSearchPage(term, searchIntent(term), controller.signal, async (q, signal) => {
    seen.push(q)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  controller.abort()
  t.mock.timers.tick(2000)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(seen, [title])
})

test('offline title links come from the local episode index, with no invented dates or season labels', () => {
  const links = indexedTitles(searchIntent('ジョジョの奇妙な冒険'))
  assert(links.some(link => link.id === 235128 && link.title.includes('黄金之风')))
  assert(links.some(link => link.id === 332261 && link.title.includes('石之海')))
  assert.equal(new Set(links.map(link => link.id)).size, links.length)
  assert.deepEqual(indexedTitles(searchIntent('不认识的关键词')), [])
})

// The public demo intentionally omits the personal shelf and its nicknames.
const classroomAliases = index.has(214272) ? ['实教'] : []

test('partial, omitted, translated and abbreviated titles keep real seasons together', () => {
  const samples: [string[], number, number][] = [
    [['欢迎来到实力', '欢迎来到实力主义', '欢迎来到实力主义的教室', ...classroomAliases, '歡迎來到實力', '实力教室'], 214272, 371546],
    [['高木同学', '擅长捉弄的高木同学'], 219200, 271151],
    [['我心里危险', '我内心的糟糕'], 394260, 441795],
    [['葬送的芙', '芙莉莲'], 400602, 515759],
    [['jojo', 'JOJO 的奇妙冒险', 'ジョジョの奇妙な冒険'], 43558, 85631],
    [['夏目友人', '夏目友人帐'], 259, 891],
    [['轻音少女'], 1424, 3774], [['一拳超人'], 127563, 193619],
    [['间谍过家家'], 329906, 411427], [['无职转生'], 277554, 373247],
    [['辉夜大小姐'], 248175, 293049], [['摇曳露营'], 207195, 262897],
    [['排球少年'], 84171, 120236], [['进击巨人', '进击的巨人'], 55770, 118335],
  ]
  for (const [queries, root, second] of samples) for (const q of queries) {
    const intent = searchIntent(q)
    const local = localReleases(intent)
    const results = series(q, local)
    assert.equal(results.find(r => r.season === 1)?.show.id, root, q)
    assert.equal(results.find(r => r.season === 2)?.show.id, second, q)
    assert.equal(results.length, new Set(results.map(e => e.show.id)).size)
    assert.ok(results.every(e => !e.format || !e.season), q)
  }
  for (const q of ['欢迎来到实力3', '欢迎来到实力 第三季', ...classroomAliases.map(q => q + '3'), '實力至上 S3', '我心里危险 第3期'])
    assert.equal(searchIntent(q).season, 3, q)
})

test('literal matches survive a missing phrase even outside the bundled catalogue', () => {
  const base = '银河通往北方的列车'
  const data = [item(991001, '银河战队'), item(991002, base, '2022'), item(991003, base + ' 第二季', '2025'),
    item(991004, '银河的列传'), item(991005, '剧场版 ' + base, '2023', '剧场版')]
  assert.deepEqual(series('银河北方', data).map(e => e.show.id), [991002, 991005, 991003])
  assert.deepEqual(series('银河列车北方', data), [])
  assert.deepEqual(series('银往北车', data), [])
  for (const term of ['欢迎来到', '教室', '少女', '高达', '从零开始', '自由之翼', '86', '不认识的片名']) {
    assert.equal(searchIntent(term).keyword, term)
    assert.equal(searchIntent(term).fragment, undefined)
  }
  for (const q of ['欢迎来到', '教室', '少女', '高达']) {
    const local = localReleases(searchIntent(q))
    assert.ok(local.length > 1)
    assert.deepEqual(series(q, local), [], q)
  }
})

test('public search recovers the full timeline, folds unrelated results and keeps the requested season', async () => {
  const base = '欢迎来到实力至上主义的教室'
  const shows = [214272, 371546, 373266, 510710, 663369].map((id, i) =>
    item(id, base + ['', ' 第二季', ' 第三季', ' 第四季', ' 第五季'][i], ['2017', '2022', '2024', '2026', ''][i]))
  const data = [item(12071, '欢迎来到宇宙SHOW', '2010', '剧场版'), ...shows, item(991040, '欢迎来到测试学校')]
  for (const term of [base, '欢迎来到实力', '欢迎来到实力主义', '欢迎来到实力主义的教室', ...classroomAliases, '欢迎来到实力3']) {
    const intent = searchIntent(term)
    const calls: string[] = []
    const result = await firstSearchPage(term, intent, AbortSignal.timeout(1500), async q => {
      calls.push(q)
      return { items: data, total: data.length }
    })
    assert.equal(intent.id, 214272, term)
    assert.deepEqual(calls, [index.get(214272)?.title ?? '欢迎来到实力至上主义教室'])
    const hits = searchHits(result.page.items, intent, 'match')
    assert.equal(hits.filter(h => h.matches).length, 5)
    assert.deepEqual(searchSeries(hits, intent).map(e => e.season), [1, 2, 3, 4, 5])
    if (intent.season) assert.equal(hits[0].show.id, 373266)
  }
})

test('a release snapshot has unique IDs, valid dates, and no fabricated scores or episode counts', () => {
  assert.ok(titles.size > 8000)
  for (const [id, names] of titles) {
    assert.ok(Number.isSafeInteger(id) && id > 0)
    assert.ok(names.length && names.every(name => !!name.trim()))
    const show = indexedRelease(id)!
    assert.equal(show.id, id)
    if (index.has(id)) continue
    assert.match(show.date, /^\d{4}-\d{2}-\d{2}$/)
    assert.ok(!Number.isNaN(Date.parse(show.date)))
    assert.ok(['TV', 'WEB', 'OVA', '剧场版'].includes(show.kind))
    assert.equal(show.score, undefined)
    assert.equal(show.eps, 0)
    assert.equal(show.cover, '')
  }
})
