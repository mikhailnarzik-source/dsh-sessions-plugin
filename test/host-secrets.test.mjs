/**
 * Секреты host-части: process.env не мутируется, plaintext-фолбэка нет (P1).
 *
 * - ручная синхронизация host-путём с токеном GitHub и паролем WebDAV в
 *   credential store не оставляет секреты в process.env host-процесса;
 * - сохранение WebDAV-пароля при недоступном хранилище секретов — понятная
 *   ошибка, а не запись открытым текстом в dsh-sync.json.
 *
 * Запуск: node --import ./test/setup.mjs --test test/host-secrets.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir } from '../lib/store.mjs'

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

async function makeEnvironment({ backend = 'folder' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-host-secrets-'))
  const home = join(root, 'home')
  const repoDir = join(root, 'mirror')
  const projectPath = join(root, 'work', 'alpha')
  await mkdir(home, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend,
    deviceId: 'device-host-secrets',
    repoDir,
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync: { enabled: false, version: 2 },
    sync: { autoPrune: false },
  }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  if (backend === 'webdav') {
    config.webdavLogin = 'user'
    config.webdavPath = 'dsh-sync'
    config.webdavPasswordStored = true
  }
  await saveConfig(home, config)
  const id = `session-${randomUUID()}`
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame({ type: 'session', version: 4, id, createdAt: Date.now(), cwd: projectPath, isSeeded: false, delegationDepth: 0 }),
    frame({ type: 'user/message', data: { content: [{ type: 'text', text: 'секреты' }] } }),
  ]))
  return { root, home, repoDir, projectPath, id }
}

/** Boot host-части; ctx.get('credentials') — заданный фейк или undefined. */
async function bootPlugin({ home, credentials }) {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply } = await import('../index.js')
  const routes = new Map()
  const cleanups = []
  apply({
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => {
      if (name === 'sessionPersistence') return { list: async () => [] }
      if (name === 'credentials') return credentials
      return undefined
    },
  })
  return {
    call: async (path, payload) => {
      const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      }))
      return { status: response.status, body: await response.json() }
    },
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // таймеры уже сняты
        }
      }
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    },
  }
}

/** Заставить runSync пойти host-путём: ни одного кандидата node с zstd. */
function forceHostFallback(root) {
  const saved = {
    PATH: process.env.PATH,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    DSH_SYNC_NODE: process.env.DSH_SYNC_NODE,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
  }
  const bogus = join(root, 'no-node.exe')
  process.env.DSH_SYNC_NODE = bogus
  process.env.LOCALAPPDATA = join(root, 'no-localappdata')
  process.env.PATH = ''
  process.execPath = bogus
  process.resourcesPath = join(root, 'no-resources')
  return () => {
    if (saved.PATH === undefined) delete process.env.PATH
    else process.env.PATH = saved.PATH
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA
    if (saved.DSH_SYNC_NODE === undefined) delete process.env.DSH_SYNC_NODE
    else process.env.DSH_SYNC_NODE = saved.DSH_SYNC_NODE
    process.execPath = saved.execPath
    if (saved.resourcesPath === undefined) delete process.resourcesPath
    else process.resourcesPath = saved.resourcesPath
  }
}

