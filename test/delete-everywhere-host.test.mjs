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
import { declareLocalOnly, isDeclaredLocalOnly, readLocalOnly, writeLocalOnly } from '../lib/session-modes.mjs'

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

test('local-only: удаление завершается done без ложного partial и снимает объявление', async () => {
  const env = await mountDeleteRoutes()
  try {
    const dir = join(env.home, 'dsh-sync')
    const data = await readLocalOnly(dir)
    declareLocalOnly(data, env.parentId, { declaredBy: 'device-host' })
    await writeLocalOnly(dir, data)
    const deleted = await env.call('/api/session-delete/delete', { sessionId: env.parentId, confirm: 'delete' })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.body.ok, true, JSON.stringify(deleted.body).slice(0, 500))
    assert.equal(deleted.body.overall, 'done')
    assert.notEqual(deleted.body.code, 'delete/partial')
    const after = await readLocalOnly(dir)
    assert.equal(isDeclaredLocalOnly(after, env.parentId), false, 'объявление local-only снято')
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
