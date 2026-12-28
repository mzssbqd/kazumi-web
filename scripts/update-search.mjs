// node scripts/update-search.mjs /path/to/bangumi-data/dist/data.json
// Source: https://github.com/bangumi-data/bangumi-data (CC BY 4.0).
// Retain public IDs, formats, broadcast dates and translated names only.
// Merge the existing platform aliases, without embedding any streaming URLs.
import { readFileSync, writeFileSync } from 'node:fs'
import gamer from '../server/gamer.json' with { type: 'json' }
import bilibili from '../server/bilibili.json' with { type: 'json' }
import iqiyi from '../server/iqiyi.json' with { type: 'json' }

const records = new Map()
const formats = new Map([['tv', 'TV'], ['web', 'WEB'], ['movie', '剧场版'], ['ova', 'OVA']])
const names = new Map()
for (const item of [...gamer, ...bilibili, ...iqiyi])
  names.set(item.bgm, [...new Set([...(names.get(item.bgm) ?? []), ...item.titles])])
const { items } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
for (const { title, titleTranslate, sites, type, begin, lang } of items) {
  const id = Number(sites.find(s => s.site === 'bangumi')?.id)
  const format = formats.get(type)
  if (!Number.isSafeInteger(id) || id < 1 || !format || !title) continue
  const row = records.get(id)
  const labels = [...new Set([...(names.get(id) ?? []), ...(row?.slice(3) ?? []),
    ...(titleTranslate['zh-Hans'] ?? []), title, ...(titleTranslate['zh-Hant'] ?? [])].filter(Boolean))]
  // Convert the release time to the airing region before discarding the time.
  const offset = /^zh/i.test(lang) ? 8 : 9
  const start = Date.parse(begin)
  const date = Number.isFinite(start) ? new Date(start + offset * 3600000).toISOString().slice(0, 10) : ''
  const first = [row?.[1], date].filter(Boolean).sort()[0] ?? ''
  records.set(id, [id, first, format, ...labels])
}
for (const [id, labels] of names) if (!records.has(id)) records.set(id, [id, '', '', ...labels])
if (records.size < names.size || !items.length || !records.size) throw Error('未识别到片名索引')
const rows = [...records.values()].sort((a, b) => a[1].localeCompare(b[1]) || a[0] - b[0])
writeFileSync(new URL('../src/data/releases.json', import.meta.url), '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n')
console.log(rows.length, 'titles, including', names.size, 'platform entries')
