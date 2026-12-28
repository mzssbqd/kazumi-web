// Reuse the original UI suite with the production standalone binary.
// API fixtures still live in browser.mjs. Only the Go test binary can issue
// a temporary pairing code over stdin/stdout on the loopback TLS listener.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { request } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { compile } from '../scripts/build-go.mjs'
import { runBrowserSuite } from './browser.mjs'

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return
  const exit = once(child, 'exit')
  child.kill()
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
  try { await exit } finally { clearTimeout(timer) }
}

async function start(work) {
  const program = compile(resolve('.local'))
  const binary = join(work, 'browser-test')
  execFileSync('go', ['test', '-c', '-tags=webui', '-o', binary, './backend'], { stdio: 'inherit' })
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(ok => probe.close(ok))
  const env = { HOME: work, TMPDIR: work, PATH: process.env.PATH,
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, KAZUMI_CHROMIUM: process.env.KAZUMI_CHROMIUM }
  const server = spawn(program, [], { cwd: work, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] })
  const origin = 'http://127.0.0.1:' + port
  try {
    const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(8000) })
    assert(line.toString().includes(origin))
  } catch (e) {
    await stop(server)
    throw e
  }
  const cleanup = () => server.kill()
  process.once('exit', cleanup)
  return {
    // Keep browser requests on a single origin, including streaming POSTs.
    // Only the API data is mocked. Forward the static responses and the full
    // websocket handshake to the unmodified standalone service.
    serve(req, res) {
      const upstream = request({
        host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers,
      }, reply => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.on('error', () => res.destroy())
        reply.pipe(res)
      })
      upstream.on('error', () => res.destroy())
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
    },
    upgrade(req, socket, head) {
      if (req.url !== '/together') return socket.destroy()
      const remote = connect(port, '127.0.0.1')
      remote.on('error', () => socket.destroy())
      socket.on('error', () => remote.destroy())
      remote.on('close', () => socket.destroy())
      socket.on('close', () => remote.destroy())
      const headers = Object.entries(req.headers).map(([k, v]) => k + ': ' + v)
      remote.write(['GET /together HTTP/1.1', ...headers, '', ''].join('\r\n'))
      if (head.length) remote.write(head)
      socket.pipe(remote).pipe(socket)
    },
    async close() {
      process.off('exit', cleanup)
      await stop(server)
    },
    async resolver() {
      execFileSync(binary, ['-test.run=^TestIsolatedChromium$', '-test.timeout=75s'], {
        cwd: work, env: { ...env, KAZUMI_TEST_CHROMIUM: '1' }, stdio: 'inherit',
      })
      console.log('✓ Go 动态页面解析，覆盖视频、脚本请求与跨站帧')
    },
    async pairing() {
      const child = spawn(binary, ['-test.run=^TestBrowserPairing$', '-test.timeout=90s'], {
        cwd: work, env: { ...env, KAZUMI_TEST_PAIR: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
      })
      const lines = createInterface({ input: child.stdout })
      async function read() {
        const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) })
        const m = line.match(/^(https:\/\/127\.0\.0\.1:\d+) ([0-9a-f]{16})$/)
        assert(m, 'Missing loopback pairing fixture')
        return { origin: m[1], code: m[2] }
      }
      try {
        const first = await read()
        return {
          ...first,
          async reset() {
            child.stdin.write('reset\n')
            const next = await read()
            assert.equal(next.origin, first.origin)
            assert.notEqual(next.code, first.code)
          },
          close: () => stop(child),
        }
      } catch (e) {
        await stop(child)
        throw e
      }
    },
  }
}

await runBrowserSuite(start)
