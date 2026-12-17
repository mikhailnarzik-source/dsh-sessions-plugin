/**
 * Задача 48 на уровне host-половины кнопки удаления (delete/index.js):
 * после локального удаления очищаются копии зеркала (рабочая и `_deleted`),
 * резерва, вложений; ответ отдаёт отчёт, предупреждение о истории git и
 * результат необязательной интеграции с dsh-expenses; группа `ids` удаляется
 * одним вызовом.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { LOG_NAME, listLocalSessions, localSessionDir } from '../lib/store.mjs'
import { readTombstones } from '../lib/tombstones.mjs'

const HASH = 'e'.repeat(64)

function sessionLog(projectPath, id, { parent = '', title = '', attachmentHash = '' } = {}) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd: projectPath,
    isSeeded: false,
    delegationDepth: parent === '' ? 0 : 1,
    ...(parent === '' ? {} : { parentSession: parent }),
  }
  const events = []
  if (title !== '') events.push({ type: 'session/title', data: { title } })
  if (attachmentHash !== '') {
    events.push({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: `attachmentId":"sha256:${attachmentHash}` }] } } })
  }
  events.push({ seq: 0 })
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    ...events.map(event => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))),
  ])
}

async function writeCopy(dir, bytes) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function writeAttachment(root, hash) {
  const dir = join(root, 'objects', hash.slice(0, 2))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, hash), 'blob')
  return join(dir, hash)
}

/**
 * Окружение «одна сессия везде» + монтирование маршрутов удаления.
 * ctx.sessionPersistence отвечает по карте сессий (родитель + субагент).
 */
async function mountDeleteRoutes({ withExpenses = false, group = false, secondaryBackend = 'folder' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-everywhere-host-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const replica = join(root, 'replica')
  const project = join(root, 'project')
  for (const dir of [home, mirror, replica, project]) await mkdir(dir, { recursive: true })
  const parentId = `session-${randomUUID()}`
  const childId = `session-${randomUUID()}`
  const sessions = new Map()
  sessions.set(parentId, {
    id: parentId,
    dir: localSessionDir(home, project, parentId),
    bytes: sessionLog(project, parentId, { title: 'Родитель с вложением', attachmentHash: HASH }),
    descendants: group ? [childId] : [],
  })
  if (group) {
    sessions.set(childId, {
      id: childId,
      dir: localSessionDir(home, project, childId),
      bytes: sessionLog(project, childId, { parent: parentId, title: 'Субагент' }),
      descendants: [],
    })
  }
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-host',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: project, title: 'alpha' } },
    secondary: secondaryBackend === 'webdav'
      // Пароль не хранится в файле настроек: без credentials-сервиса его нет.
      ? { enabled: true, backend: 'webdav', repoDir: replica, webdavLogin: 'user', webdavPath: '/mirror' }
      : { enabled: true, backend: 'folder', repoDir: replica },
  }
  await saveConfig(home, config)
  for (const session of sessions.values()) {
    await writeCopy(session.dir, session.bytes)
    await writeCopy(join(mirror, 'sessions', 'alpha', session.id), session.bytes)
    await writeCopy(join(mirror, 'sessions', 'alpha', '_deleted', session.id), session.bytes)
    await writeCopy(join(replica, 'sessions', 'alpha', session.id), session.bytes)
  }
  const localAttachment = await writeAttachment(join(home, 'attachments', 'v1'), HASH)
  const mirrorAttachment = await writeAttachment(join(mirror, 'attachments'), HASH)

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply } = await import('../delete/index.js')
  const routes = new Map()
  const expensesCalls = []
  const connection = { fetch: { register: (route) => routes.set(route.path, route) } }
  if (withExpenses) {
    connection.browserPeer = { id: 'peer' }
    connection.createSharedFetchHandler = (prefix) => ({
      fetch: async (request) => {
        const body = await request.json()
        expensesCalls.push({ path: new URL(request.url).pathname, prefix, body })
        return new Response(JSON.stringify({ ok: true, marked: body.ids, missing: [] }), { status: 200 })
      },
    })
  }
  const ctx = {
    effect: () => {},
    connection,
    sessionPersistence: {
      stat: async (id) => {
        const session = sessions.get(id)
        // Как настоящий sessionPersistence: после удаления каталога сессии нет.
        if (session === undefined || !existsSync(session.dir)) return undefined
        return { header: { id, cwd: project }, location: { path: join(session.dir, LOG_NAME) } }
      },
      open: async (id) => ({
        read: async () => {
          const session = sessions.get(id)
          return { events: session === undefined ? [] : [{ type: 'tool/result', data: { message: { content: [{ type: 'text', text: `sha256:${HASH}` }] } } }] }
        },
        close: async () => {},
      }),
    },
    workspaceRegistry: {
      list: () => [],
      unpinSession: async () => true,
      unarchiveSession: async () => true,
      delete: async () => true,
    },
    get: (name) => {
      if (name === 'sessionQuery') {
        return {
          readTitle: async (id) => ({ title: sessions.get(id)?.descendants.length > 0 ? 'Родитель с вложением' : 'Субагент' }),
          readTitleSnapshots: async (ids) => ids.map(id => ({ sessionId: id, status: 'fulfilled', value: { title: { title: id === parentId ? 'Родитель с вложением' : 'Субагент' } } })),
          traceSession: async (id) => ({
            ancestors: [],
            descendants: (sessions.get(id)?.descendants ?? []).map(child => ({ session: { header: { id: child } }, descendants: [] })),
          }),
        }
      }
      return undefined
    },
  }
  apply(ctx)
  const call = async (path, payload) => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  const cleanup = async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  }
  return {
    root, home, mirror, replica, project, parentId, childId, sessions, config,
    call, cleanup, expensesCalls,
    localAttachment, mirrorAttachment,
    mirrorParent: join(mirror, 'sessions', 'alpha', parentId),
    mirrorChild: join(mirror, 'sessions', 'alpha', childId),
    mirrorParentDeleted: join(mirror, 'sessions', 'alpha', '_deleted', parentId),
    replicaParent: join(replica, 'sessions', 'alpha', parentId),
    localParentDir: sessions.get(parentId).dir,
  }
}

