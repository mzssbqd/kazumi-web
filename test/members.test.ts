import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { listenAdmin } from '../server/admin.ts'
import { members } from '../server/members.ts'
import { loginServer } from '../server/login.ts'

const origin = 'https://player.example.org'
const local = 'http://127.0.0.1:25775'
const password = 'test-only: 成员密码'
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'kzm-'))
  const store = members(dir, ['owner', 'retired'])
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, dir }
}

test('invitations expire, remain usable on validation failure and are consumed with one member only', async t => {
  const { store, dir } = fixture(t)
  const invite = store.invite()
  for (const name of ['OWNER', 'Retired', 'x', 'a b', 'abc:', '汉字测试'])
    await assert.rejects(store.create(name, password, invite))
  await assert.rejects(store.create('peer', 'weak', invite))
  const results = await Promise.allSettled(['peer1', 'peer2'].map(name => store.create(name, password, invite)))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.throws(() => store.check(invite.token))
  const second = store.invite()
  const pending = store.create('peer3', password, second)
  store.revoke(second.id)
  await assert.rejects(pending, { status: 410 })
  const third = store.invite()
  const later = Date.now() + 86400001
  t.mock.method(Date, 'now', () => later)
  assert.throws(() => store.check(third.token), { status: 410 })
  const db = readFileSync(join(dir, 'members.sqlite'))
  assert.ok(!db.includes(third.token) && !db.includes(password))
  const reopened = members(dir, ['owner'])
  try {
    assert.equal(reopened.snapshot().members.length, 1)
    assert.equal(reopened.snapshot().invites.length, 0)
    assert.equal(await reopened.authenticate('peer1', 'incorrect'), false)
    assert.ok(await reopened.authenticate('PEER1', password))
  } finally {
    reopened.close()
  }
})

test('SSH tickets gate management, public registration cannot create an admin or reuse a member profile', async t => {
  const { store, dir } = fixture(t)
  const admin = listenAdmin(dir, origin, store)
  const login = loginServer(origin, join(dir, 'unused'), dir, 'retired:owner', store).listen(join(dir, 'login.sock'))
  t.after(() => { admin.close(); login.close() })
  await Promise.all([once(admin, 'listening'), once(login, 'listening')])
  async function send(path: string, data: object | string, headers: Record<string, string | undefined> = {}, site = local) {
    const req = request({
      socketPath: join(dir, site === local ? 'accounts.sock' : 'login.sock'), path, method: 'POST',
      headers: {
        host: new URL(site).host, origin: site, 'x-kazumi': 'web', 'x-forwarded-proto': 'https',
        'content-type': typeof data === 'string' ? 'application/x-www-form-urlencoded' : 'application/json', ...headers,
      },
    })
    const response = once(req, 'response')
    req.end(typeof data === 'string' ? data : JSON.stringify(data))
    const [res] = await response as [IncomingMessage]
    const content = await text(res)
    return { status: res.statusCode, data: content && JSON.parse(content), cookie: res.headers['set-cookie']?.[0].split(';')[0] || '' }
  }
  const enter = { op: 'enter', ticket: readFileSync(join(dir, 'ticket'), 'utf8') }
  for (const headers of [{ origin }, { host: 'other.test' }, { 'sec-fetch-site': 'cross-site' }])
    assert.equal((await send('/manage', enter, headers)).status, 403)
  assert.equal((await send('/manage', { op: 'list' })).status, 401)
  for (const host of ['localhost:25775','127.0.0.1:80','127.0.0.1:65536','127.0.0.1:29000'])
    assert.equal((await send('/manage',enter,{host})).status,403)
  const session = (await send('/manage', enter, {host:'127.0.0.1:29000',origin:'http://127.0.0.1:29000'})).data.session
  assert.equal((await send('/manage', enter)).status, 401)
  const manage = (body: object) => send('/manage', body, { 'x-admin-session': session })
  const first = await manage({ op: 'create', name: 'alice', password })
  assert.equal(first.data.members[0].name, 'alice')
  assert.ok(!JSON.stringify(first.data).includes('hash'))
  const invite = await manage({ op: 'invite' })
  const token = new URL(invite.data.link).hash.slice(1)
  const joinPath = '/login?join'
  const signup = { op: 'join', token, name: 'bob', password }
  assert.equal((await send(joinPath, { ...signup, token: '' }, {}, origin)).status, 410)
  assert.equal((await send(joinPath, signup, { origin: local }, origin)).status, 403)
  assert.equal((await send(joinPath, { ...signup, name: 'ALICE' }, {}, origin)).status, 409)
  const { cookie } = await send(joinPath, signup, {}, origin)
  assert.ok(cookie)
  assert.equal((await send(joinPath, signup, {}, origin)).status, 410)
  assert.equal((await send('/manage', { op: 'invite' }, { cookie }, origin)).status, 404)
  assert.equal((await send('/manage', { op: 'invite' }, { cookie })).status, 401)
  const profile = (cookie: string) => send('/api/profile', { op: 'read' }, { cookie }, origin)
  const bob = (await profile(cookie)).data
  assert.equal(bob.activity,true)
  const signIn = async (username: string) => (await send('/login', new URLSearchParams({ username, password }).toString(), {}, origin)).cookie
  assert.equal((await profile(await signIn('BOB'))).data.scope, bob.scope)
  const alice = await signIn('alice')
  assert.notEqual((await profile(alice)).data.scope, bob.scope)
  assert.equal((await send('/api/profile', { op: 'read', scope: bob.scope }, { cookie: alice }, origin)).status, 403)
  const list = (await manage({op:'list'})).data
  const active = list.sessions.find((s: { user: string }) => s.user === 'alice')
  assert.ok(active && !('principal' in active))
  assert.equal((await send('/login?activity',{event:'play'},{cookie:alice},origin)).status,204)
  const playing = (await manage({op:'list'})).data
  assert.equal(playing.playing,1)
  assert.equal(playing.days.at(-1).plays,1)
  assert.equal((await manage({op:'kick',name:'bob',id:active.id})).status,409)
  assert.equal((await profile(alice)).status,200)
  assert.equal((await manage({op:'kick',name:'alice',id:active.id})).status,200)
  assert.equal((await profile(alice)).status,401)
  assert.equal((await profile(cookie)).status,200)
  await manage({op:'edit',name:'bob',ai:false,note:'private'})
  assert.equal((await send('/api/ask',{op:'status'},{cookie},origin)).status,403)
  assert.equal((await manage({op:'disable',name:'owner'})).status,404)
  await manage({op:'disable',name:'bob'})
  assert.equal((await profile(cookie)).status,401)
  assert.equal(await signIn('bob'),'')
  assert.equal((await manage({op:'exit'})).status,200)
  assert.equal((await manage({op:'list'})).status,401)
})

