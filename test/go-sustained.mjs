// Exercise long-lived HLS sessions with repeat seeks, playlist refreshes,
// metadata and compressed comments. All traffic stays on the loopback fixture.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { once } from 'node:events'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fixtures, rangeHashes } from './fixtures/upstream.mjs'

// The generator hashes every video response. Keep that work off the
// origin's event loop so processing one segment cannot stall the next send.
if (!isMainThread && workerData === 'media-fixtures') {
  const { port, calls, unexpected } = await fixtures()
  parentPort.on('message', () => parentPort.postMessage({ calls, unexpected }))
  parentPort.postMessage(port)
}

export async function startOrigin() {
  const worker = new Worker(new URL(import.meta.url), { workerData: 'media-fixtures' })
  const read = async () => (await once(worker, 'message', { signal: AbortSignal.timeout(10000) }))[0]
  try {
    const port = await read()
    return {
      port, stop: () => worker.terminate(),
      stats() { worker.postMessage('stats'); return read() },
    }
  } catch (error) {
    await worker.terminate()
    throw error
  }
}

const players = 8, segments = 600, size = 256 * 1024
const headers = { 'accept-encoding': 'gzip' }
const report = '.local/go-sustained.json'

async function prepare(server) {
  return Promise.all(Array.from({ length: players }, async () => {
    const path = await server.stream('/dir/index.m3u8', true)
    const response = await server.call(path)
    assert.equal(response.status, 200)
    const playlist = response.bytes
    const urls = playlist.toString().split('\n').filter(x => x.startsWith('/media/'))
    assert.equal(urls.length, segments + 1)
    assert.equal(urls.at(-1), urls[0])
    assert.equal(new Set(urls).size, segments)
    assert(urls.every(u => u.startsWith(path.slice(0, path.lastIndexOf('/') + 1))))
    return { path, playlist, urls }
  }))
}

async function run(server, sessions, trial, { hash, percentile, rss }) {
  const times = []
  let sideRequests = 0
  const start = performance.now()
  await Promise.all(sessions.map(async ({ path, playlist, urls }, player) => {
    for (let i = 0; i < segments; i++) {
      // Rotate the byte offset to expose stale responses and lost Range headers.
      const slot = (i + player + trial) % rangeHashes.length
      const first = size * slot, end = first + size - 1
      const t = performance.now()
      const r = await server.call(urls[i], undefined, { headers: { range: 'bytes=' + first + '-' + end } })
      assert.equal(r.status, 206)
      assert.equal(r.headers['content-range'], 'bytes ' + first + '-' + end + '/2097152')
      assert.equal(r.bytes.length, size)
      assert.equal(hash(r.bytes), rangeHashes[slot])
      times.push(r.end - t)
      if ((i + player) % 30 === 0) {
        const [list, meta, comments] = await Promise.all([
          server.call(path), server.api('detail', { id: 27364 }),
          server.api('danmaku', { source: 'Bilibili', episode: 27 }, { headers }),
        ])
        for (const reply of [list, meta, comments]) assert.equal(reply.status, 200)
        assert(playlist.equals(list.bytes))
        assert.equal(JSON.parse(meta.bytes).id, 27364)
        const xml = JSON.parse(gunzipSync(comments.bytes)).xml
        assert.equal(xml.match(/<d p=/g)?.length, 1600)
        assert(!xml.includes('private'))
        sideRequests += 3
      }
    }
  }))
  const elapsedMs = performance.now() - start
  const mediaMiB = times.length * size / (1024 * 1024)
  assert.equal(times.length, players * segments)
  return {
    segments: times.length, sideRequests, elapsedMs, mediaMiB, MiBPerSec: 1000 * mediaMiB / elapsedMs,
    p50: percentile(times, .50), p95: percentile(times, .95), p99: percentile(times, .99), rssMiB: rss(server.child),
  }
}

export async function sustained(pair, metrics) {
  assert.equal(new Set(rangeHashes).size, 8)
  const rounds = Number(process.env.SOAK_ROUNDS ?? 5)
  assert(Number.isSafeInteger(rounds) && rounds > 0)
  const sessions = await Promise.all(pair.map(prepare))
  const samples = { node: [], go: [] }
  for (let i = 0; i < rounds; i++) {
    for (const j of i % 2 ? [1, 0] : [0, 1]) {
      const trial = await run(pair[j], sessions[j], i, metrics)
      samples[pair[j].kind].push(trial)
      console.log('Sustained', i + 1, pair[j].kind, metrics.format(trial.MiBPerSec), 'MiB/s',
        'P50', metrics.format(trial.p50), 'P95', metrics.format(trial.p95), 'P99', metrics.format(trial.p99), 'RSS', metrics.format(trial.rssMiB))
    }
  }
  const summarize = rows => ({
    ...Object.fromEntries(['segments', 'sideRequests', 'mediaMiB'].map(k => [k, rows.reduce((n, row) => n + row[k], 0)])),
    ...Object.fromEntries(['MiBPerSec', 'p50', 'p95', 'p99', 'rssMiB'].map(k => [k, metrics.median(rows.map(r => r[k]))])),
  })
  const node = summarize(samples.node), go = summarize(samples.go)
  const pass = go.segments === node.segments && go.sideRequests === node.sideRequests &&
    go.MiBPerSec >= node.MiBPerSec && go.p50 <= node.p50 && go.p95 <= node.p95 && go.p99 <= node.p99 &&
    go.rssMiB <= node.rssMiB
  mkdirSync('.local', { recursive: true, mode: 0o700 })
  writeFileSync(report, JSON.stringify({ timestamp: new Date(), platform: process.platform,
    arch: process.arch, cpuLayout: metrics.cpuLayout, origin: metrics.origin, rounds, players, pass, node, go, samples }, null, 2) + '\n')
  console.log('Sustained playback:', pass ? 'PASS' : 'FAIL', report)
  if (!pass) process.exitCode = 1
}