test('кнопка «удалить»: локально + зеркало + _deleted + резерв + вложения, отчёт и git-warning', async () => {
  const env = await mountDeleteRoutes()
  try {
    const deleted = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
    assert.equal(deleted.body.ok, true)
    assert.equal(deleted.body.markedInMirror, true, 'метка удаления записана')
    assert.equal(existsSync(env.localParentDir), false, 'локальная сессия удалена')
    assert.equal(existsSync(env.mirrorParent), false, 'рабочая копия зеркала удалена')
    assert.equal(existsSync(env.mirrorParentDeleted), false, 'карантинная версия _deleted удалена')
    assert.equal(existsSync(env.replicaParent), false, 'копия резерва удалена')
    assert.equal(existsSync(env.localAttachment), false, 'вложение без оставшихся ссылок удалено')
    assert.equal(existsSync(env.mirrorAttachment), false, 'зеркальное вложение удалено')
    assert.ok(deleted.body.purge !== undefined)
    assert.equal(deleted.body.purge.ok, true)
    assert.ok(deleted.body.purge.removed >= 4, `удалены копии (${deleted.body.purge.removed})`)
    assert.ok(deleted.body.purgedBytes > 0)
    assert.match(String(deleted.body.gitWarning), /история коммитов/)
    assert.equal(deleted.body.git.rewritten, false)
    // dsh-expenses: маршрута нет — это не ошибка удаления.
    assert.equal(deleted.body.expenses.ok, false)
    assert.equal(deleted.body.expenses.skipped, 'connection-missing')
  } finally {
    await env.cleanup()
  }
})

