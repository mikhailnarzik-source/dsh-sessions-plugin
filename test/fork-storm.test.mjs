/**
 * P0: шторм автофорков и ручной resolve `fork`.
 *
 * Проверяем:
 * - расхождение больше не создаёт автофорк: локальная ветка остаётся, оба
 *   pull подряд не плодят копии, а конфликт лежит в inbox;
 * - header форка после remapTo: parentSession = источник, origin отсутствует;
 * - ручной createForkFromRemote дважды возвращает один и тот же forkId и не
 *   создаёт второй форк; id сравниваются в формах raw/prefixed.
 *
 * Запуск: node --import ./test/setup.mjs --test test/fork-storm.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { listLocalSessions, localSessionDir, splitLog } from '../lib/store.mjs'
import { rewriteHeader } from '../lib/format.mjs'
import { createForkFromRemote, pull, push } from '../lib/sync.mjs'
import { sameSessionId } from '../lib/session-modes.mjs'
import { ingestPullConflicts, readConflicts } from '../lib/conflicts.mjs'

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

async function writeLocal(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function writeMirror(repoDir, id, bytes) {
  const dir = join(repoDir, 'sessions', PROJECT, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fork-storm-'))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const shared = join(root, 'shared')
  await mkdir(homeA, { recursive: true })
  await mkdir(homeB, { recursive: true })
  await mkdir(shared, { recursive: true })
  const configA = { ...defaultConfig(homeA), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  configA.projects = { [PROJECT]: { path: PATH_A, title: PROJECT } }
  const configB = { ...defaultConfig(homeB), backend: 'folder', deviceId: 'device-b', repoDir: shared }
  configB.projects = { [PROJECT]: { path: PATH_B, title: PROJECT } }
  for (const config of [configA, configB]) {
    config.profile = { enabled: false }
    config.workspace = { enabled: false }
    config.attachments = false
    config.autoSync = { enabled: false, version: 2 }
  }
  await saveConfig(homeA, configA)
  await saveConfig(homeB, configB)
  return { root, homeA, homeB, shared, configA, configB }
}

/** Форки источника в локальном сторе (по header, с учётом форм id). */
async function forksOf(home, sourceId) {
  const sessions = await listLocalSessions(home)
  return sessions.filter(session => {
    const header = session.header
    if (header?.origin === 'subagent') return false
    return typeof header?.parentSession === 'string' && sameSessionId(header.parentSession, sourceId)
  })
}

test('два pull подряд на разошедшуюся сессию не создают копий; конфликт в inbox', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(PATH_A, id), [{ type: 'text', seq: 0, time: 1000, data: { text: 'общее' } }])
    await writeLocal(env.homeA, PATH_A, id, base)
    assert.equal((await push({ home: env.homeA, config: env.configA })).pushed, 1)
    await pull({ home: env.homeB, config: env.configB })

    const fromA = appendEvent(base, { type: 'text', seq: 1, time: 2000, data: { text: 'ветка A' } })
    const fromB = appendEvent(base, { type: 'text', seq: 1, time: 2000, data: { text: 'ветка B' } })
    await writeLocal(env.homeA, PATH_A, id, fromA)
    await writeLocal(env.homeB, PATH_B, id, fromB)
    await push({ home: env.homeA, config: env.configA })

    const first = await pull({ home: env.homeB, config: env.configB })
    assert.equal(first.conflicts, 1)
    assert.equal((first.forkIds ?? []).length, 0, 'первый pull не создал копию')
    assert.equal((await forksOf(env.homeB, id)).length, 0, 'форков в проекте нет')
    const detail = (first.conflictDetails ?? []).find(item => item.id === id)
    assert.ok(detail, 'конфликт записан')
    assert.equal(detail.kind, 'divergence')
    assert.match(String(detail.message), /центре конфликтов/)
    assert.equal(detail.baseEvents, 1, 'общее событие до развилки')
    assert.equal(detail.localEvents, 2, 'локальная ветка: общее + своё')
    assert.equal(detail.remoteEvents, 2, 'ветка зеркала: общее + своё')
    assert.equal(detail.localAdded, 1)
    assert.equal(detail.remoteAdded, 1)
    assert.equal(detail.originDevice, 'device-a', 'источник версии в зеркале')
    assert.ok(detail.lastLocal?.type, 'сводка последнего события локальной ветки')
    assert.ok(detail.lastRemote?.type, 'сводка последнего события ветки зеркала')
    const ingested = await ingestPullConflicts(env.homeB, { conflictDetails: first.conflictDetails }, env.configB)
    assert.equal(ingested.added, 1, 'конфликт попал в inbox')
    const stored = (await readConflicts(env.homeB)).items.find(item => item.id === id)
    assert.equal(stored.baseEvents, 1, 'счётчики сохранены в inbox')
    assert.equal(stored.localAdded, 1)
    assert.equal(stored.remoteAdded, 1)
    assert.equal(stored.originDevice, 'device-a')

    const second = await pull({ home: env.homeB, config: env.configB })
    assert.equal((second.forkIds ?? []).length, 0, 'второй pull не создал копию')
    assert.equal(second.conflicts, 1)
    assert.equal((await forksOf(env.homeB, id)).length, 0, 'после двух pull форков нет')
    const inbox = await readConflicts(env.homeB)
    assert.equal(inbox.items.filter(item => item.id === id && item.status === 'open').length, 1, 'конфликт не размножается')
    // Исходная локальная ветка не тронута.
    const localKept = await readFile(join(localSessionDir(env.homeB, PATH_B, id), LOG_NAME))
    assert.deepEqual(splitLog(localKept).tail, splitLog(fromB).tail)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('ручной resolve fork дважды: один forkId, один форк, id в raw/prefixed формах', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const localBytes = makeLog(headerFor(PATH_A, id), [{ type: 'text', seq: 0, time: 1000, data: { text: 'local-version' } }])
    const remoteBytes = makeLog(headerFor(PATH_A, id), [{ type: 'text', seq: 0, time: 1000, data: { text: 'remote-version' } }])
    await writeLocal(env.homeA, PATH_A, id, localBytes)
    await writeMirror(env.shared, id, remoteBytes)

    const first = await createForkFromRemote({ home: env.homeA, config: env.configA, projectId: PROJECT, sessionId: id })
    assert.equal(first.ok, true)
    assert.equal(first.changed, true)
    assert.notEqual(first.forkId, '')
    const forkFile = join(localSessionDir(env.homeA, PATH_A, first.forkId), LOG_NAME)
    const forkBytes = await readFile(forkFile)
    const header = splitLog(forkBytes).header
    assert.equal(header.parentSession, id)
    assert.equal(header.origin, undefined)
    assert.equal((await forksOf(env.homeA, id)).length, 1)

    // Приводим parentSession форка к raw-форме (без session-): тот же id.
    const rawId = id.replace(/^session-/, '')
    const rewritten = rewriteHeader(forkBytes, { ...header, parentSession: rawId }, splitLog(forkBytes).frameEnd)
    await writeFile(forkFile, rewritten)
    const second = await createForkFromRemote({ home: env.homeA, config: env.configA, projectId: PROJECT, sessionId: id })
    assert.equal(second.ok, true)
    assert.equal(second.changed, false, 'повтор не создаёт копию')
    assert.equal(second.forkId, first.forkId, 'возвращается тот же форк')
    assert.equal((await forksOf(env.homeA, id)).length, 1)
    // Локальная исходная копия не изменилась.
    assert.deepEqual(await readFile(join(localSessionDir(env.homeA, PATH_A, id), LOG_NAME)), localBytes)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
