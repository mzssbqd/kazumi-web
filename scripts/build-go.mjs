import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const local = resolve('.local')
const program = process.platform === 'win32' ? 'kazumi.exe' : 'kazumi'

export function compile(dir) {
  mkdirSync(dir, { recursive: true })
  const file = resolve(dir, dir === local ? program : 'kazumi')
  const flags = dir === local ? ['-tags=webui'] : []
  execFileSync('go', ['build', ...flags, '-trimpath', '-ldflags=-s -w', '-o', file, './backend'], {
    env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'inherit',
  })
  return file
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--server') {
    const { buildServer } = await import('./server-bundle.mjs')
    await buildServer(compile)
  } else if (process.argv[2] === '--start') {
    const command = resolve(local, program)
    const child = spawn(command, process.argv.slice(3), { stdio: 'inherit' })
    child.once('error', error => {
      console.error(error.code === 'ENOENT' ? '请先运行 npm run go:build' : error.message)
      process.exitCode = 1
    })
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
    child.on('exit', code => { process.exitCode = code ?? 1 })
  } else {
    console.log('Go server: ' + compile(local))
  }
}
