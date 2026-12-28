// Preserve the shipping handlers. Redirect only the test process's upstream
// transport to an isolated HTTP fixture. No production endpoint accepts this switch.
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { join } from 'node:path'
const port = Number(process.env.PARITY_PORT)
const dir = process.env.PARITY_DIR
if (!dir || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Missing round-trip fixture')
const undici = createRequire(import.meta.url)('undici')
const wrap = send => async (input, options = {}) => {
  const u = new URL(input)
  const { dispatcher, ...init } = options
  const headers = new Headers(init.headers)
  headers.set('x-fixture-host', u.host)
  const response = await send('http://127.0.0.1:' + port + u.pathname + u.search, { ...init, headers })
  Object.defineProperty(response, 'url', { value: u.href })
  return response
}
globalThis.fetch = wrap(globalThis.fetch)
undici.fetch = wrap(undici.fetch)
process.env.KAZUMI_HTTP_PROXY = 'http://127.0.0.1:' + port
if (process.env.PARITY_SIGNED === '1') {
  process.env.DANDANAPI_APPID = 'fixture'
  process.env.DANDANAPI_KEY = 'fixture-secret'
}
const { makeServer } = await import('../../server/index.ts')
const { loginServer } = await import('../../server/login.ts')
const origin = 'https://player.example.org'
const store = process.env.PARITY_ADMIN === '1'
  ? (await import('../../server/members.ts')).members(join(dir, 'accounts'), ['demo', 'other'])
  : undefined
const web = makeServer({ origin, ops: store?.ops })
const local = makeServer()
const login = loginServer(origin, join(dir, 'verify.sock'), dir, '', store)
await Promise.all([once(web.listen(0, '127.0.0.1'), 'listening'), once(local.listen(0, '127.0.0.1'), 'listening'),
  once(login.listen(join(dir, 'login.sock')), 'listening')])
console.log('ready', web.address().port, local.address().port)
process.stdin.resume()
process.stdin.on('end', () => {
  for (const s of [web, local, login]) {
    s.closeAllConnections()
    s.close()
  }
  store?.close()
})
