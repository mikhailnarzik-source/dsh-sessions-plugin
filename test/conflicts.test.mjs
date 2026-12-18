/**
 * Центр конфликтов: постоянный inbox `dsh-sync/conflicts.json` и разрешение
 * конфликтов из панели (`local` | `remote` | `fork`).
 *
 * Проверяем:
 * - inbox: файл создаётся только при первом конфликте; поля item (id, projectId,
 *   kind, длины хвостов, статус, pullOnly); повторный приём идемпотентен и не
 *   открывает закрытый пользователем конфликт снова; старые resolved вытесняются;
 * - API: GET /conflicts (только чтение), POST /conflicts/resolve —
 *   неизвестный id/разрешение/статус → 400; действия идемпотентны; ошибка
 *   (владелец, целостность, занятое зеркало) оставляет конфликт открытым;
 * - `remote` принимает версию из зеркала с бэкапом локальной, на устройстве-
 *   владельце запрещён; `fork` создаёт копию с новым id и наследует parentSession;
 * - после разрешения inbox, last-run.conflictIds и /state обновляются;
 * - pull (через host-маршрут /run) заполняет inbox из summary.conflictDetails,
 *   а sync-child сохраняет détails в last-run для host-части.
 *
 * Запуск: node --import ./test/setup.mjs --test test/conflicts.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { canonicalCwd, defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, splitLog } from '../lib/store.mjs'
import { pull } from '../lib/sync.mjs'
import { emptyRules, normalizeRuleId, writeSessionRules } from '../lib/session-rules.mjs'
import { acquireLock } from '../lib/lock.mjs'
import {
  CONFLICTS_FILE,
  CONFLICTS_LIMIT,
  RESOLVED_TTL_MS,
  conflictsSnapshot,
  conflictKey,
  emptyInbox,
  inboxItemFromDetail,
  ingestPullConflicts,
  markConflictResolved,
  noteConflictError,
  pruneInbox,
  readConflicts,
  syncConflictBadge,
  validateResolutionRequest,
  writeConflicts,
} from '../lib/conflicts.mjs'

const LOG_NAME = 'session.v4.jsonl.zstd'
const PROJECT = 'alpha'
const PROJECT_PATH = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
const PULL_ONLY_PATH = process.platform === 'win32' ? 'J:\\Harness' : '/home/user/harness'
const OWN_DEVICE = 'device-a'

// --- помощники логов и окружения ------------------------------------------

function frameOf(event) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))
}

function headerFor(cwd, id) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

function makeLog(header, events = []) {
  return Buffer.concat([frameOf(header), ...events.map(frameOf)])
}

function sessionLog(id, text, cwd) {
  return makeLog(headerFor(cwd, id), [{ type: 'text', seq: 0, text }])
}

async function writeLocal(env, id, bytes, projectPath = PROJECT_PATH) {
  const dir = localSessionDir(env.home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function writeMirror(env, id, bytes, projectId = PROJECT) {
  const dir = join(env.repoDir, 'sessions', projectId, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function makeEnvironment({ projects } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-conflicts-'))
  const home = join(root, 'home')
  const repoDir = join(root, 'mirror')
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  await mkdir(join(repoDir, 'sessions', PROJECT), { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir,
    remote: '',
    deviceId: OWN_DEVICE,
    attachments: false,
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync: { enabled: false, version: 2 },
  }
  config.projects = projects ?? { [PROJECT]: { path: PROJECT_PATH, title: PROJECT } }
  await saveConfig(home, config)
  return { root, home, repoDir, config, projectPath: PROJECT_PATH }
}

/** Разошедшаяся сессия: локально и в зеркале один id, разные «дописанные» события. */
async function seedDivergence(env, { id = `session-${randomUUID()}`, projectId = PROJECT, localPath = env.projectPath } = {}) {
  await writeLocal(env, id, sessionLog(id, 'local-version', localPath), localPath)
  await writeMirror(env, id, sessionLog(id, 'remote-version', canonicalCwd(projectId)), projectId)
  return id
}

