import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'

// Both runtime packages must use exactly the same private frontend, service
// worker, AI bundle and deployment permissions. The installer returns the
// optional executable which needs to keep its execute bit.
export async function buildServer(install) {
  mkdirSync('.local', { recursive: true, mode: 0o700 })
  const root = mkdtempSync(resolve('.local', 'server-'))
  await build({
    mode: 'cloud',
    build: { outDir: resolve(root, 'dist') },
    plugins: [
      {
        name: 'kazumi-private-session',
        transformIndexHtml: {
          order: 'pre',
          handler: () => [
            { tag: 'script', attrs: { type: 'module', src: '/server/session.js' }, injectTo: 'body' },
            { tag: 'link', attrs: { rel: 'stylesheet', href: '/server/session.css' } },
          ],
        },
        enforce: 'post',
        generateBundle(_, bundle) {
          const worker = bundle['sw.js']
          if (worker?.type !== 'asset') throw Error('找不到离线服务')
          worker.source = readFileSync('server/session-worker.js', 'utf8') + '\n' + worker.source
        },
      },
    ],
  })
  const html = resolve(root, 'dist/index.html')
  const { hash } = JSON.parse(readFileSync(resolve(root, 'dist/version.json'), 'utf8'))
  writeFileSync(html, readFileSync(html, 'utf8').replace('<head>', '<head>\n    <meta name="fanying-build" content="' + hash + '" />'))
  const executable = await install(root)
  // Only this self-contained bundle is mounted into the optional AI container.
  await build({
    configFile: false, publicDir: false, ssr: { noExternal: true },
    build: {
      ssr: 'server/ask/service.ts', outDir: resolve(root, 'ai'), target: 'node24',
      rolldownOptions: { output: { entryFileNames: 'service.mjs' } },
    },
  })
  // Compose mounts just this release read-only under a different UID. mkdtemp creates
  // a 0700 root and copied files retain checkout permissions. Keep the root private
  // until the whole runtime tree is ready. Credentials and profile data live elsewhere.
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isFile()) throw Error('发布包包含非常规文件 ' + entry.name)
    chmodSync(resolve(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644)
  }
  if (executable) chmodSync(executable, 0o755)
  chmodSync(root, 0o755)
  console.log('Server build: ' + root)
}
