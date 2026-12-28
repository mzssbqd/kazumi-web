import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { operations } from './operations.ts'
import { ServiceError } from './metadata.ts'

const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const day = 86400000
const invalid = () => new ServiceError('邀请已使用、已撤销或已过期，请联系邀请人重新获取。', 410)

// One memory-intensive job at a time in the small web container.
let hashing = false
async function derive(password: string, salt: string) {
  if (hashing) throw new ServiceError('正在验证其他账号，请稍后重试。', 503)
  hashing = true
  try {
    return await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 },
        (error, key) => error ? reject(error) : resolve(key)))
  } finally {
    hashing = false
  }
}

export function members(directory: string, reserved: string[]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'members.sqlite'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS members (
      name TEXT PRIMARY KEY COLLATE NOCASE, id TEXT UNIQUE NOT NULL,
      salt TEXT NOT NULL, hash BLOB NOT NULL, created INTEGER NOT NULL, source TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS controls (
      id TEXT PRIMARY KEY, note TEXT DEFAULT '', disabled INTEGER DEFAULT 0, ai INTEGER DEFAULT 1
    );
    INSERT OR IGNORE INTO controls(id) SELECT id FROM members;
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY, note TEXT, created INTEGER, expires INTEGER, ended INTEGER, recipient TEXT
    );
    INSERT OR IGNORE INTO history SELECT id,'',expires-86400000,expires,NULL,NULL FROM invites;
  `)
  const ops = operations(db, directory)
  const taken = new Set(reserved.map(name => name.toLowerCase()))
  const lookup = db.prepare('SELECT name, id, salt, hash, disabled FROM members JOIN controls USING(id) WHERE name = ?')
  const allowed = db.prepare('SELECT ai FROM members JOIN controls USING(id) WHERE name = ?')
  const invitation = db.prepare('SELECT id FROM invites WHERE digest = ? AND expires > ?')
  const existing = db.prepare('SELECT name FROM members WHERE name = ?')
  for (const name of reserved) {
    if (existing.get(name)) throw Error('网关登录名与成员账号冲突')
  }

  function check(token: unknown) {
    if (!ops.policy().registration) throw new ServiceError('管理员已暂停邀请注册。', 403)
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw invalid()
    const match = invitation.get(digest(token), Date.now())
    if (!match) throw invalid()
    return match.id
  }
  function snapshot() {
    return {
      ...ops.snapshot(),
      members: db.prepare('SELECT name, created, source, disabled, note, ai FROM members JOIN controls USING(id) ORDER BY created DESC').all(),
      history: db.prepare('SELECT * FROM history ORDER BY id DESC LIMIT 500').all(),
      invites: db.prepare('SELECT id, expires FROM invites WHERE expires > ? ORDER BY id DESC').all(Date.now()),
    }
  }
  function note(value: unknown) {
    if (typeof value !== 'string' || value.length > 80) throw new ServiceError('备注最多 80 个字')
    return value.trim()
  }
  function invite(hours: unknown = ops.policy().inviteHours, memo: unknown = '') {
    if (!ops.policy().registration) throw new ServiceError('请先开启邀请注册。', 403)
    if (typeof hours !== 'number' || ![1,6,24,72,168].includes(hours)) throw new ServiceError('请选择有效期')
    const label = note(memo)
    db.prepare('DELETE FROM invites WHERE expires <= ?').run(Date.now())
    if (Number(db.prepare('SELECT count(*) AS n FROM invites').get()!.n) >= 50)
      throw new ServiceError('已有 50 条待使用邀请，请先撤销多余的链接。')
    const token = randomBytes(32).toString('base64url')
    const now = Date.now(), expires = now + hours * day / 24
    return transaction(() => {
      const id = db.prepare('INSERT INTO invites (digest, expires) VALUES (?, ?)').run(digest(token), expires).lastInsertRowid
      db.prepare('INSERT INTO history VALUES(?,?,?,?,NULL,NULL)').run(id,label,now,expires)
      ops.audit('邀请','生成邀请','#' + id)
      return { token, id }
    })
  }
  function transaction<T>(action: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = action()
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function finish(id: unknown, recipient: string | null) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) ||
        !db.prepare('DELETE FROM invites WHERE id = ? AND expires > ?').run(id, Date.now()).changes) throw invalid()
    db.prepare('UPDATE history SET ended=?, recipient=? WHERE id=?').run(Date.now(), recipient, id)
    ops.audit('邀请',recipient ? '完成注册' : '撤销邀请','#' + id + (recipient ? ' · ' + recipient : ''))
  }
  function revoke(id: unknown) {
    transaction(() => finish(id, null))
  }
  function validateName(name: unknown): asserts name is string {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_]{3,24}$/.test(name))
      throw new ServiceError('账号请使用 3–24 位字母、数字或下划线。')
    if (taken.has(name.toLowerCase()) || existing.get(name)) throw new ServiceError('此账号不可用，请换一个。', 409)
  }
  function validatePassword(password: unknown): asserts password is string {
    if (typeof password !== 'string' || password.length < 10 || password.length > 128 ||
        !password.trim() || /[\0\r\n]/.test(password) || /[\ud800-\udfff]/u.test(password))
      throw new ServiceError('请设置 10–128 位密码，不能全为空格。')
  }
  async function create(name: unknown, password: unknown, via: { token: unknown } | 'admin') {
    if (via !== 'admin') check(via.token)
    validateName(name)
    validatePassword(password)
    const salt = randomBytes(16).toString('hex')
    const hash = await derive(password, salt)
    // Recheck expiry and revocation after yielding. Consume the invitation only on commit.
    const member = transaction(() => {
      const id = via === 'admin' ? null : check(via.token)
      if (id !== null) finish(id, name)
      const uid = randomUUID()
      db.prepare('INSERT INTO members VALUES (?,?,?,?,?,?)')
        .run(name, uid, salt, hash, Date.now(), id === null ? '直接创建' : '邀请 #' + id)
      db.prepare('INSERT INTO controls(id) VALUES(?)').run(uid)
      if (id === null) ops.audit('账号','创建账号',name)
      return { name, principal: '\0member:' + uid }
    })
    ops.count('joins')
    return member
  }
  async function manage(body: Record<string, unknown>) {
    const { op, name } = body
    if (typeof name !== 'string') throw new ServiceError('请选择成员')
    const row = lookup.get(name)
    if (!row || row.name !== name) throw new ServiceError('成员不存在或已更名，请刷新列表。',404)
    if (op === 'reset') {
      validatePassword(body.password)
      const salt = randomBytes(16).toString('hex')
      const hash = await derive(body.password, salt)
      if (!db.prepare('UPDATE members SET salt=?,hash=? WHERE id=? AND name=?').run(salt,hash,row.id,name).changes)
        throw new ServiceError('账号已更名，请刷新列表。',409)
      ops.kick(name)
      ops.audit('账号','重置密码',name)
    } else if (op === 'rename') {
      const next = body.next
      validateName(next)
      transaction(() => {
        db.prepare('UPDATE members SET name=? WHERE id=?').run(next,row.id)
        db.prepare('UPDATE access SET user=? WHERE user=?').run(next,name)
        db.prepare('UPDATE visitors SET user=? WHERE user=?').run(next,name)
        ops.audit('账号','修改登录名',name + ' → ' + next)
      })
      ops.kick(name)
    } else if (op === 'disable' || op === 'enable') {
      db.prepare('UPDATE controls SET disabled=? WHERE id=?').run(Number(op === 'disable'),row.id)
      if (op === 'disable') ops.kick(name)
      ops.audit('账号',op === 'disable' ? '停用账号' : '恢复账号',name)
    } else if (op === 'edit' && typeof body.ai === 'boolean') {
      db.prepare('UPDATE controls SET note=?,ai=? WHERE id=?').run(note(body.note),Number(body.ai),row.id)
      ops.audit('账号','更新备注和 AI 权限',name)
    } else throw new ServiceError('无效的账号操作')
  }
  async function authenticate(name: string, password: string) {
    const row = lookup.get(name)
    if (!row) return
    if (row.disabled) return false
    const ok = timingSafeEqual(await derive(password, String(row.salt)), row.hash as Uint8Array)
    const latest = lookup.get(name)
    return ok && latest && !latest.disabled && latest.salt === row.salt && latest.name === row.name ? { name: String(row.name), principal: '\0member:' + row.id } : false
  }
  return { ops, snapshot, invite, revoke, check, create, authenticate, manage,
    canAsk: (user: string) => ops.policy().ai && allowed.get(user)?.ai !== 0,
    close() { ops.close(); db.close() } }
}
export type Members = ReturnType<typeof members>