test('member controls invalidate credentials and devices but preserve profile identity across renames', async t => {
  const { store } = fixture(t)
  const first = await store.create('guest',password,'admin')
  const { ops } = store
  ops.open('a','guest','iPhone',first.principal)
  ops.open('b','guest','Windows',first.principal)
  const snapshot = store.snapshot()
  assert.equal(snapshot.sessions.length,2)
  assert.equal(snapshot.days.at(-1)?.users,1)
  assert.equal(ops.kick('guest',snapshot.sessions[0].id),1)
  assert.equal(ops.sessions.has('b'),true)
  await store.manage({op:'edit',name:'guest',note:'school',ai:false})
  assert.equal(store.canAsk('guest'),false)
  const attempt = store.authenticate('guest',password)
  await store.manage({op:'disable',name:'guest'})
  assert.equal(await attempt,false)
  assert.equal(ops.sessions.size,0)
  assert.equal(await store.authenticate('guest',password),false)
  await store.manage({op:'enable',name:'guest'})
  ops.open('c','guest','Macintosh',first.principal)
  await store.manage({op:'reset',name:'guest',password:password+'2'})
  assert.equal(ops.sessions.size,0)
  assert.equal(await store.authenticate('guest',password),false)
  await assert.rejects(store.manage({op:'rename',name:'guest',next:'owner'}))
  await assert.rejects(store.manage({op:'disable',name:'owner'}))
  await store.manage({op:'rename',name:'guest',next:'student'})
  assert.deepEqual(await store.authenticate('student',password+'2'),{...first,name:'student'})
  assert.equal(store.canAsk('student'),false)
  assert.equal(await store.authenticate('guest',password),undefined)
  assert.equal(store.snapshot().members[0].note,'school')
  assert.ok(!JSON.stringify(store.snapshot()).includes(password))
})

test('policy survives restart and controls enrollment, invitation lifetime and session limits', async t => {
  const { store, dir } = fixture(t)
  const { ops } = store
  const policy = { ...ops.policy(), ai:false, devices:1, hours:6, inviteHours:1, relay:false, announcement:'测试' }
  ops.configure(policy)
  const link=store.invite(undefined,'同学')
  const history=store.snapshot().history[0]
  assert.equal(Number(history.expires)-Number(history.created),3600000)
  ops.configure({...policy,registration:false})
  await assert.rejects(store.create('guest',password,link),{status:403})
  assert.throws(()=>store.invite())
  assert.throws(()=>ops.configure({...policy,hours:-1}))
  ops.configure(policy)
  const member=await store.create('guest',password,link)
  assert.equal(store.snapshot().history[0].recipient,'guest')
  ops.open('1','guest','iPad',member.principal)
  ops.open('2','guest','Android',member.principal)
  assert.equal(ops.sessions.size,1)
  const current = ops.sessions.get('2')!
  assert.equal(current.expires-current.started,6*3600000)
  ops.visit(current,true)
  ops.count('plays')
  ops.count('relay',1234)
  const view=store.snapshot()
  assert.ok(!JSON.stringify(view).includes(link.token))
  assert.equal(view.days.length,30)
  const other=members(dir,['owner','retired'])
  try {
    assert.deepEqual(other.ops.policy(),policy)
    assert.equal(other.canAsk('owner'),false)
    const latest=other.snapshot().days.at(-1) as Record<string, unknown>
    assert.deepEqual([latest.views,latest.logins,latest.plays,latest.relay,latest.users],[1,2,1,1234,1])
  } finally {other.close()}
})
