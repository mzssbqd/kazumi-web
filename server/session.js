// Loaded only by the private server build. The shared Sites and LAN clients have no account UI.
import { account as sync, bindProfile } from '../src/data/account.ts'

const logout = document.createElement('button')
logout.textContent = '退出登录'
logout.className = 'btn'
logout.type = 'button'
const account = document.createElement('div')
account.id = 'server-account'
account.append(logout)
document.body.append(account)

const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('kazumi-session') : null
function leave() {
  document.documentElement.hidden = true
  sync?.stop()
  location.replace('/login')
}
if (channel) channel.onmessage = leave

logout.onclick = async () => {
  logout.disabled = true
  try {
    const res = await fetch('/logout', {
      method: 'POST',
      redirect: 'manual',
      referrerPolicy: 'same-origin',
    })
    if (res.type !== 'opaqueredirect') throw Error('退出失败')
    channel?.postMessage('logout')
    leave()
  } catch {
    logout.disabled = false
    logout.textContent = '退出失败，重试'
  }
}

// Only the latest foreground check may make the page visible. A hidden attribute
// signals logout or account replacement and must never be undone here.
const root = document.documentElement
let validation = 0
function hide() {
  validation++
  root.style.visibility = 'hidden'
}
async function check() {
  if (document.visibilityState === 'hidden') return hide()
  if (root.hidden) return
  const current = ++validation
  try {
    const response = await fetch('/api/profile', {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Kazumi': 'web' },
      body: JSON.stringify({ op: 'identity' }),
    })
    if (current !== validation || root.hidden) return
    if (response.status === 401) return leave()
    if (!response.ok) return location.reload()
    const { scope } = await response.json()
    if (current === validation && bindProfile(scope) && document.visibilityState === 'visible')
      root.style.visibility = ''
  } catch {
    if (current === validation && !root.hidden && root.style.visibility) location.reload()
  }
}
if (document.visibilityState === 'hidden') hide()
addEventListener('pagehide', hide)
addEventListener('pageshow', (e) => {
  if (e.persisted) check()
})
document.addEventListener('visibilitychange', check)
setInterval(check, 60000)
