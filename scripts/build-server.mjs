import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildServer } from './server-bundle.mjs'

function installNode(root) {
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
}

await buildServer(installNode)
