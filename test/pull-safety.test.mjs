/**
 * Инцидент 01.12: pull с pullOnly-алиасом затёр локальный DSH HOME старой
 * копией из другого зеркала и host переписал workspace.json без двух id.
 *
 * Тесты-защиты:
 * 1) кросс-зеркальный выбор копии при импорте: локального файла нет, и если в
 *    другом проекте зеркала (включая pullOnly) тот же session id полнее —
 *    импортируется полная копия, а в summary появляется warning;
 * 2) локальный полный лог никогда не затирается зеркальным префиксом
 *    (старой копией): файл остаётся байт-в-байт, stats.ahead растёт;
 * 3) любая перезапись существующего локального лога оставляет бэкап в
 *    `dsh-sync/backups/<stamp>/<project>/<id>.zstd`;
 * 4) workspace.json: снимок до pull и union после — пропавшие sessionIds
 *    возвращаются с бэкапом и warning, dry-run не пишет файл.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'

import { canonicalCwd, defaultConfig } from '../lib/config.mjs'
import { localSessionDir, splitLog } from '../lib/store.mjs'
import { logCompleteness, pull, rankLogCopies } from '../lib/sync.mjs'
import {
  restoreWorkspaceSessionIds,
  snapshotWorkspaceStore,
  WORKSPACE_STORE,
} from '../lib/workspace.mjs'

// --- helpers ---------------------------------------------------------------

const PROJECT_B = process.platform === 'win32' ? 'J:\\Harness' : '/home/user/harness'

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function makeLog(header, events = []) {
  return Buffer.concat([frame(header), ...events.map(event => frame(event))])
}

function appendEvents(bytes, events) {
  return Buffer.concat([bytes, ...events.map(event => frame(event))])
}

function headerFor(cwd, id) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

const localLog = (home, path, id) => join(localSessionDir(home, path, id), 'session.v4.jsonl.zstd')
const mirrorLog = (config, projectId, id) => join(config.repoDir, 'sessions', projectId, id, 'session.v4.jsonl.zstd')

async function writeLocalSession(home, path, id, bytes) {
  const file = localLog(home, path, id)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, bytes)
  return file
}

async function writeMirrorSession(config, projectId, id, bytes) {
  const file = mirrorLog(config, projectId, id)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, bytes)
  return file
}

async function makeEnvironment(prefix = 'pull-safety') {
  const root = await mkdtemp(join(tmpdir(), `dsh-${prefix}-`))
  const home = join(root, 'home')
  const shared = join(root, 'shared')
  await mkdir(home, { recursive: true })
  await mkdir(shared, { recursive: true })
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-home', repoDir: shared }
  return { root, home, shared, config }
}

/** Стор DSH с рабочими пространствами: как его пишет host. */
async function writeWorkspaceStore(home, workspaces, global = {}) {
  const tables = { workspaces: {} }
  for (const workspace of workspaces) {
    tables.workspaces[workspace.id] = {
      path: workspace.path,
      title: workspace.title,
      sessionIds: workspace.sessionIds,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-02T00:00:00.000Z',
    }
  }
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, WORKSPACE_STORE), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: 'ws-a',
      workspaceIds: workspaces.map(workspace => workspace.id),
      pinnedSessionIds: ['session-pinned'],
      archivedSessionIds: ['session-archived'],
      ...global,
    },
    tables,
  }, null, 2))
}

const workspaceIds = async (home) => {
  const parsed = JSON.parse(await readFile(join(home, WORKSPACE_STORE), 'utf8'))
  return parsed.tables.workspaces['ws-a'].sessionIds
}

const workspaceBackups = async (home) => {
  try {
    return (await readdir(join(home, 'storages'))).filter(name => name.startsWith('workspace.json.before-pull-'))
  } catch {
    return []
  }
}

/** Каталог бэкапа логов этого прогона: <home>/dsh-sync/backups/<stamp>/<project>/<id>.zstd */
async function findLogBackup(home, projectId, id) {
  const root = join(home, 'dsh-sync', 'backups')
  if (!existsSync(root)) return undefined
  for (const stampDir of await readdir(root)) {
    const file = join(root, stampDir, projectId, `${id}.zstd`)
    if (existsSync(file)) return file
  }
  return undefined
}

