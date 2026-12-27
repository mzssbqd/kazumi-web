import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, rmSync, type Stats } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'

test('a server build made with a private umask works across UIDs and ships all profile scenes', (t) => {
  const site = resolve(import.meta.dirname, '..')
  // Keep the restrictive umask in a child process, independent of other tests.
  const log = execFileSync(process.execPath, ['--input-type=module', '-e',
    "process.umask(0o077); await import('./scripts/build-server.mjs')",
  ], { cwd: site, encoding: 'utf8', stdio: 'pipe' })
  const root = log.match(/^Server build: (.+)$/m)?.[1]
  assert(root && dirname(root) === join(site, '.local') && /^server-[a-zA-Z0-9]{6}$/.test(basename(root)))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  if (process.platform !== 'win32') {
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    for (const file of ['', ...files]) {
      const info: Stats = lstatSync(join(root, file))
      assert(info.isFile() || info.isDirectory(), file)
      assert.equal(info.mode & 0o777, info.isDirectory() ? 0o755 : 0o644, file || 'release root')
    }
  }
  const assets = join(root, 'dist/assets')
  for (const layout of ['coast', 'night', 'journal']) {
    const name = 'profile-' + layout
    const matches = readdirSync(assets).filter(f => f.startsWith(name + '-') && f.endsWith('.webp'))
    assert.equal(matches.length, 1, name)
    const original = readFileSync(join(site, 'src/ui', name + '.webp'))
    assert(readFileSync(join(assets, matches[0])).equals(original), name)
  }
})