test('кнопка «удалить»: dsh-expenses получает ids, но чужой файл не трогается', async () => {
  const env = await mountDeleteRoutes({ withExpenses: true })
  try {
    const deleted = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.body.ok, true)
    assert.equal(env.expensesCalls.length, 1)
    assert.equal(env.expensesCalls[0].path, '/api/dsh-expenses/session-deleted')
    assert.deepEqual(env.expensesCalls[0].body.ids, [env.parentId])
    assert.equal(env.expensesCalls[0].body.deletedBy, 'device-host')
    assert.equal(deleted.body.expenses.ok, true)
    // Своя история — журнал sessions; чужой sessions.json не создаём и не правим.
    const expensesFile = join(env.home, 'dsh-expenses', 'sessions.json')
    assert.equal(existsSync(expensesFile), false, 'чужая база расходов не создаётся')
  } finally {
    await env.cleanup()
  }
})

test('удаление работает без dsh-expenses и не создаёт чужой sessions.json', async () => {
  const env = await mountDeleteRoutes()
  try {
    const deleted = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.body.ok, true)
    assert.equal(existsSync(join(env.home, 'dsh-expenses', 'sessions.json')), false)
  } finally {
    await env.cleanup()
  }
})

test('D8: группа ids (родитель + субагент) удаляется одним вызовом, метки children', async () => {
  const env = await mountDeleteRoutes({ group: true })
  try {
    const deleted = await env.call('/api/session-delete/delete', { ids: [env.parentId], confirm: 'delete' })
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
    assert.equal(deleted.body.ok, true)
    assert.deepEqual([...deleted.body.deletedIds].sort(), [env.parentId, env.childId].sort())
    assert.equal(existsSync(env.localParentDir), false)
    assert.equal(existsSync(env.sessions.get(env.childId).dir), false, 'субагент удалён вместе с родителем')
    assert.equal(existsSync(env.mirrorParent), false)
    assert.equal(existsSync(env.mirrorChild), false, 'копия субагента в зеркале удалена')
    const { readDeletionLedger } = await import('../lib/deletion-ledger.mjs')
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ok, true)
    const parentKey = env.parentId.replace(/^session-/, '')
    const childKey = env.childId.replace(/^session-/, '')
    assert.equal(ledger.entries.get(parentKey)?.r, 'user')
    assert.equal(ledger.entries.get(childKey)?.r, 'cascade')
    assert.equal(existsSync(join(env.mirror, 'tombstones.json')), false)
    assert.ok(deleted.body.purge.removed >= 5)
  } finally {
    await env.cleanup()
  }
})

test('кнопка «удалить»: при занятом зеркале — 409, ничего не удалено', async () => {
  const env = await mountDeleteRoutes()
  const { withMirrorLock } = await import('../lib/mirror-write.mjs')
  const previous = process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
  process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = '100'
  try {
    const holder = withMirrorLock(env.home, 'sync-host', () => new Promise(resolve => setTimeout(resolve, 350)))
    await new Promise(resolve => setTimeout(resolve, 25))
    const deleted = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    assert.equal(deleted.status, 409)
    assert.equal(deleted.body.busy, true)
    assert.equal(deleted.body.code, 'mirror/busy')
    assert.ok(existsSync(env.localParentDir), 'сессия не удалена')
    await holder
    const tombstones = await readTombstones(env.mirror)
    assert.equal(tombstones.sessions[env.parentId], undefined)
  } finally {
    if (previous === undefined) delete process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
    else process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = previous
    await env.cleanup()
  }
})

