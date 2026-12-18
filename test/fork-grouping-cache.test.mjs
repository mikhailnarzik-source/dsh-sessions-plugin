/**
 * Названия и группировка после синхронизации.
 *
 * Проверяем два регресса:
 * 1. После pull (импорт/переименование) кеш проекций DSH сохраняет/обновляет
 *    title — иначе холодный список показывает «Без названия» до открытия.
 * 2. Расхождение версий больше не создаёт автофорк-дубль: локальная ветка
 *    остаётся, а конфликт попадает в inbox центра конфликтов. Ручной fork
 *    по-прежнему привязывается к пространству и получает отличимое имя.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { listLocalSessions, localSessionDir } from '../lib/store.mjs'
import { createForkFromRemote, pull, push } from '../lib/sync.mjs'
import { ingestPullConflicts, readConflicts } from '../lib/conflicts.mjs'
import { projectionCacheFile, writeProjectionCacheAfterWrite } from '../lib/projection-cache.mjs'
import { decodeFrame, frameSlices } from '../lib/frames.mjs'
import { repairProjectionTitles } from '../index.js'

const PROJECT = 'alpha'
const PATH_A = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
const PATH_B = process.platform === 'win32' ? 'D:\\projects\\alpha' : '/home/user/alpha'
const LOG_NAME = 'session.v4.jsonl.zstd'

function frameOf(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function headerFor(cwd, id, extra = {}) {
  return { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd, isSeeded: false, delegationDepth: 0, ...extra }
}

function makeLog(header, events = []) {
  return Buffer.concat([frameOf(header), ...events.map(frameOf)])
}

function appendEvent(bytes, event) {
  return Buffer.concat([bytes, frameOf(event)])
}

function baseEvents() {
  return [
    { type: 'user/message', seq: 0, time: 1000, data: { content: [{ type: 'text', text: 'привет' }], source: { kind: 'user' } } },
    { type: 'session/title', seq: 1, time: 1100, data: { title: 'Первое имя', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'turn/start', seq: 2, time: 1200, data: {} },
    { type: 'text', seq: 3, time: 1300, data: { text: 'ответ' } },
  ]
}

function lastEventOf(bytes) {
  const slices = frameSlices(bytes)
  const text = decodeFrame(bytes, ...slices[slices.length - 1]).toString('utf8')
  const lines = text.split('\n').filter(line => line.trim() !== '')
  return JSON.parse(lines[lines.length - 1])
}

async function writeLocal(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function readCache(home, id) {
  return JSON.parse(await readFile(projectionCacheFile(home, id), 'utf8'))
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fork-grouping-'))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const shared = join(root, 'shared')
  await mkdir(homeA, { recursive: true })
  await mkdir(homeB, { recursive: true })
  await mkdir(shared, { recursive: true })
  const configA = { ...defaultConfig(homeA), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  configA.projects = { [PROJECT]: { path: PATH_A, title: PROJECT } }
  configA.workspace = { enabled: false }
  configA.profile = { enabled: false }
  configA.attachments = false
  configA.autoSync = { enabled: false, version: 2 }
  const configB = { ...defaultConfig(homeB), backend: 'folder', deviceId: 'device-b', repoDir: shared }
  configB.projects = { [PROJECT]: { path: PATH_B, title: PROJECT } }
  configB.workspace = { enabled: true }
  configB.profile = { enabled: false }
  configB.attachments = false
  configB.autoSync = { enabled: false, version: 2 }
  await saveConfig(homeA, configA)
  await saveConfig(homeB, configB)
  // Локальное рабочее пространство на B: к нему должен привязаться автофорк.
  await mkdir(join(homeB, 'storages'), { recursive: true })
  await writeFile(join(homeB, 'storages', 'workspace.json'), `${JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, defaultWorkspaceId: 'ws-b', workspaceIds: ['ws-b'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { 'ws-b': { id: 'ws-b', path: PATH_B, title: 'alpha', sessionIds: [] } } },
  })}\n`)
  return { root, homeA, homeB, shared, configA, configB }
}

test('pull: импорт и переименование сохраняют title в кеше проекций DSH', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(PATH_A, id), baseEvents())
    await writeLocal(env.homeA, PATH_A, id, base)
    assert.equal((await push({ home: env.homeA, config: env.configA })).pushed, 1)

    const imported = await pull({ home: env.homeB, config: env.configB })
    assert.equal(imported.imported, 1)
    const cache = await readCache(env.homeB, id)
    assert.equal(cache.record.rows.title.val, 'Первое имя', 'новый импорт сразу имеет title в кеше')
    assert.equal(cache.record.rows.title.ver, 1)
    assert.equal(cache.record.rows.title.seq, 1)
    assert.equal(cache.record.identity.createdAt, 1_700_000_000_000)
    assert.equal(cache.record.identity.formatVersion, 4)
    assert.equal(cache.record.identity.cwd, PATH_B)
    assert.deepEqual(cache.record.rows.sessionListMetadata.val, { blank: false, lastPromptAt: 1000 })

    // Посторонняя строка кеша (как от ядра) должна пережить fast-forward.
    const disk = await readCache(env.homeB, id)
    disk.record.rows.marker = { ver: 1, seq: 3, val: { keep: true } }
    await writeFile(projectionCacheFile(env.homeB, id), `${JSON.stringify(disk)}\n`)

    const renamed = appendEvent(base, { type: 'session/title', seq: 4, time: 2000, data: { title: 'Новое имя', messageSeqs: [], source: { kind: 'user' } } })
    await writeLocal(env.homeA, PATH_A, id, renamed)
    await push({ home: env.homeA, config: env.configA })
    const after = await pull({ home: env.homeB, config: env.configB })
    assert.equal(after.updated, 1)
    // B не менял сессию, поэтому это fast-forward: кеш сохраняет чужие
    // строки, а title и метаданные обновляются по новому логу.
    const cacheAfter = await readCache(env.homeB, id)
    assert.equal(cacheAfter.record.rows.title.val, 'Новое имя', 'переименование из зеркала попало в кеш без открытия сессии')
    assert.deepEqual(cacheAfter.record.rows.marker?.val, { keep: true })
    assert.equal(cacheAfter.record.identity.createdAt, 1_700_000_000_000)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: расхождение не создаёт копию, а ставит конфликт в inbox', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(PATH_A, id), baseEvents())
    await writeLocal(env.homeA, PATH_A, id, base)
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })

    const fromA = appendEvent(base, { type: 'text', seq: 4, time: 2000, data: { text: 'ветка A' } })
    const fromB = appendEvent(base, { type: 'text', seq: 4, time: 2000, data: { text: 'ветка B' } })
    await writeLocal(env.homeA, PATH_A, id, fromA)
    await writeLocal(env.homeB, PATH_B, id, fromB)
    await push({ home: env.homeA, config: env.configA })
    const result = await pull({ home: env.homeB, config: env.configB })
    assert.equal(result.conflicts, 1)
    assert.equal((result.forkIds ?? []).length, 0, 'автофорк больше не создаётся')
    const localIds = (await listLocalSessions(env.homeB)).map(session => session.id)
    assert.deepEqual(localIds, [id], 'в локальном сторе осталась только исходная ветка')
    const kept = await readFile(join(localSessionDir(env.homeB, PATH_B, id), LOG_NAME))
    assert.deepEqual(kept, fromB, 'локальная ветка не тронута')

    const detail = (result.conflictDetails ?? []).find(item => item.id === id)
    assert.ok(detail, 'конфликт записан в сводку приёма')
    assert.equal(detail.kind, 'divergence')
    assert.match(String(detail.message), /центре конфликтов/)

    const ingested = await ingestPullConflicts(env.homeB, { conflictDetails: result.conflictDetails }, env.configB)
    assert.equal(ingested.added, 1, 'конфликт попал в постоянный inbox')
    const inbox = await readConflicts(env.homeB)
    const item = inbox.items.find(entry => entry.id === id)
    assert.ok(item)
    assert.equal(item.kind, 'divergence')
    assert.equal(item.status, 'open', 'пользователь ещё не выбирал версию')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('ручной fork: отличимое имя и кеш проекций без открытия сессии', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(PATH_A, id), baseEvents())
    await writeLocal(env.homeA, PATH_A, id, base)
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })
    const fromA = appendEvent(base, { type: 'text', seq: 4, time: 2000, data: { text: 'ветка A' } })
    await writeLocal(env.homeA, PATH_A, id, fromA)
    await push({ home: env.homeA, config: env.configA })
    await writeLocal(env.homeB, PATH_B, id, base)

    const resolved = await createForkFromRemote({ home: env.homeB, config: env.configB, projectId: PROJECT, sessionId: id })
    assert.equal(resolved.changed, true)
    const forkDir = localSessionDir(env.homeB, PATH_B, resolved.forkId)
    const last = lastEventOf(await readFile(join(forkDir, LOG_NAME)))
    assert.equal(last.type, 'session/title')
    assert.match(last.data.title, /^Первое имя · копия /)
    const cache = await readCache(env.homeB, resolved.forkId)
    assert.equal(cache.record.rows.title.val, last.data.title)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('repairProjectionTitles: возвращает title в память storage-domain и пропускает субагентов', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-proj-repair-'))
  try {
    const home = join(root, 'home')
    const id = `session-${randomUUID()}`
    const subId = randomUUID()
    const header = headerFor(PATH_A, id)
    const bytes = makeLog(header, baseEvents())
    const path = join(localSessionDir(home, PATH_A, id), LOG_NAME)
    await mkdir(join(home, 'sessions', 'alpha'), { recursive: true })
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, bytes)
    // Полный кеш на диске (как будто его записал pull), плюс посторонняя строка.
    await writeProjectionCacheAfterWrite({ home, sessionId: id, bytes, header })
    const disk = await readCache(home, id)
    disk.record.rows.marker = { ver: 1, seq: 3, val: 'keep' }
    await writeFile(projectionCacheFile(home, id), `${JSON.stringify(disk)}\n`)

    // В памяти «ядра» записи нет (так бывает сразу после pull).
    const tableMemory = new Map()
    const table = {
      get: key => tableMemory.get(key),
      put: async (key, value) => { tableMemory.set(key, value) },
    }
    const emitted = []
    const freshSummary = {
      sessionId: id,
      updatedAt: 1,
      running: false,
      blank: false,
      projections: { kind: 'cached', asOfSeq: -1, values: { title: 'Первое имя' } },
    }
    const ctx = {
      emit(name, payload) { emitted.push({ name, payload }) },
      get(name) {
        if (name === 'storageDomain') return { get: domain => (domain === 'session_projcache' ? { table: () => table } : undefined) }
        if (name === 'sessionPersistence') {
          return { list: async () => [{ header, location: { path } }, { header: headerFor(PATH_A, subId, { origin: 'subagent' }), location: { path } }] }
        }
        if (name === 'sessionController') return { list: async () => ({ items: [freshSummary, { sessionId: subId }] }) }
        return undefined
      },
    }
    assert.equal(await repairProjectionTitles(ctx, home), 1, 'починена одна видимая сессия')
    const rec = tableMemory.get(id)
    assert.equal(rec.rows.title.val, 'Первое имя')
    assert.equal(rec.rows.sessionListMetadata.val.blank, false)
    assert.equal(rec.rows.marker.val, 'keep', 'полная запись с диска перенесена целиком')
    assert.equal(tableMemory.has(subId), false, 'субагент не трогается')
    assert.deepEqual(emitted.map(entry => [entry.name, entry.payload.sessionId]), [['api-session/added', id]], 'список получает свежую сводку только по исправленной сессии')
    assert.equal(emitted[0].payload.projections.values.title, 'Первое имя')
    assert.equal(await repairProjectionTitles(ctx, home), 0, 'повторный вызов ничего не меняет')
    assert.equal(emitted.length, 1, 'без исправлений событие не отправляется')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