test('host-sync: секреты из credential store не попадают в process.env', async () => {
  const env = await makeEnvironment()
  const previousToken = process.env.GITHUB_TOKEN
  const previousPassword = process.env.DSH_SYNC_WEBDAV_PASSWORD
  delete process.env.GITHUB_TOKEN
  delete process.env.DSH_SYNC_WEBDAV_PASSWORD
  const restoreEnv = forceHostFallback(env.root)
  const boot = await bootPlugin({
    home: env.home,
    credentials: {
      resolve: async (key) => {
        if (key === 'GITHUB_TOKEN') return { value: 'gh-secret-token' }
        if (key === 'DSH_SYNC_WEBDAV_PASSWORD') return { value: 'webdav-secret-pass' }
        return undefined
      },
    },
  })
  try {
    const answer = await boot.call('/api/dsh-sync/run', { action: 'push' })
    assert.equal(answer.status, 200, `host-путь прошёл: ${answer.body?.message ?? ''}`)
    assert.equal(answer.body?.ok, true)
    assert.equal(answer.body?.mode, 'host', 'сработал запасной host-путь')
    assert.equal(process.env.GITHUB_TOKEN, undefined, 'GITHUB_TOKEN не записан в process.env host-процесса')
    assert.equal(process.env.DSH_SYNC_WEBDAV_PASSWORD, undefined, 'пароль WebDAV не записан в process.env')
    // После прогона окружение остаётся таким же чистым, как до него.
    assert.equal(process.env.DSH_SYNC_WEBDAV_PASSWORD, previousPassword)
    assert.equal(process.env.GITHUB_TOKEN, previousToken)
  } finally {
    boot.dispose()
    restoreEnv()
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previousToken
    if (previousPassword === undefined) delete process.env.DSH_SYNC_WEBDAV_PASSWORD
    else process.env.DSH_SYNC_WEBDAV_PASSWORD = previousPassword
    await rm(env.root, { recursive: true, force: true })
  }
})