test('409-регресс: недоступный резерв — 200 partial с message/слоями, повтор идемпотентен', async () => {
  const previousPassword = process.env.DSH_SYNC_WEBDAV_PASSWORD
  delete process.env.DSH_SYNC_WEBDAV_PASSWORD
  const env = await mountDeleteRoutes({ secondaryBackend: 'webdav' })
  try {
    const first = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    // Локально, зеркало и primary удалены; недоступный резерв — не голый 409:
    // ответ — отчёт со слоями, понятным сообщением и кодом.
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(first.body.ok, false, 'не всё удалено подтверждено — честный ok:false')
    assert.equal(first.body.overall, 'partial')
    assert.equal(first.body.code, 'delete/partial')
    // Локально сессию удаляет host до движка, поэтому слой local — skipped.
    assert.equal(first.body.layers.local.status, 'skipped')
    assert.equal(first.body.layers.mirror.status, 'done')
    assert.equal(first.body.layers.primary.status, 'done')
    assert.equal(first.body.layers.secondary.status, 'failed')
    assert.match(String(first.body.layers.secondary.error), /логин и пароль|пароль приложения/i)
    assert.match(String(first.body.message), /не завершено/i)
    assert.match(String(first.body.message), /Резервный канал/)
    assert.equal(existsSync(env.localParentDir), false, 'локальная сессия удалена')
    assert.equal(existsSync(env.mirrorParent), false, 'копия зеркала удалена')
    assert.equal(existsSync(env.replicaParent), false, 'кеш резерва очищен')

    // Повтор после локального удаления: сессии уже нет в stat, но она есть в
    // ledger удаления — очистка продолжается без session/not-found.
    const retry = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    assert.equal(retry.status, 200, JSON.stringify(retry.body))
    assert.equal(retry.body.code, 'delete/partial')
    assert.equal(retry.body.overall, 'partial')
    assert.equal(retry.body.alreadyDeleted, true, 'повтор узнан по ledger')
    assert.ok(retry.body.deletedIds.includes(env.parentId), 'id остаётся в отчёте')
    assert.deepEqual(retry.body.failures, [], 'session/not-found больше не ошибка для ledger-записи')
    assert.equal(retry.body.layers.secondary.status, 'failed')
    assert.match(String(retry.body.message), /уже удалена/i)
  } finally {
    if (previousPassword === undefined) delete process.env.DSH_SYNC_WEBDAV_PASSWORD
    else process.env.DSH_SYNC_WEBDAV_PASSWORD = previousPassword
    await env.cleanup()
  }
})

test('удаление: неизвестная сессия без ledger — понятный 409 session/not-found', async () => {
  const env = await mountDeleteRoutes()
  try {
    const missing = `session-${randomUUID()}`
    const deleted = await env.call('/api/session-delete/delete', { sessionId: missing, confirm: 'delete' })
    assert.equal(deleted.status, 409)
    assert.equal(deleted.body.ok, false)
    assert.equal(deleted.body.code, 'session/not-found')
    assert.ok(typeof deleted.body.message === 'string' && deleted.body.message !== '', 'message не пустой')
  } finally {
    await env.cleanup()
  }
})

test('удаление: секрет WebDAV/Яндекс.Диска берётся из credential-сервиса, а не из файла настроек', async () => {
  const { applyDeleteSecrets } = await import('../delete/index.js')
  const seen = []
  const ctx = {
    get: (name) => name === 'credentials'
      ? { resolve: async (key) => { seen.push(key); return { value: key === 'DSH_SYNC_WEBDAV_PASSWORD' ? 'app-password' : 'oauth-token' } } }
      : undefined,
  }
  const config = {
    backend: 'folder',
    secondary: { enabled: true, backend: 'webdav', webdavLogin: 'user', passwordStored: true },
  }
  const applied = await applyDeleteSecrets(ctx, config)
  assert.equal(applied.secondary.webdavPassword, 'app-password', 'пароль резерва подставлен')
  assert.equal(applied.yandexToken, 'oauth-token', 'OAuth-токен Яндекс.Диска подставлен')
  assert.equal(applied.secondary.webdavLogin, 'user')
  assert.ok(seen.includes('DSH_SYNC_WEBDAV_PASSWORD') && seen.includes('DSH_SYNC_YANDEX_TOKEN'))
  // Без credential-сервиса конфиг не меняется и не падает.
  const bare = { backend: 'folder', secondary: { enabled: true, backend: 'webdav', webdavLogin: 'user' } }
  const unchanged = await applyDeleteSecrets({ get: () => undefined }, bare)
  assert.deepEqual(unchanged, bare)
})