// --- 1. кросс-зеркальный выбор копии при импорте ---------------------------

test('импорт: полная копия из другого зеркала побеждает короткую из pullOnly-алиаса', async () => {
  const env = await makeEnvironment('cross-full')
  try {
    // pullOnly-алиас идёт первым: без выбора из него принялась бы короткая копия.
    env.config.projects = {
      'home-alias': { path: PROJECT_B, title: 'home-alias', pullOnly: true },
      harness: { path: PROJECT_B, title: 'harness' },
    }
    const id = `session-${randomUUID()}`
    const short = makeLog(headerFor(canonicalCwd('home-alias'), id), [{ type: 'text', seq: 0 }])
    const full = makeLog(headerFor(canonicalCwd('harness'), id), [
      { type: 'text', seq: 0 },
      { type: 'text', seq: 1 },
      { type: 'text', seq: 2 },
      { type: 'text', seq: 3 },
    ])
    await writeMirrorSession(env.config, 'home-alias', id, short)
    await writeMirrorSession(env.config, 'harness', id, full)

    const result = await pull({ home: env.home, config: env.config })

    assert.equal(result.imported, 1, 'сессия принята один раз')
    const imported = await readFile(localLog(env.home, PROJECT_B, id))
    assert.deepEqual(splitLog(imported).tail, splitLog(full).tail, 'импортирована полная копия, а не префикс')
    assert.equal(splitLog(imported).header.cwd, PROJECT_B, 'заголовок remap\'нут на локальный путь')

    assert.equal(Array.isArray(result.crossMirrorChosen), true, 'выбор копии виден в summary')
    assert.equal(result.crossMirrorChosen.length, 1)
    const chosen = result.crossMirrorChosen[0]
    assert.equal(chosen.id, id)
    assert.equal(chosen.fromProject, 'harness', 'полная копия пришла из основного зеркала')
    assert.equal(chosen.project, 'home-alias', 'текущий проект виден для контекста')
    assert.equal(chosen.events, 4)
    assert.equal(chosen.size, full.length)
    assert.equal(typeof result.warning, 'string')
    assert.match(result.warning, /полнее/)
    assert.match(result.warning, /harness/)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('импорт: если текущая копия полнее, ничего не меняется и warning нет', async () => {
  const env = await makeEnvironment('cross-current')
  try {
    env.config.projects = {
      'home-alias': { path: PROJECT_B, title: 'home-alias', pullOnly: true },
      harness: { path: PROJECT_B, title: 'harness' },
    }
    const id = `session-${randomUUID()}`
    const short = makeLog(headerFor(canonicalCwd('harness'), id), [{ type: 'text', seq: 0 }])
    const full = makeLog(headerFor(canonicalCwd('home-alias'), id), [
      { type: 'text', seq: 0 },
      { type: 'text', seq: 1 },
      { type: 'text', seq: 2 },
    ])
    await writeMirrorSession(env.config, 'home-alias', id, full)
    await writeMirrorSession(env.config, 'harness', id, short)

    const result = await pull({ home: env.home, config: env.config })

    assert.equal(result.imported, 1)
    assert.equal(result.crossMirrorChosen, undefined, 'копия не менялась — нет записи о выборе')
    assert.equal(result.warning ?? '', '', 'ложного warning нет')
    const imported = await readFile(localLog(env.home, PROJECT_B, id))
    assert.deepEqual(splitLog(imported).tail, splitLog(full).tail, 'принята полная текущая копия')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('полнота лога: события и декодированные байты, при равенстве — свежее время', () => {
  const header = headerFor('/work/x', 'session-rank')
  const short = makeLog(header, [{ seq: 0 }])
  const full = appendEvents(short, [{ seq: 1 }, { seq: 2 }])

  assert.deepEqual(logCompleteness(short), { events: 1, bytes: 10, readable: true })
  assert.deepEqual(logCompleteness(full), { events: 3, bytes: 30, readable: true })

  const ranked = rankLogCopies([
    { projectId: 'old', bytes: full, time: 1000 },
    { projectId: 'new', bytes: full, time: 2000 },
  ])
  assert.equal(ranked[0].candidate.projectId, 'new', 'при равенстве побеждает свежая копия')
  assert.deepEqual(ranked.map(item => item.score.events), [3, 3])

  const withAhead = rankLogCopies([
    { projectId: 'short', bytes: short, time: 5000 },
    { projectId: 'full', bytes: full, time: 1000 },
  ])
  assert.equal(withAhead[0].candidate.projectId, 'full', 'полнота важнее времени')
})

// --- 2. локальный полный лог не затирается зеркальным префиксом -------------

test('локальный полный лог не затирается старой копией-префиксом: файл байт-в-байт, ahead++', async () => {
  const env = await makeEnvironment('local-full')
  try {
    env.config.projects = { harness: { path: PROJECT_B, title: 'harness' } }
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(PROJECT_B, id), [{ type: 'text', seq: 0 }, { type: 'text', seq: 1 }])
    const localFull = appendEvents(base, [{ type: 'text', seq: 2 }])
    const localFile = await writeLocalSession(env.home, PROJECT_B, id, localFull)
    // В зеркале — старая копия: её хвост является префиксом локального.
    await writeMirrorSession(env.config, 'harness', id, base)

    const before = await stat(localFile)
    const result = await pull({ home: env.home, config: env.config })

    assert.equal(result.ahead, 1, 'локальный лог впереди зеркала')
    assert.equal(result.updated, 0, 'перезаписи не было')
    assert.equal(result.imported, 0)
    const projectStats = result.projects.find(item => item.id === 'harness')
    assert.equal(projectStats.ahead, 1, 'счётчик проекта видит ahead')
    const after = await readFile(localFile)
    assert.deepEqual(after, localFull, 'локальный файл остался байт-в-байт')
    assert.equal((await stat(localFile)).mtimeMs, before.mtimeMs, 'файл не перезаписывался')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'backups')), false, 'записи не было — бэкап не нужен')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 3. бэкап перед любой перезаписью ---------------------------------------

test('перезапись существующего лога (fast-forward) оставляет бэкап старой копии', async () => {
  const env = await makeEnvironment('backup')
  try {
    env.config.projects = { harness: { path: PROJECT_B, title: 'harness' } }
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(PROJECT_B, id), [{ type: 'text', seq: 0 }])
    const localFile = await writeLocalSession(env.home, PROJECT_B, id, base)
    const remote = appendEvents(makeLog(headerFor(canonicalCwd('harness'), id), [{ type: 'text', seq: 0 }]), [
      { type: 'text', seq: 1 },
      { type: 'text', seq: 2 },
    ])
    await writeMirrorSession(env.config, 'harness', id, remote)

    const result = await pull({ home: env.home, config: env.config })

    assert.equal(result.updated, 1, 'лог обновлён fast-forward')
    const backup = await findLogBackup(env.home, 'harness', id)
    assert.ok(backup !== undefined, 'бэкап существует по пути dsh-sync/backups/<stamp>/<project>/<id>.zstd')
    assert.deepEqual(await readFile(backup), base, 'в бэкапе ровно прежние байты локального лога')
    const updated = await readFile(localFile)
    assert.deepEqual(splitLog(updated).tail, splitLog(remote).tail, 'локальный лог получил события зеркала')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 4. страховка workspace.json -------------------------------------------

test('workspace.json: пропавшие sessionIds возвращаются union\'ом, с бэкапом и без BOM', async () => {
  const env = await makeEnvironment('ws-restore')
  try {
    const store = join(env.home, WORKSPACE_STORE)
    await writeWorkspaceStore(env.home, [{ id: 'ws-a', path: PROJECT_B, title: 'Harness', sessionIds: ['session-a', 'session-b'] }])
    // Снимок «до pull».
    const snapshot = await snapshotWorkspaceStore(env.home)
    assert.equal(snapshot.found, true)
    assert.deepEqual(snapshot.workspaces.get('ws-a'), ['session-a', 'session-b'])

    // «Host переписал» файл без session-b; пишем с BOM — проверяем и его отсутствие в результате.
    const damaged = JSON.parse(await readFile(store, 'utf8'))
    damaged.tables.workspaces['ws-a'].sessionIds = ['session-a', 'session-c']
    await writeFile(store, `\uFEFF${JSON.stringify(damaged, null, 2)}`)

    const restored = await restoreWorkspaceSessionIds({ home: env.home, snapshot })

    assert.equal(restored.changed, true)
    assert.deepEqual(restored.restoredIds, ['session-b'], 'возвращён только потерянный id')
    assert.deepEqual(await workspaceIds(env.home), ['session-a', 'session-c', 'session-b'], 'union: ничего не удалено')
    const parsed = JSON.parse(await readFile(store, 'utf8'))
    assert.equal(parsed.global.pinnedSessionIds[0], 'session-pinned', 'другие поля не тронуты')
    assert.equal(parsed.global.defaultWorkspaceId, 'ws-a')
    assert.equal(parsed.tables.workspaces['ws-a'].createdAt, '2026-11-01T00:00:00.000Z')

    const raw = await readFile(store)
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, 'BOM в результате нет')

    const backups = await workspaceBackups(env.home)
    assert.equal(backups.length, 1, 'рядом оставлен бэкап workspace.json.before-pull-<stamp>')
    const backupRaw = await readFile(join(env.home, 'storages', backups[0]))
    assert.equal(backupRaw[0] === 0xef && backupRaw[1] === 0xbb && backupRaw[2] === 0xbf, true, 'бэкап — ровно прежние байты (с BOM)')
    const backupParsed = JSON.parse(backupRaw.toString('utf8').replace(/^\uFEFF/, ''))
    assert.deepEqual(backupParsed.tables.workspaces['ws-a'].sessionIds, ['session-a', 'session-c'], 'бэкап хранит состояние до восстановления')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('workspace.json: восстановление не пишет, если структуры нет или потерь нет', async () => {
  const env = await makeEnvironment('ws-noop')
  try {
    // Нет стора — тихо.
    const missing = await snapshotWorkspaceStore(env.home)
    assert.equal(missing.found, false)
    const noop = await restoreWorkspaceSessionIds({ home: env.home, snapshot: missing })
    assert.equal(noop.changed, false)
    assert.equal(existsSync(join(env.home, WORKSPACE_STORE)), false, 'файл не создаётся')

    // Стор есть, потерь нет — файл не переписывается и бэкап не появляется.
    await writeWorkspaceStore(env.home, [{ id: 'ws-a', path: PROJECT_B, title: 'Harness', sessionIds: ['session-a'] }])
    const snapshot = await snapshotWorkspaceStore(env.home)
    const before = await readFile(join(env.home, WORKSPACE_STORE))
    const same = await restoreWorkspaceSessionIds({ home: env.home, snapshot })
    assert.equal(same.changed, false)
    assert.deepEqual(await readFile(join(env.home, WORKSPACE_STORE)), before, 'файл байт-в-байт')
    assert.deepEqual(await workspaceBackups(env.home), [], 'бэкап не нужен')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull в dry-run не трогает workspace.json и не создаёт бэкапов', async () => {
  const env = await makeEnvironment('ws-dry')
  try {
    env.config.projects = { harness: { path: PROJECT_B, title: 'harness' } }
    await writeWorkspaceStore(env.home, [{ id: 'ws-a', path: PROJECT_B, title: 'Harness', sessionIds: ['session-a'] }])
    const store = join(env.home, WORKSPACE_STORE)
    const before = await readFile(store)
    const id = `session-${randomUUID()}`
    await writeMirrorSession(env.config, 'harness', id, makeLog(headerFor(canonicalCwd('harness'), id), [{ type: 'text', seq: 0 }]))

    const result = await pull({ home: env.home, config: env.config, dryRun: true })

    assert.equal(result.imported, 1, 'dry-run считает импорт')
    assert.deepEqual(await readFile(store), before, 'workspace.json в dry-run не переписан')
    assert.deepEqual(await workspaceBackups(env.home), [], 'бэкапов workspace.json нет')
    assert.equal(existsSync(localLog(env.home, PROJECT_B, id)), false, 'dry-run ничего не импортирует на диск')

    // Обычный pull без потерь тоже не должен ничего переписывать.
    const real = await pull({ home: env.home, config: env.config })
    assert.equal(real.imported, 1)
    assert.equal(real.workspaceRestored, undefined, 'потерь не было — восстановления нет')
    assert.deepEqual(await readFile(store), before, 'workspace.json не изменился без потерь')
    assert.deepEqual(await workspaceBackups(env.home), [], 'бэкап без потерь не создаётся')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