test('webdav-пароль: без хранилища секретов — понятная ошибка, plaintext не пишется', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin({ home: env.home, credentials: undefined })
  try {
    const answer = await boot.call('/api/dsh-sync/config', {
      backend: 'webdav',
      webdavLogin: 'user',
      webdavPassword: 'super-secret-password',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(answer.status, 500, 'сохранение отклонено')
    assert.equal(answer.body.ok, false)
    assert.match(answer.body.message, /Хранилище секретов DSH недоступно/)
    assert.match(answer.body.message, /пароль WebDAV нельзя сохранить открытым текстом/)

    const saved = await readFile(join(env.home, 'dsh-sync.json'), 'utf8')
    assert.equal(saved.includes('super-secret-password'), false, 'пароль не попал в dsh-sync.json')
    assert.equal(existsSync(join(env.home, 'dsh-sync.json')), true)
    // Настройки не переключились на webdav: запись отклонена целиком.
    assert.equal(JSON.parse(saved).backend, 'folder', 'бэкенд остался прежним')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('резерв webdav: без хранилища секретов — ошибка, пароль не пишется в файл', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin({ home: env.home, credentials: undefined })
  try {
    const answer = await boot.call('/api/dsh-sync/config', {
      backend: 'folder',
      secondaryBackend: 'webdav',
      secondaryLogin: 'reserve-user',
      secondaryPassword: 'reserve-secret-password',
      secondaryPath: 'dsh-sync',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(answer.status, 500)
    assert.match(answer.body.message, /Хранилище секретов DSH недоступно/)
    const saved = await readFile(join(env.home, 'dsh-sync.json'), 'utf8')
    assert.equal(saved.includes('reserve-secret-password'), false, 'пароль резерва не попал в файл')
    assert.equal(saved.includes('reserve-user'), false, 'несохранённый резерв не попал в файл')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('webdav-пароль: хранилище доступно — пароль уходит в сейф, не в файл', async () => {
  const env = await makeEnvironment()
  const stored = new Map()
  const boot = await bootPlugin({
    home: env.home,
    credentials: {
      set: async (key, value) => {
        stored.set(key, value)
      },
      resolve: async (key) => (stored.has(key) ? { value: stored.get(key) } : undefined),
    },
  })
  try {
    const answer = await boot.call('/api/dsh-sync/config', {
      backend: 'webdav',
      webdavLogin: 'user',
      webdavPassword: 'vault-only-password',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(answer.status, 200, `настройки сохранены: ${answer.body?.message ?? ''}`)
    assert.equal(answer.body.ok, true)
    assert.equal(stored.get('DSH_SYNC_WEBDAV_PASSWORD'), 'vault-only-password', 'пароль в хранилище секретов')
    const saved = await readFile(join(env.home, 'dsh-sync.json'), 'utf8')
    assert.equal(saved.includes('vault-only-password'), false, 'в файле настроек пароля нет')
    assert.equal(JSON.parse(saved).backend, 'webdav')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('основной и резервный WebDAV хранят пароли в разных слотах и не затирают друг друга', async () => {
  const env = await makeEnvironment()
  const stored = new Map()
  const boot = await bootPlugin({
    home: env.home,
    credentials: {
      set: async (key, value) => {
        stored.set(key, value)
      },
      resolve: async (key) => (stored.has(key) ? { value: stored.get(key) } : undefined),
    },
  })
  try {
    const primary = await boot.call('/api/dsh-sync/config', {
      backend: 'webdav',
      webdavLogin: 'main-user',
      webdavPassword: 'main-secret',
      webdavPath: 'dsh-sync',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(primary.status, 200, `основной пароль сохранён: ${primary.body?.message ?? ''}`)
    const secondary = await boot.call('/api/dsh-sync/config', {
      secondaryBackend: 'webdav',
      secondaryLogin: 'reserve-user',
      secondaryPassword: 'reserve-secret',
      secondaryPath: 'dsh-sync-backup',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(secondary.status, 200, `пароль резерва сохранён: ${secondary.body?.message ?? ''}`)
    assert.equal(stored.get('DSH_SYNC_WEBDAV_PASSWORD'), 'main-secret', 'пароль основного канала на месте')
    assert.equal(stored.get('DSH_SYNC_WEBDAV_SECONDARY_PASSWORD'), 'reserve-secret', 'пароль резерва в отдельном слоте')
    const saved = await readFile(join(env.home, 'dsh-sync.json'), 'utf8')
    assert.equal(saved.includes('main-secret'), false)
    assert.equal(saved.includes('reserve-secret'), false)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('OAuth-токен Яндекса: без хранилища секретов — ошибка, plaintext не пишется', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin({ home: env.home, credentials: undefined })
  try {
    const answer = await boot.call('/api/dsh-sync/config', {
      backend: 'yandex',
      yandexToken: 'oauth-secret-token',
      yandexPath: 'dsh-sync',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(answer.status, 500, 'сохранение отклонено')
    assert.match(answer.body.message, /OAuth-токен.*нельзя сохранить открытым текстом/)
    const saved = await readFile(join(env.home, 'dsh-sync.json'), 'utf8')
    assert.equal(saved.includes('oauth-secret-token'), false, 'токен не попал в dsh-sync.json')
    assert.equal(JSON.parse(saved).backend, 'folder', 'настройки не переключились на yandex')
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('OAuth-токен Яндекса: хранилище доступно — токен уходит в сейф, не в файл', async () => {
  const env = await makeEnvironment()
  const stored = new Map()
  const boot = await bootPlugin({
    home: env.home,
    credentials: {
      set: async (key, value) => {
        stored.set(key, value)
      },
      resolve: async (key) => (stored.has(key) ? { value: stored.get(key) } : undefined),
    },
  })
  try {
    const answer = await boot.call('/api/dsh-sync/config', {
      backend: 'yandex',
      yandexToken: 'oauth-vault-token',
      yandexPath: 'dsh-sync',
      projectId: 'alpha',
      projectPath: env.projectPath,
    })
    assert.equal(answer.status, 200, `настройки сохранены: ${answer.body?.message ?? ''}`)
    assert.equal(stored.get('DSH_SYNC_YANDEX_TOKEN'), 'oauth-vault-token')
    const saved = await readFile(join(env.home, 'dsh-sync.json'), 'utf8')
    assert.equal(saved.includes('oauth-vault-token'), false)
    assert.equal(JSON.parse(saved).yandexTokenStored, true)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})