async function waitForRun(env, jobId, limit = 400) {
  let last
  for (let index = 0; index < limit; index += 1) {
    last = await env.call('/api/session-delete/status', { jobId })
    if (last.body.status === 'done') return last
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`фоновая задача ${jobId} не завершилась: ${JSON.stringify(last?.body)}`)
}

test('фон: POST сразу отвечает 202, статус доводит до done с результатом и слоями', async () => {
  const env = await mountDeleteRoutes()
  try {
    const started = await env.call('/api/session-delete/delete', {
      sessionId: env.parentId,
      confirm: 'delete',
      deleteFiles: false,
      background: true,
      jobId: 'bg-test-1',
    })
    assert.equal(started.status, 202, JSON.stringify(started.body))
    assert.equal(started.body.background, true)
    assert.equal(started.body.jobId, 'bg-test-1')
    assert.equal(started.body.status, 'running')

    const finished = await waitForRun(env, 'bg-test-1')
    assert.equal(finished.body.status, 'done')
    assert.equal(finished.body.jobId, 'bg-test-1')
    assert.equal(finished.body.result.ok, true, JSON.stringify(finished.body.result))
    assert.equal(finished.body.result.overall, 'done')
    assert.equal(finished.body.result.jobId, 'bg-test-1', 'jobId фоновой обёртки доходит до отчёта движка')
    assert.equal(finished.body.result.layers.local.status, 'skipped', 'локальное удаление уже выполнил deleteSession')
    assert.equal(finished.body.result.layers.secondary.status, 'done', 'папочный резерв удаляется синхронно и успешно')
    assert.equal(existsSync(env.localParentDir), false, 'локальная сессия удалена')
    assert.equal(existsSync(env.mirrorParent), false, 'копия зеркала удалена')
    assert.equal(existsSync(env.replicaParent), false, 'копия резерва удалена')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'session-delete-runs', 'bg-test-1.json')), true, 'запись запуска сохранена')

    const missing = await env.call('/api/session-delete/status', { jobId: 'bg-unknown' })
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'job/not-found')
    const invalid = await env.call('/api/session-delete/status', { jobId: '../secret' })
    assert.equal(invalid.status, 400)
  } finally {
    await env.cleanup()
  }
})

test('фон + WebDAV без пароля: резерв «в фоне», а не падение на 15 секунд', async () => {
  const previousPassword = process.env.DSH_SYNC_WEBDAV_PASSWORD
  delete process.env.DSH_SYNC_WEBDAV_PASSWORD
  const env = await mountDeleteRoutes({ secondaryBackend: 'webdav' })
  try {
    const startedAt = Date.now()
    const started = await env.call('/api/session-delete/delete', {
      sessionId: env.parentId,
      confirm: 'delete',
      background: true,
      jobId: 'bg-webdav-1',
    })
    assert.equal(started.status, 202)
    const finished = await waitForRun(env, 'bg-webdav-1')
    assert.ok(Date.now() - startedAt < 5000, 'удаление не ждёт сетевой резерв')
    assert.equal(finished.body.result.overall, 'done', 'резерв в фоне не делает результат partial')
    assert.equal(finished.body.result.ok, true)
    assert.equal(finished.body.result.secondaryQueued, true)
    assert.equal(finished.body.result.layers.secondary.status, 'queued')
    assert.equal(finished.body.result.layers.secondary.count, 1, 'локальная копия резерва учтена')
    assert.equal(existsSync(env.localParentDir), false)
    assert.equal(existsSync(env.replicaParent), false, 'кеш резерва очищен')
  } finally {
    if (previousPassword === undefined) delete process.env.DSH_SYNC_WEBDAV_PASSWORD
    else process.env.DSH_SYNC_WEBDAV_PASSWORD = previousPassword
    await env.cleanup()
  }
})
