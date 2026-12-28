import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { join } from 'node:path'

const show = {
  id: 27364, name: '氷菓', name_cn: '冰菓', type: 2, date: '2012-04-22', eps: 22,
  rating: { score: 8.2, rank: 18, total: 2000, count: { 1: 3, 10: 5, 2: 4 } },
  tags: ['TV', '校园', '推理', '日本', '日常'].map(name => ({ name })),
  infobox: [{ key: '别名', value: [{ v: ' 冰果 ' }] }], summary: '古典部的日常推理。\n[附注]',
  platform: { type: 'TV' }, images: { large: 'https://lain.bgm.tv/cover.jpg', common: 'https://lain.bgm.tv/small.jpg' },
}
const data = [show, { ...show, id: 8, nsfw: true }, { ...show, id: 9, type: 1 }, { subject: { id: 412, name: '第二部' } }]
const video = Buffer.allocUnsafe(2 * 1024 * 1024)
for (let i = 0; i < video.length; i++) video[i] = (i * 31 + (i >> 10) + 37 * (i >> 18)) & 255
const textBody = '<html><body>' + '<a href="/page">第 1 集</a>'.repeat(1600) + '</body></html>'
const brDocument = brotliCompressSync(textBody)
const zstdDocument = zstdCompressSync(textBody)
const layeredDocument = brotliCompressSync(gzipSync(textBody))
const index = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="../key"', '#EXT-X-MAP:URI="init.m4s"',
  '#EXT-X-CUE-OUT:20', 'ad.ts', '#EXT-X-CUE-IN', ...Array.from({ length: 600 }, (_, i) =>
    '#EXTINF:2,\r\nchunks/' + i + '.ts?chunk=' + i), 'chunks/0.ts?chunk=0', '#EXT-X-ENDLIST', ''].join('\r\n')
const xml = '<i><chatid>27</chatid>' + Array.from({ length: 1600 }, (_, i) =>
  '<d p="' + i + ',1,25,16777215,123,0,private,789">测试弹幕' + i + '</d>').join('') + '</i>'
const gamer = JSON.stringify({ data: { danmu: Array.from({ length: 1200 }, (_, i) => ({
  userid: 'private', text: '第' + i + '条', time: i * 15, position: i % 3, color: '#ffee00',
})) } })
const animeko = JSON.stringify({ danmakuList: Array.from({ length: 1200 }, (_, i) => ({
  senderId: 'private', danmakuInfo: { playTime: i * 1750, color: -1, text: '第' + i + '条', location: 'TOP' },
})) })
const parts = Array.from({ length: 5 }, (_, n) => deflateSync('<danmu><code>A00000</code>' +
  Array.from({ length: 250 }, (_, i) => '<bulletInfo><uid>private</uid><content>A&amp;B</content><showTime>' +
    (i + 300 * n) + '</showTime><color>ff0000</color></bulletInfo>').join('') + '</danmu>'))
export const videoHash = createHash('sha256').update(video).digest('hex')
export const rangeHashes = Array.from({ length: 8 }, (_, i) =>
  createHash('sha256').update(video.subarray(i * 262144, (i + 1) * 262144)).digest('hex'))