/** Запись inbox для маршрута без реального приёма. */
async function seedConflict(env, item = {}) {
  const id = item.id ?? `session-${randomUUID()}`
  const projectId = item.projectId ?? PROJECT
  const inbox = emptyInbox()
  inbox.items.push(inboxItemFromDetail({
    id,
    projectId,
    kind: item.kind ?? 'divergence',
    localTail: item.localTail ?? 10,
    remoteTail: item.remoteTail ?? 12,
    message: item.message ?? 'хвосты разошлись',
  }, { config: env.config }))
  await writeConflicts(env.home, inbox)
  return { id, projectId }
}

async function seedLastRun(env, ids) {
  await mkdir(join(env.home, 'dsh-sync'), { recursive: true })
  await writeFile(join(env.home, 'dsh-sync', 'last-run.json'), `${JSON.stringify({
    ok: true,
    at: new Date().toISOString(),
    action: 'pull',
    conflictIds: ids,
  }, null, 2)}\n`, 'utf8')
}

const backupChain = async (home, sessionId) => {
  try {
    const files = await readdir(join(home, 'dsh-sync', 'backups'), { recursive: true })
    return files.filter(name => String(name).includes(sessionId))
  } catch {
    return []
  }
}

/** Текст событий из хвоста лога (один zstd-кадр в тестовых логах). */
function decodeTail(tail) {
  return Buffer.from(zstdDecompressSync(tail)).toString('utf8')
}

/** Плагин в текущем процессе с временным DSH_HOME (как в state-cache.test.mjs). */
async function bootPlugin(env) {
  const { apply } = await import('../index.js')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = env.home
  const routes = new Map()
  const cleanups = []
  apply({
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: route => routes.set(route.path, route) } },
    tools: { register: () => {} },
  })
  const call = async (path, payload, method = 'POST') => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    routes,
    call,
    get: path => call(path, undefined, 'GET'),
    dispose: async () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // маршруты уже сняты
        }
      }
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

// --- 1. inbox: модуль ------------------------------------------------------

