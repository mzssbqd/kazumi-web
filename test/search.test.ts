import { strict as assert } from 'node:assert'
import test from 'node:test'
import type { Show } from '../src/data/model.ts'
import { searchHits, searchIntent, searchSeries } from '../src/data/search.ts'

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