export async function fixtures(serveVideo) {
  const unexpected = []
  const calls = new Map()
  const sequences = new Map()
  const upstream = createServer(async (req, res) => {
    const target = req.headers['x-fixture-host']
    const u = new URL(req.url, 'https://' + target)
    const path = u.pathname
    const key = target + path
    calls.set(key, (calls.get(key) ?? 0) + 1)
    const reply = (type, data, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(data), ...headers })
      res.end(data)
    }
    const json = (object, status, headers) => reply('application/json', JSON.stringify(object), status, headers)
    if (req.headers.cookie || (req.headers.authorization && !['api.bgm.tv', 'dav.example.org'].includes(target))) {
      unexpected.push('private header: ' + key)
      return json({}, 403)
    }
    if (target === 'media.example.org' || target === 'other.example.org') {
      if (serveVideo?.(req, res, path)) return
      if (path.startsWith('/drop-once/')) {
        if (calls.get(key) === 1) return res.destroy()
        return reply('video/mp4', video)
      }
      if (path === '/mixed-source') return json({}, 302, { location: '/dir/chunks/episode 1/a%2Fb!().ts' })
      if (path === '/jump') return json({}, 302, { location: '/dir/index.m3u8' })
      if (path === '/cross') return json({}, 302, { location: 'https://other.example.org/headers' })
      if (path === '/bad-location') return json({}, 302, { location: 'http://127.0.0.1/private' })
      if (path === '/loop') return json({}, 302, { location: '/loop' })
      if (path === '/deny') return json({}, 403)
      if (path === '/headers') return json({ accept: req.headers['x-client'] ?? '', ref: req.headers.referer ?? '',
        spoof: req.headers['x-forwarded-for'] ?? '', body: await text(req), method: req.method })
      if (path === '/document') return reply('text/html; charset=utf-8', textBody)
      if (path === '/dynamic') return reply('text/html', '<body><script>setTimeout(()=>{const m=document.createElement("video");m.src="/clip.mp4";document.body.append(m)},40)</script></body>')
      if (path === '/br') return reply('text/html', brDocument, 200, { 'content-encoding': 'br' })
      if (path === '/zstd') return reply('text/html', zstdDocument, 200, { 'content-encoding': 'zstd' })
      if (path === '/layered') return reply('text/html', layeredDocument, 200, { 'content-encoding': 'gzip, br' })
      if (path === '/gz') return reply('text/html', gzipSync(textBody), 200, { 'content-encoding': 'gzip' })
      if (path === '/dir/live.m3u8') {
        const who = u.searchParams.get('client')
        const seq = (sequences.get(who) ?? 0) + 1
        sequences.set(who, seq)
        return reply('application/vnd.apple.mpegurl', index.replace('#EXTM3U', '#EXTM3U\r\n#EXT-X-MEDIA-SEQUENCE:' + seq))
      }
      if (path === '/dir/index.m3u8') return reply('application/vnd.apple.mpegurl', index)
      if (path === '/bad.m3u8') return reply('application/x-mpegurl', '#EXTM3U\nhttp://evil.local/secret')
      if (path === '/not.m3u8') return reply('application/x-mpegurl', 'not a list')
      if (path === '/clip.mp4' || path.startsWith('/dir/chunks/')) {
        const m = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/)
        const headers = { 'accept-ranges': 'bytes' }
        if (m) headers['content-range'] = 'bytes ' + m[1] + '-' + m[2] + '/' + video.length
        return reply('video/mp4', m ? video.subarray(Number(m[1]), Number(m[2]) + 1) : video, m ? 206 : 200, headers)
      }
    }
    if (target === 'api.trace.moe') return json({ result: [{ anilist: 1 }], size: (await text(req)).length })
    if (target === 'api.github.com') return json({ tag_name: 'test-v1', html_url: 'https://example.org/release' })
    if (target === 'raw.githubusercontent.com' || target === 'raw.gitcode.com') return json({ path })
    if (target === 'rhilip.github.io') return json([])
    if (target === 'api.dandanplay.net') {
      const expected = createHash('sha256').update('fixture' + req.headers['x-timestamp'] + path + 'fixture-secret').digest('base64')
      return json({ path, query: u.search }, req.headers['x-signature'] === expected && req.headers['x-appid'] === 'fixture' ? 200 : 401)
    }
    if (target === 'api.bgm.tv' || target === 'next.bgm.tv' || target === 'api.kazumi.fyi') {
      if (path === '/v0/me') return json({ username: 'demo', nickname: '测试' })
      if (path.includes('/users/')) {
        if (req.headers.authorization !== 'Bearer fixture') return json({}, 401)
        return req.method === 'POST' ? json(JSON.parse(await text(req))) : json({
          total: 1, data: [{ subject: show, type: 2, rate: 8, updated_at: '2025-01-01T00:00:00Z' }],
        })
      }
      if (path.endsWith('/search/subjects')) {
        const body = JSON.parse(await text(req))
        if (body.keyword === 'limited') return json({}, 429)
        return json({ data: body.keyword ? [{ ...show, name_cn: body.keyword }, ...data.slice(1)] : [show], total: 2 })
      }
      if (path.includes('/calendar')) return json({ 1: data, 7: [show] })
      if (path.includes('/popular/') || path.includes('/trending/')) return json({ data })
      if (path === '/v0/episodes') {
        const id = Number(u.searchParams.get('subject_id'))
        return json({ total: 1155, data: [{ id: 1630, subject_id: id, type: 0, ep: 2, sort: 102,
          name: '续篇', duration_seconds: 1200 }, { id: 11, subject_id: id + 1, type: 0, sort: 1 }] })
      }
      if (path.endsWith('/subjects')) return json([{ ...show, relation: '续集' }, data[1]])
      if (/^\/v0\/subjects\/\d+$/.test(path)) return json(show)
      return json({ path, query: u.search })
    }
    if (target === 'api.bilibili.com') {
      if (path.includes('/review/')) return json({ code: 0, result: { media: { season_id: 46089 } } })
      if (path.includes('/web-interface/')) return json({ code: 0, data: {
        bvid: 'BV1DJdfY8Er5', title: '阿松 1-2季', pages: [{ part: '阿松 S1E01', cid: 29435428984 }, { part: '阿松 S2E01', cid: 22 }],
      } })
      return json({ code: 0, result: { media_id: 21087073, season_id: 46089, episodes: [
        { section_type: 0, title: '1', cid: 100, duration: 1200000 }, { section_type: 1, title: '8', cid: 200 },
        { section_type: 0, title: '8', cid: 300 }, { section_type: 0, title: 'SP', cid: 400 },
      ] } })
    }
    if (target === 'comment.bilibili.com') {
      const id = path.match(/^\/(8\d{7})\.xml$/)?.[1]
      return reply('application/xml', id ? xml.replace('<chatid>27</chatid>', '<chatid>' + id + '</chatid>') : xml)
    }
    if (target === 'api.gamer.com.tw' && path.endsWith('video.php')) return json({ data: {
      video: { videoSn: 17981 }, anime: { acgSn: 78260, episodes: { 0: [{ episode: 2, videoSn: 17981 }, { episode: 3.5, videoSn: 11 }] } },
    } })
    if (target === 'api.gamer.com.tw') return reply('application/json', gamer)
    if (target === 'api.animeko.org') return reply('application/json', animeko)
    if (target === 'pcw-api.iq.com') return json({ code: '0', data: 202861101 })
    if (target === 'pcw-api.iqiyi.com') {
      if (path.includes('baseinfo')) {
        const id = path.match(/\/(8\d{7})$/)?.[1]
        return json({ code: 'A00000', data: { tvId: id ? Number(id) : 385274600, durationSec: 1500 } })
      }
      return json({ code: 'A00000', data: { albumId: '202861101', total: 1181, epsodelist: [
        { tvId: 385445500, order: 101, contentType: 1, effective: true, name: '第101集' },
        { tvId: 385445501, order: 102, contentType: 2, effective: true, name: '第102集' },
      ] } })
    }
    if (target === 'cmts.iqiyi.com') return reply('application/octet-stream', parts[Number(path.match(/_(\d+)\.z$/)[1]) - 1])
    if (target === 'dav.example.org') {
      if (req.headers.authorization !== 'Basic ' + Buffer.from('demo:fixture').toString('base64')) return json({}, 401)
      if (path.includes('/redirect/')) return json({}, 302, { location: 'https://other.example.org/' })
      if (path.includes('/missing/')) return json({}, 404)
      if (req.method === 'PUT') {
        if (req.headers['if-match'] === '"old"') return json({}, 412)
        if (!req.headers['if-match'] && req.headers['if-none-match'] !== '*') return json({}, 409)
        await text(req)
        return json({}, 201)
      }
      if (req.method === 'PROPFIND') return reply('application/xml', '<d:multistatus/>', 207)
      if (path.endsWith('jsonl')) return reply('text/plain', '{"entry":1}\n')
      return json({ items: [], path }, 200, { etag: path.includes('/weak/') ? 'W/"weak"' : '"current"' })
    }
    unexpected.push('unknown upstream: ' + key)
    json({}, 404)
  })
  await once(upstream.listen(0, '127.0.0.1'), 'listening')
  return { upstream, calls, unexpected, port: upstream.address().port }
}