test('inbox: без конфликтов файла нет; при первом конфликте создаётся с полями', async () => {
  const env = await makeEnvironment()
  try {
    const empty = await readConflicts(env.home)
    assert.deepEqual(empty.items, [])
    assert.equal(existsSync(join(env.home, 'dsh-sync', CONFLICTS_FILE)), false, 'файл не создаётся без конфликтов')

    const noConflicts = await ingestPullConflicts(env.home, { conflictDetails: [] }, env.config)
    assert.equal(noConflicts.added, 0)
    assert.equal(existsSync(join(env.home, 'dsh-sync', CONFLICTS_FILE)), false, 'пустой pull не создаёт inbox')

    const id = `session-${randomUUID()}`
    const stats = await ingestPullConflicts(env.home, {
      conflictDetails: [{
        id,
        projectId: PROJECT,
        kind: 'rule-owner',
        ownerDevice: 'device-home',
        message: 'правило: лог изменён не владельцем',
        localTail: 123,
        remoteTail: 456,
      }],
    }, env.config)
    assert.equal(stats.added, 1)
    assert.equal(stats.open, 1)
    const file = join(env.home, 'dsh-sync', CONFLICTS_FILE)
    assert.equal(existsSync(file), true, 'inbox создан при конфликте')
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(parsed.version, 1)
    assert.equal(typeof parsed.updatedAt, 'string')
    const [item] = parsed.items
    assert.equal(item.id, id)
    assert.equal(item.projectId, PROJECT)
    assert.equal(item.kind, 'rule-owner')
    assert.equal(item.ownerDevice, 'device-home')
    assert.equal(item.localTail, 123)
    assert.equal(item.remoteTail, 456)
    assert.equal(item.status, 'open')
    assert.equal(item.resolution, null)
    assert.equal(item.pullOnly, false)
    // Содержимое логов и байты не храним — только длины/сообщение.
    assert.equal('bytes' in item, false)
    assert.equal('log' in item, false)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('inbox: детали расхождения сохраняются с ограничениями и попадают в снимок', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    await ingestPullConflicts(env.home, {
      conflictDetails: [{
        id,
        projectId: PROJECT,
        kind: 'divergence',
        localTail: 10,
        remoteTail: 20,
        baseEvents: 806,
        localEvents: 808,
        remoteEvents: 809,
        localAdded: 2,
        remoteAdded: 3,
        originDevice: 'device-laptop',
        originAt: '2026-12-18T08:51:30.000Z',
        lastLocal: { type: 'user/message', at: '2026-12-18T08:55:00.000Z', preview: 'Продолжи' },
        lastRemote: { type: 'tool/call', at: '2026-12-18T08:51:00.000Z', preview: 'x'.repeat(300) },
        unknown: 'не сохраняется',
      }],
    }, env.config)
    const saved = (await readConflicts(env.home)).items[0]
    assert.equal(saved.baseEvents, 806)
    assert.equal(saved.localEvents, 808)
    assert.equal(saved.remoteEvents, 809)
    assert.equal(saved.localAdded, 2)
    assert.equal(saved.remoteAdded, 3)
    assert.equal(saved.originDevice, 'device-laptop')
    assert.equal(saved.originAt, '2026-12-18T08:51:30.000Z')
    assert.equal(saved.lastLocal.preview, 'Продолжи')
    assert.equal(saved.lastRemote.preview.length, 140, 'фрагмент последнего события ограничен')
    assert.equal('unknown' in saved, false, 'лишние поля в inbox не попадают')
    const view = conflictsSnapshot(await readConflicts(env.home), env.config)
    const item = view.items.find(entry => entry.id === id)
    assert.ok(item, 'запись видна в снимке')
    assert.equal(item.baseEvents, 806)
    assert.equal(item.localAdded, 2)
    assert.equal(item.remoteAdded, 3)
    assert.equal(item.originDevice, 'device-laptop')
    assert.deepEqual(item.lastLocal, saved.lastLocal)
    assert.deepEqual(item.lastRemote, saved.lastRemote)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('inbox: повторный приём идемпотентен, закрытый конфликт не открывается снова', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const detail = { id, projectId: PROJECT, message: 'развилка', localTail: 1, remoteTail: 2 }
    await ingestPullConflicts(env.home, { conflictDetails: [detail] }, env.config)
    const again = await ingestPullConflicts(env.home, { conflictDetails: [detail] }, env.config)
    assert.equal(again.added, 0, 'второй приём не добавляет вторую запись')
    assert.equal(again.updated, 1, 'запись обновляется на месте')
    const inbox = await readConflicts(env.home)
    assert.equal(inbox.items.length, 1)

    assert.equal((await markConflictResolved(env.home, { id, projectId: PROJECT, resolution: 'local' })).ok, true)
    const afterResolve = await ingestPullConflicts(env.home, { conflictDetails: [detail] }, env.config)
    assert.equal(afterResolve.open, 0, 'закрытый конфликт остаётся закрытым')
    const reopened = await readConflicts(env.home)
    assert.equal(reopened.items[0].status, 'resolved')
    assert.equal(reopened.items[0].resolution, 'local')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('inbox: pullOnly-проект помечен, но не попадает в badgeIds', async () => {
  const env = await makeEnvironment({
    projects: {
      [PROJECT]: { path: PROJECT_PATH, title: PROJECT },
      harness: { path: PULL_ONLY_PATH, title: 'harness', pullOnly: true },
    },
  })
  try {
    const writableId = `session-${randomUUID()}`
    const pullOnlyId = `session-${randomUUID()}`
    await ingestPullConflicts(env.home, {
      conflictDetails: [
        { id: writableId, projectId: PROJECT, message: 'w', localTail: 1, remoteTail: 2 },
        { id: pullOnlyId, projectId: 'harness', message: 'p', localTail: 1, remoteTail: 2 },
      ],
    }, env.config)
    const inbox = await readConflicts(env.home)
    const view = conflictsSnapshot(inbox, env.config)
    assert.equal(view.open, 2, 'оба конфликта видны в центре')
    assert.deepEqual(view.badgeIds, [writableId], 'только writable красит строку')
    const pullOnlyItem = view.items.find(item => item.id === pullOnlyId)
    assert.equal(pullOnlyItem.pullOnly, true, 'пометка «только приём» в записи')
    assert.equal(view.items.find(item => item.id === writableId).pullOnly, false)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('conflictsSnapshot: человеческое название сессии попадает в снимок', () => {
  const inbox = {
    version: 1,
    items: [{
      id: 'session-abcdef12-3456-7890-abcd-ef1234567890',
      title: 'Плагин Задача',
      projectId: PROJECT,
      kind: 'rule-owner',
      status: 'open',
      at: '2026-12-08T22:52:00.000Z',
    }],
  }
  const view = conflictsSnapshot(inbox, { projects: { [PROJECT]: { path: '/tmp/project' } } })
  assert.equal(view.items[0].title, 'Плагин Задача', 'title не теряется в снимке')
})

test('inbox: старые resolved вытесняются, лимит и сеть', async () => {
  const now = Date.now()
  const items = []
  for (let index = 0; index < CONFLICTS_LIMIT + 5; index += 1) {
    items.push({ id: `session-old-${index}`, projectId: PROJECT, kind: 'divergence', status: 'resolved', resolution: 'local', resolvedAt: new Date(now + index).toISOString() })
  }
  items.push({ id: 'session-open', projectId: PROJECT, kind: 'divergence', status: 'open', at: new Date(now).toISOString() })
  const pruned = pruneInbox(items, { now })
  assert.ok(pruned.length <= CONFLICTS_LIMIT, 'лимит inbox соблюдается')
  assert.ok(pruned.some(item => item.id === 'session-open'), 'открытые важнее закрытых')
  // Старое resolved (за TTL) удаляется полностью.
  const stale = pruneInbox([
    { id: 'session-stale', projectId: PROJECT, kind: 'divergence', status: 'resolved', resolvedAt: new Date(now - RESOLVED_TTL_MS - 1000).toISOString() },
    { id: 'session-fresh', projectId: PROJECT, kind: 'divergence', status: 'open' },
  ], { now })
  assert.deepEqual(stale.map(item => item.id), ['session-fresh'])
  assert.equal(conflictKey({ id: 'session-x', projectId: 'p' }), conflictKey({ projectId: 'p', id: 'session-x' }))
})

test('inbox: валидация запроса разрешения и заметка об ошибке', async () => {
  const env = await makeEnvironment()
  try {
    assert.equal(validateResolutionRequest(emptyInbox(), { id: '', projectId: PROJECT, resolution: 'local' }).code, 'bad-request')
    assert.equal(validateResolutionRequest(emptyInbox(), { id: 'session-x', projectId: PROJECT, resolution: 'bogus' }).code, 'bad-resolution')
    const notFound = validateResolutionRequest(emptyInbox(), { id: 'session-x', projectId: PROJECT, resolution: 'local' })
    assert.equal(notFound.ok, false)
    assert.equal(notFound.code, 'not-found')

    const { id } = await seedConflict(env)
    const inbox = await readConflicts(env.home)
    const valid = validateResolutionRequest(inbox, { id, projectId: PROJECT, resolution: 'fork' })
    assert.equal(valid.ok, true)
    assert.equal(valid.item.id, id)
    // Неизвестный статус — 400-причина, а не молчаливое закрытие.
    inbox.items[0].status = 'weird'
    await writeConflicts(env.home, inbox)
    const badStatus = validateResolutionRequest(await readConflicts(env.home), { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(badStatus.code, 'bad-status')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('inbox: markConflictResolved идемпотентен, ошибка возвращается заметкой', async () => {
  const env = await makeEnvironment()
  try {
    const { id } = await seedConflict(env)
    const first = await markConflictResolved(env.home, { id, projectId: PROJECT, resolution: 'fork', note: 'копия создана' })
    assert.equal(first.ok, true)
    assert.equal(first.alreadyResolved, false)
    assert.equal((await readConflicts(env.home)).items[0].resolutionNote, 'копия создана')
    const second = await markConflictResolved(env.home, { id, projectId: PROJECT, resolution: 'remote' })
    assert.equal(second.ok, true)
    assert.equal(second.alreadyResolved, true, 'повтор не меняет выбор')
    assert.equal((await readConflicts(env.home)).items[0].resolution, 'fork')

    await seedConflict(env, { id })
    await noteConflictError(env.home, { id, projectId: PROJECT, message: 'сессия открыта в DSH' })
    const after = await readConflicts(env.home)
    assert.equal(after.items.find(item => item.id === id).status, 'open', 'ошибка не закрывает конфликт')
    assert.equal(after.items.find(item => item.id === id).lastError, 'сессия открыта в DSH')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('last-run.conflictIds пересчитывается по открытым конфликтам inbox', async () => {
  const env = await makeEnvironment()
  try {
    const { id } = await seedConflict(env)
    await seedLastRun(env, ['stale-id'])
    const synced = await syncConflictBadge(env.home, env.config)
    assert.deepEqual(synced.badgeIds, [id])
    const last = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.deepEqual(last.conflictIds, [id], 'бейдж строится по открытым конфликтам')
    assert.equal(last.conflictsOpen, 1)
    // Закрыли — бейдж очищается.
    await markConflictResolved(env.home, { id, projectId: PROJECT, resolution: 'local' })
    await syncConflictBadge(env.home, env.config)
    const cleared = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.deepEqual(cleared.conflictIds, [])
    assert.deepEqual(cleared.conflictDetails, [], '/sessions не красит закрытый конфликт')
    assert.equal(cleared.conflictsOpen, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 2. маршруты: GET и разрешения -----------------------------------------

test('GET /conflicts: только чтение, открытые записи и счётчики', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const empty = await boot.get('/api/dsh-sync/conflicts')
    assert.equal(empty.status, 200)
    assert.equal(empty.body.ok, true)
    assert.equal(empty.body.readOnly, true)
    assert.equal(empty.body.open, 0)
    assert.equal(existsSync(join(env.home, 'dsh-sync', CONFLICTS_FILE)), false, 'GET не создаёт файл')

    await seedConflict(env)
    const view = await boot.get('/api/dsh-sync/conflicts')
    assert.equal(view.body.open, 1)
    assert.equal(view.body.items.length, 1)
    assert.deepEqual(view.body.resolutions, ['local', 'remote', 'fork'])
    assert.equal(view.body.items[0].kind, 'divergence')
    // /state тоже отдаёт снимок центра конфликтов.
    const state = await boot.call('/api/dsh-sync/state')
    assert.equal(state.body.conflicts.open, 1)
    assert.equal(state.body.conflicts.items.length, 1)
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve local: локальная версия остаётся, конфликт закрыт, повтор идемпотентен', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    await ingestPullConflicts(env.home, { conflictDetails: [{ id, projectId: PROJECT, message: 'развилка', localTail: 5, remoteTail: 6 }] }, env.config)
    await seedLastRun(env, [id])
    const localBefore = await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME))

    const result = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(result.body.ok, true)
    assert.equal(result.body.alreadyResolved, false)
    assert.equal(result.body.open, 0)
    // Локальный файл не тронут, зеркало перезаписано локальной версией,
    // старая зеркальная копия сохранена в бэкап.
    const localAfter = await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME))
    assert.deepEqual(localAfter, localBefore, 'локальная версия не изменена')
    assert.ok((await backupChain(env.home, id)).length > 0, 'бэкап старой зеркальной копии сделан')

    const repeat = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(repeat.status, 200)
    assert.equal(repeat.body.alreadyResolved, true)
    const last = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.deepEqual(last.conflictIds, [], 'после разрешения бейдж очищен')
    const state = await boot.call('/api/dsh-sync/state')
    assert.equal(state.body.conflicts.open, 0)
    // /sessions больше не помечает закрытый конфликт: бейдж строится по
    // открытым деталям inbox, а их после разрешения нет.
    const sessions = await boot.call('/api/dsh-sync/sessions')
    const row = (sessions.body.sessions ?? []).find(item => item.id === id)
    if (row !== undefined) assert.notEqual(row.badge, 'conflict', 'строка больше не «конфликт»')
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve remote: принимает версию из зеркала с бэкапом, конфликт закрыт', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    await ingestPullConflicts(env.home, { conflictDetails: [{ id, projectId: PROJECT, message: 'развилка', localTail: 5, remoteTail: 6 }] }, env.config)
    await seedLastRun(env, [id])
    const result = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'remote' })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(result.body.ok, true)
    assert.equal(result.body.changed, true, 'локальная версия заменена')
    assert.notEqual(result.body.backup, '', 'бэкап локальной копии сделан')
    assert.ok(existsSync(result.body.backup), 'файл бэкапа существует')
    assert.ok((await backupChain(env.home, id)).length > 0, 'бэкап лежит в dsh-sync/backups')
    // Локальный лог теперь содержит удалённую версию.
    const localBytes = await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME))
    const { tail } = splitLog(localBytes)
    const text = Buffer.from(decodeTail(tail)).toString('utf8')
    assert.match(text, /remote-version/, 'принята версия из зеркала')
    assert.equal(result.body.open, 0)
    const inbox = await readConflicts(env.home)
    assert.equal(inbox.items[0].status, 'resolved')
    assert.equal(inbox.items[0].resolution, 'remote')
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve remote на устройстве-владельце: 400 owner-protected, конфликт открыт', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    const rules = emptyRules()
    rules.sessions[normalizeRuleId(id)] = { ownerDevice: OWN_DEVICE, updatedAt: new Date().toISOString() }
    await writeSessionRules(env.home, rules)
    await ingestPullConflicts(env.home, { conflictDetails: [{ id, projectId: PROJECT, kind: 'rule-owner', ownerDevice: OWN_DEVICE, message: 'правило владельца', localTail: 5, remoteTail: 6 }] }, env.config)
    const result = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'remote' })
    assert.equal(result.status, 400)
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'owner-protected')
    assert.match(result.body.message, /владелец/)
    assert.equal(result.body.open, 1, 'конфликт остаётся открытым')
    const inbox = await readConflicts(env.home)
    assert.equal(inbox.items[0].status, 'open')
    assert.match(inbox.items[0].lastError, /владелец/)
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve remote: повреждённый лог в зеркале (logHash) — 400 integrity, без записи', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    const mirrorDir = join(env.repoDir, 'sessions', PROJECT, id)
    await writeFile(join(mirrorDir, 'session.json'), `${JSON.stringify({ logHash: 'deadbeefdeadbeef' })}\n`, 'utf8')
    await ingestPullConflicts(env.home, { conflictDetails: [{ id, projectId: PROJECT, kind: 'integrity', message: 'битая копия', localTail: 5, remoteTail: 6 }] }, env.config)
    const localBefore = await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME))
    const result = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'remote' })
    assert.equal(result.status, 400)
    assert.equal(result.body.code, 'integrity')
    const localAfter = await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME))
    assert.deepEqual(localAfter, localBefore, 'локальный лог не перезаписан')
    assert.equal((await readConflicts(env.home)).items[0].status, 'open')
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve fork: создаёт копию с новым id и parentSession, локальная не тронута', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    const localBefore = await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME))
    await ingestPullConflicts(env.home, { conflictDetails: [{ id, projectId: PROJECT, kind: 'forbid-fork', message: 'развилка запрещена', localTail: 5, remoteTail: 6 }] }, env.config)
    const result = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'fork' })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(result.body.ok, true)
    assert.equal(result.body.changed, true)
    assert.match(String(result.body.forkId), /^session-/)
    const forkDir = localSessionDir(env.home, PROJECT_PATH, result.body.forkId)
    assert.equal(existsSync(join(forkDir, LOG_NAME)), true, 'копия-форк записана локально')
    const forkBytes = await readFile(join(forkDir, LOG_NAME))
    const { header, tail } = splitLog(forkBytes)
    assert.equal(header.id, result.body.forkId)
    assert.equal(header.parentSession, id, 'копия ссылается на источник')
    assert.equal(header.cwd, PROJECT_PATH, 'путь переписан на локальный')
    assert.match(Buffer.from(decodeTail(tail)).toString('utf8'), /remote-version/)
    // Локальная версия осталась нетронутой.
    assert.deepEqual(await readFile(join(localSessionDir(env.home, PROJECT_PATH, id), LOG_NAME)), localBefore)
    assert.equal(result.body.open, 0)
    // Повтор действия — идемпотентно (уже разрешено).
    const repeat = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'fork' })
    assert.equal(repeat.body.alreadyResolved, true)
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve: неизвестный id и неизвестное разрешение — 400', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const unknown = await boot.call('/api/dsh-sync/conflicts/resolve', { id: 'session-nope', projectId: PROJECT, resolution: 'local' })
    assert.equal(unknown.status, 400)
    assert.equal(unknown.body.code, 'not-found')
    const { id } = await seedConflict(env)
    const bad = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'merge' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'bad-resolution')
    const empty = await boot.call('/api/dsh-sync/conflicts/resolve', {})
    assert.equal(empty.status, 400)
    assert.equal(empty.body.code, 'bad-request')
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('POST resolve: занятое зеркало — 409 busy, конфликт остаётся открытым', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  const previousWait = process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
  let lock
  try {
    const id = await seedDivergence(env)
    await ingestPullConflicts(env.home, { conflictDetails: [{ id, projectId: PROJECT, message: 'развилка', localTail: 5, remoteTail: 6 }] }, env.config)
    process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = '250'
    lock = await acquireLock(join(env.home, 'dsh-sync'), 'test-holder')
    assert.ok(lock, 'тестовый лок взят')
    const result = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'fork' })
    assert.equal(result.status, 409)
    assert.equal(result.body.busy, true)
    assert.equal(result.body.code, 'mirror/busy')
    assert.equal((await readConflicts(env.home)).items[0].status, 'open', 'busy не считается ошибкой разрешения')
  } finally {
    if (lock !== undefined) {
      try {
        await lock.release()
      } catch {
        // лок уже снят
      }
    }
    if (previousWait === undefined) delete process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
    else process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = previousWait
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 3. наполнение inbox после pull ----------------------------------------

test('pull через host-маршрут: summary.conflictDetails попадает в inbox', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    // forbidFork-правило: pull зафиксирует конфликт и не создаст копию сам —
    // решение остаётся за пользователем в центре конфликтов.
    const rules = emptyRules()
    rules.sessions[normalizeRuleId(id)] = { forbidFork: true, updatedAt: new Date().toISOString() }
    await writeSessionRules(env.home, rules)

    const run = await boot.call('/api/dsh-sync/run', { action: 'pull' })
    assert.equal(run.status, 200)
    assert.equal(run.body.ok, true, JSON.stringify(run.body).slice(0, 300))
    const inbox = await readConflicts(env.home)
    assert.equal(inbox.items.length, 1, 'конфликт приёма попал в inbox')
    assert.equal(inbox.items[0].id, id)
    assert.equal(inbox.items[0].projectId, PROJECT)
    assert.equal(inbox.items[0].kind, 'forbid-fork')
    assert.equal(inbox.items[0].status, 'open')
    // last-run сохранил детали и отфильтрованный бейдж (writable-проект).
    const last = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.equal(Array.isArray(last.conflictDetails), true)
    assert.ok(last.conflictDetails.some(item => item.id === id))
    assert.deepEqual(last.conflictIds, [id])
    // GET сразу видит конфликт.
    const view = await boot.get('/api/dsh-sync/conflicts')
    assert.equal(view.body.open, 1)
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: повреждённая копия из зеркала — конфликт integrity в inbox', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const mirrorDir = await writeMirror(env, id, sessionLog(id, 'corrupt-me', canonicalCwd(PROJECT)))
    // Локальной копии нет: плохой лог пытались бы импортировать, но logHash
    // не совпал — в стор не попадёт, а в конфликтах будет запись integrity.
    await writeFile(join(mirrorDir, 'session.json'), `${JSON.stringify({ logHash: 'deadbeef' })}\n`, 'utf8')
    const summary = await pull({ home: env.home, config: env.config })
    assert.equal(summary.verify?.mismatchedCount, 1, 'сверка увидела повреждение')
    const detail = (summary.conflictDetails ?? []).find(item => item.id === id && item.kind === 'integrity')
    assert.ok(detail, 'деталь конфликта integrity в сводке приёма')
    assert.equal(detail.projectId, PROJECT)
    assert.equal(existsSync(localSessionDir(env.home, PROJECT_PATH, id)), false, 'битая копия не импортирована')
    const stats = await ingestPullConflicts(env.home, summary, env.config)
    assert.equal(stats.open, 1)
    const inbox = await readConflicts(env.home)
    assert.equal(inbox.items[0].kind, 'integrity')
    assert.equal(inbox.items[0].status, 'open')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('разрешённый конфликт не возвращается в бейдж после повторного pull', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = await seedDivergence(env)
    const rules = emptyRules()
    rules.sessions[normalizeRuleId(id)] = { forbidFork: true, updatedAt: new Date().toISOString() }
    await writeSessionRules(env.home, rules)
    const first = await boot.call('/api/dsh-sync/run', { action: 'pull' })
    assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 300))
    assert.equal((await readConflicts(env.home)).items.length, 1)
    const resolved = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(resolved.body.ok, true)

    // Повторный приём снова видит расхождение (локальная версия не менялась),
    // но пользователь уже выбрал «оставить моё» — бейдж не возвращается.
    const second = await boot.call('/api/dsh-sync/run', { action: 'pull' })
    assert.equal(second.body.ok, true, JSON.stringify(second.body).slice(0, 300))
    const inbox = await readConflicts(env.home)
    assert.equal(inbox.items.length, 1)
    assert.equal(inbox.items[0].status, 'resolved', 'закрытый конфликт не открывается снова')
    const last = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.deepEqual(last.conflictIds, [], 'строка не подсвечивается после разрешения')
    assert.deepEqual(last.conflictDetails, [])
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('sync-child pull: last-run.conflictDetails доступны host-части', async () => {  const env = await makeEnvironment()
  try {
    const id = await seedDivergence(env)
    const rules = emptyRules()
    rules.sessions[normalizeRuleId(id)] = { forbidFork: true, updatedAt: new Date().toISOString() }
    await writeSessionRules(env.home, rules)
    const script = fileURLToPath(new URL('../lib/sync-child.mjs', import.meta.url))
    const child = spawnSync(process.execPath, [script, 'pull'], {
      env: { ...process.env, DSH_HOME: env.home },
      encoding: 'utf8',
      timeout: 120_000,
    })
    assert.equal(child.status, 0, `дочерний процесс завершился: ${child.stderr}`)
    const lastRun = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.ok(Array.isArray(lastRun.conflictDetails), 'детали конфликтов в last-run')
    const detail = lastRun.conflictDetails.find(item => item.id === id)
    assert.ok(detail, 'конфликт этой сессии сохранён')
    assert.equal(detail.projectId, PROJECT)
    assert.equal(typeof detail.localTail, 'number')
    assert.equal(typeof detail.remoteTail, 'number')
    assert.equal('bytes' in detail, false, 'содержимое логов не сохраняется')
    // Host-часть по этому полю заполняет inbox.
    const stats = await ingestPullConflicts(env.home, { conflictDetails: lastRun.conflictDetails }, env.config)
    assert.equal(stats.open, 1)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
