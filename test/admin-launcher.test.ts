import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const launcher = new URL('../scripts/admin.mjs', import.meta.url)
test('admin launcher validates SSH destinations and creates local-only forwards on all desktops', async () => {
  const { config, opener } = await import(launcher.href)
  const opts = config(['--host','alice@media.example.org','--dir','/srv/test/','--port','29000','--ssh-port','2222','--check'])
  assert.ok(opts.check)
  assert.deepEqual(opts.ssh.slice(-6,-1), ['-p','2222','-L','127.0.0.1:29000:/srv/test/accounts.sock','alice@media.example.org'])
  assert.ok(opts.ssh.includes('StrictHostKeyChecking=yes'))
  const url = 'http://127.0.0.1:29000/'
  for (const [platform, bin] of [['darwin','open'],['win32','rundll32.exe'],['linux','xdg-open']]) {
    assert.equal(opener(url,platform)[0],bin)
    assert.equal(opener(url,platform).at(-1),url)
  }
  for (const arg of ['--dir=/srv/x;echo','--dir=/srv/../etc','--port=0','--port=65536','--ssh-port=0'])
    assert.throws(() => config(['--host','example',arg]))
  for (const host of ['-oProxyCommand=x','a b','a@b;id','a@b@c']) assert.throws(() => config(['--host='+host]))
  assert.match(execFileSync(process.execPath,[fileURLToPath(launcher),'--help'],{encoding:'utf8'}),/--host/)
})
