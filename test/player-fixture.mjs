import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const app = 'https://app.example.org'
const source = 'https://video.example.org'
const show = { id: 9999999, title: '模拟作品', original: '', date: '', cover: '', tags: [], kind: 'TV', eps: 2 }
const rule = {
  name: '测试源',
  baseURL: source + '/',
  searchURL: source + '/search?q=@keyword',
  searchList: '//li',
  searchName: '//span',
  searchResult: '//a',
  chapterRoads: '//ul',
  chapterResult: '//a',
}
function clip() {
  const tmp = mkdtempSync(join(tmpdir(), 'kazumi-failover-'))
  const file = join(tmp, 'clip.mp4')
  try {
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=8:d=60',
      '-vcodec', 'libx264', '-preset', 'ultrafast', '-g', '8', '-movflags', '+faststart', file,
    ])
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-i', file, '-c', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0',
      join(tmp, 'resume.m3u8'),
    ])
    const playlist = readFileSync(join(tmp, 'resume.m3u8'), 'utf8')
    const fragments = new Map(playlist.match(/^resume\d+\.ts$/gm).map(name => [name, readFileSync(join(tmp, name))]))
    return { sample: readFileSync(file), playlist, fragments }
  } finally {
    rmSync(tmp, { recursive: true })
  }
}

export function serveMp4(route, sample, headers) {
  // A seekable MP4 needs byte ranges even when the sample fits in one response.
  const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/)
  const start = Number(range?.[1] ?? 0)
  const end = Math.min(Number(range?.[2] || sample.length - 1), sample.length - 1)
  return route.fulfill({
    status: range ? 206 : 200,
    headers: {
      ...headers,
      'Accept-Ranges': 'bytes',
      ...(range && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + sample.length }),
    },
    contentType: 'video/mp4',
    body: sample.subarray(start, end + 1),
  })
}

export { app, source, show, rule, clip }
