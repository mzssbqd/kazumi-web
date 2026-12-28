const form = document.forms[0]
const username = document.getElementById('username')
const field = document.getElementById('password')
const submit = form.querySelector('[type=submit]')
const alertBox = form.querySelector('[role=alert]')
const reveal = document.getElementById('reveal')
const token = location.hash.slice(1)
history.replaceState(null, '', '/login?join')
// Opening another invitation in this tab can be a same-document navigation.
addEventListener('hashchange', () => {
  if (location.hash) location.reload()
})
reveal.hidden = false
function visibility(show) {
  field.type = show ? 'text' : 'password'
  reveal.setAttribute('aria-pressed', String(show))
  reveal.setAttribute('aria-label', show ? '隐藏密码' : '显示密码')
}
reveal.onclick = () => visibility(field.type === 'password')
addEventListener('pagehide', () => { visibility(false); field.value = '' })

function label(text) {
  submit.querySelector('span').textContent = text
}
async function send(op) {
  submit.disabled = true
  label(op === 'check' ? '正在核验邀请…' : '正在注册…')
  alertBox.textContent = ''
  try {
    const response = await fetch('/login?join', {
      method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Kazumi': 'web' },
      body: JSON.stringify(op === 'check' ? { op, token } : { op, token, name: username.value, password: field.value }),
      signal: AbortSignal.timeout(15000),
    })
    const data = await response.json()
    if (response.status === 410 || response.status === 409 && op === 'check') {
      alertBox.textContent = data.error
      label('返回登录')
      submit.disabled = false
      username.disabled = field.disabled = reveal.disabled = true
      form.onsubmit = e => { e.preventDefault(); location.replace('/login') }
      return
    }
    if (!response.ok) throw Error(data.error || '注册暂不可用。')
    if (op === 'join') {
      label('注册成功，正在进入…')
      location.replace('/')
      return
    }
  } catch (error) {
    alertBox.textContent = error.name === 'Error' ? error.message : '连接失败，请检查网络后重试。'
  }
  submit.disabled = false
  label('注册并登录')
}
form.onsubmit = e => {
  e.preventDefault()
  visibility(false)
  if (!submit.disabled) void send('join')
}
void send('check')