export async function privateFixtures(dir) {
  const verify = createServer((req, res) => {
    const auth = Buffer.from((req.headers.authorization ?? '').slice(6), 'base64').toString()
    res.writeHead(/^(?:demo|other|bench[0-9]+):fixture$/.test(auth) ? 204 : 401).end()
  })
  const ask = createServer(async (req, res) => {
    if (req.headers.cookie || req.headers.authorization !== 'Bearer fixture-key' ||
      req.headers['x-ai-base'] !== 'https://models.example.org/v1' || req.headers['x-ai-model'] !== 'provider%2Fdemo')
      return res.writeHead(403).end('{}')
    const body = JSON.parse(await text(req))
    if (req.url === '/test') return res.end('{"elapsed":12}')
    if (req.headers.accept === 'text/event-stream' && body.timeline) {
      res.setHeader('content-type', 'text/event-stream')
      res.write('data: {"answer":{"items":[]}}\n\n')
      return setImmediate(() => res.end('data: {"done":true}\n\n'))
    }
    res.end(JSON.stringify({ reply: '测试成功', items: [], input: body }))
  })
  await Promise.all([once(verify.listen(join(dir, 'verify.sock')), 'listening'), once(ask.listen(join(dir, 'ask.sock')), 'listening')])
  return [verify, ask]
}
