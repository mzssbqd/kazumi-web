// Start a foreground tunnel with the system OpenSSH client. No credentials on disk.
import { spawn } from 'node:child_process'
import { get } from 'node:http'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'

const help = `番映 · SSH 管理后台

  npm run admin -- --host user@server
  npm run admin -- --host my-server --dir /srv/fanying/admin --port 25775 --check

  --host        SSH 别名或 user@hostname（必填）
  --dir         服务器的 KAZUMI_ADMIN_DIR，默认 /srv/fanying/admin
  --port        本机回环端口，默认 25775
  --ssh-port    SSH 服务端口，默认使用 OpenSSH 配置
  --check       仅测试连接与权限，检查后关闭隧道
  --help        显示帮助

保持终端打开，按 Ctrl+C 关闭隧道。`

function port(value, min) {
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) < min || Number(value) > 65535)
    throw Error('端口号无效')
  return Number(value)
}
export function config(args) {
  const { values } = parseArgs({ args, options: {
    host: { type: 'string' }, dir: { type: 'string', default: '/srv/fanying/admin' },
    port: { type: 'string', default: '25775' }, 'ssh-port': { type: 'string' },
    check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return
  const host = values.host
  if (!host || !/^(?:[\w.][\w.-]*@)?[\w][\w.-]*$/.test(host))
    throw Error('请用 --host 指定 SSH 别名或 user@hostname')
  const dir = values.dir.replace(/\/+$/, '')
  if (!/^\/[\w./-]+$/.test(dir) || dir.split('/').includes('..'))
    throw Error('请指定由字母、数字、点、下划线和短横线组成的绝对目录')
  const local = port(values.port, 1024)
  const ssh = ['-T', '-o', 'ControlPath=none', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3']
  if (values['ssh-port'] !== undefined) ssh.push('-p', String(port(values['ssh-port'], 1)))
  // One SSH connection carries the forward and retrieves the single-use ticket.
  ssh.push('-L', '127.0.0.1:' + local + ':' + dir + '/accounts.sock', host,
    'cat ' + dir + '/ticket && echo && exec cat >/dev/null')
  return { local, ssh, check: values.check }
}

export function opener(url, platform = process.platform) {
  if (platform === 'win32') return ['rundll32.exe','url.dll,FileProtocolHandler',url]
  return [platform === 'darwin' ? 'open' : 'xdg-open',url]
}

async function probe(url) {
  return new Promise((resolve,reject) => {
    get(url + 'health', { signal: AbortSignal.timeout(6000), agent:false }, response => {
      let body = ''
      response.on('data',chunk => { if (body.length < 1024) body += chunk })
      response.on('error',reject)
      response.on('end',() => {
        if (response.statusCode === 200 && body === '{"service":"fanying-admin"}') resolve()
        else reject(Error('后台健康检查未通过'))
      })
    }).on('error',reject)
  })
}

async function main() {
  const options = config(process.argv.slice(2))
  if (!options) return console.log(help)
  const url = 'http://127.0.0.1:' + options.local + '/'
  const client = spawn('ssh', options.ssh, { stdio:['pipe','pipe','inherit'], windowsHide:true })
  const done = once(client,'exit')
  const lines = createInterface({ input:client.stdout })
  const stop = () => { client.stdin.end(); client.kill() }
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  const timer = setTimeout(stop,25000)
  try {
    const [ticket] = await Promise.race([once(lines,'line'),done])
    if (typeof ticket !== 'string' || !/^[\w-]{43}$/.test(ticket))
      throw Error('未取得登录票据，请检查 SSH 登录、目录权限和端口占用')
    await probe(url)
    clearTimeout(timer)
    if (options.check) return console.log('SSH、票据读取和后台连接正常。')
    const [bin,...args] = opener(url+'#'+ticket)
    const browser = spawn(bin,args,{stdio:'ignore',windowsHide:true})
    // Some Linux desktop launchers stay attached until the browser closes.
    await once(browser,'spawn')
    browser.on('exit',code => { if (code) console.error('浏览器未能正常打开，请检查默认浏览器。') })
    browser.unref()
    console.log('已连接番映管理后台。保持终端打开，按 Ctrl+C 关闭隧道。')
    const [code] = await done
    if (code) throw Error('SSH 连接中断')
  } finally {
    clearTimeout(timer)
    lines.close()
    stop()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => {
    console.error(error.code === 'ENOENT' ? '请检查 OpenSSH 和系统浏览器启动命令。' : error.message)
    process.exitCode = 1
  })
