import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'

// Build locally. Only browser assets, runtime sources and platform-independent packages ship.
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
const sources = [
  'index',
  'ask-api',
  'ask-keys',
  'hosting',
  'ingress',
  'login',
  'members',
  'operations',
  'admin',
  'profiles',
  'profile-api',
  'metadata',
  'daily',
  'bilibili',
  'danmaku',
  'iqiyi',
  'network',
  'requests',
  'media',
  'resolver',
  'pairing',
  'cast',
  'rooms',
  'syncplay',
]
for (const path of [
  ...sources.map((s) => 'server/' + s + '.ts'),
  'server/bilibili.json',
  'server/gamer.json',
  'server/iqiyi.json',
  'server/login.html',
  'server/join.js',
  'server/admin.html',
  'server/admin.css',
  'server/admin.js',
  'server/coast.webp',
  'src/data/party.ts',
  'src/data/model.ts',
  'src/data/daily.ts',
  'src/data/backgrounds.json',
  'src/data/personal.ts',
  'src/data/sync.ts',
  'src/data/catalog.ts',
  'src/data/subjects.json',
  'src/rules/repository.ts',
])
  cpSync(path, resolve(root, path))
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const locked = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages
const dependencies = {}
for (const name of ['ipaddr.js', 'undici', 'ws']) {
  const dir = 'node_modules/' + name
  const info = JSON.parse(readFileSync(dir + '/package.json', 'utf8'))
  if (info.version !== locked[dir].version || Object.keys(info.dependencies || {}).length)
    throw Error('请核对运行时依赖 ' + name)
  dependencies[name] = info.version
  cpSync(dir, resolve(root, dir), { recursive: true, filter: (path) => !path.endsWith('/.DS_Store') })
}
writeFileSync(
  resolve(root, 'package.json'),
  JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      private: true,
      type: 'module',
      engines: pkg.engines,
      dependencies,
    },
    null,
    2,
  ) + '\n',
)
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
chmodSync(root, 0o755)
console.log('Server build: ' + root)
