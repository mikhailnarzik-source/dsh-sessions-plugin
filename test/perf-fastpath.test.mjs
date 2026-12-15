/**
 * Быстрый путь разбора логов (задача 128): без полного чтения/разбора там, где
 * ответ уже известен, и с кэшами по (path, size, mtime).
 *
 * Покрывает:
 * - blank: лог больше BLANK_MAX_LOG_BYTES не считается пустым и не разбирается;
 * - catalog: candidateIsFork с явным false не читает лог; кэш идентичностей
 *   не разбирает неизменённый лог повторно;
 * - plan: связь пары логов кэшируется, повторный план не читает localAhead-пару;
 * - store: заголовки локальных логов кэшируются по mtime+size;
 * - titles: хвостовой поиск находит позднее переименование и не теряет
 *   название из префикса, когда переименования нет.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import {
  BLANK_MAX_LOG_BYTES,
  analyzeLogBlank,
  inspectBlankLogFile,
  isBlankSession,
} from '../lib/blank.mjs'
import {
  clearIdentityCache,
  duplicateGroups,
  identityCacheStats,
} from '../lib/catalog.mjs'
import { buildPlan, planFastPathStats, resetPlanFastPath } from '../lib/plan.mjs'
import {
  canonicalize,
  clearLocalHeaderCache,
  localSessionDir,
  listLocalSessions,
  resetStoreStats,
  storeStats,
} from '../lib/store.mjs'
import { clearTitleCache, titleOfLog } from '../lib/titles.mjs'

function frame(event) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))
}

function makeLog(header, events) {
  return Buffer.concat([frame(header), ...events.map(frame)])
}

function headerFor(cwd, id = `session-${randomUUID()}`) {
  return { type: 'session', version: 4, id, createdAt: 1700000000000, cwd, isSeeded: false, delegationDepth: 0 }
}

const titleEvent = title => ({ type: 'session/title', seq: 1, data: { title } })
const userEvent = text => ({ type: 'user/message', seq: 2, data: { text } })
const serviceEvent = () => ({ type: 'sandbox/mode', seq: 0, data: { mode: 'workspace-write' } })

// --- blank -----------------------------------------------------------------

test('blank-fastpath: лог больше 32 КБ не считается пустым и не разбирается на push', async () => {
  const id = `session-${randomUUID()}`
  // Только служебные события, но файл намеренно больше предела: по контракту
  // BLANK_MAX_LOG_BYTES такой лог пустым не считается (как в inspectBlankLogFile).
  const serviceOnly = frame(headerFor('C:\\work\\alpha', id))
  const chunks = [serviceOnly]
  for (let index = 0; index < 500; index += 1) chunks.push(frame(serviceEvent()))
  const large = Buffer.concat(chunks)
  assert.ok(large.length > BLANK_MAX_LOG_BYTES, 'лог больше предела')
  assert.equal(isBlankSession({ bytes: large }), false, 'большой лог не пустой без разбора')
  assert.equal(analyzeLogBlank(large).blank, true, 'полный разбор по-прежнему видит только службу')

  // Маленький служебный лог остаётся пустым.
  assert.equal(isBlankSession({ bytes: serviceOnly }), true)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-blank-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(path, serviceOnly)
    assert.equal((await inspectBlankLogFile(path)).blank, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('blank-fastpath: содержательное событие в начале останавливает разбор', () => {
  const id = `session-${randomUUID()}`
  const bytes = makeLog(headerFor('C:\\work\\alpha', id), [
    serviceEvent(),
    userEvent('привет'),
    ...Array.from({ length: 200 }, (_, index) => ({ type: 'assistant/message', seq: index + 3, data: { text: 'x'.repeat(1000) } })),
    titleEvent('Позднее название'),
  ])
  const analysis = analyzeLogBlank(bytes)
  assert.equal(analysis.blank, false)
  assert.equal(analysis.readable, true)
  assert.equal(analysis.contentEvents, 1, 'остановились на первом содержательном событии')
  assert.equal(analysis.events, 2)
  assert.equal(analysis.hasTitle, false, 'до позднего title разбор не дошёл')
})

// --- catalog ---------------------------------------------------------------

test('catalog: candidateIsFork с явным false не читает лог', () => {
  let reads = 0
  const candidate = (id, frames) => ({
    id,
    isFork: false,
    frames,
    sizeBytes: frames,
    get bytes() { reads += 1; throw new Error('лог не должен читаться') },
  })
  const groups = duplicateGroups([candidate('session-a', 1), candidate('session-b', 3)], { projectId: 'alpha' })
  assert.deepEqual(groups, [])
  assert.equal(reads, 0, 'getter bytes не вызван')
})

test('catalog: кэш идентичностей не разбирает неизменённый лог повторно', () => {
  clearIdentityCache()
  const idA = `session-${randomUUID()}`
  const idB = `session-${randomUUID()}`
  const bytes = makeLog(headerFor('C:\\work\\alpha', idA), [userEvent('одинаковый текст')])
  let readsA = 0
  let readsB = 0
  const candidate = (id, count) => ({
    id,
    side: 'local',
    isFork: false,
    frames: 2,
    sizeBytes: bytes.length,
    path: `C:\\mirror\\sessions\\alpha\\${id}\\session.v4.jsonl.zstd`,
    size: bytes.length,
    mtimeMs: 1700000000000,
    createdAt: 1700000000000,
    get bytes() { if (id === idA) readsA += 1; else readsB += 1; return bytes },
  })
  const first = duplicateGroups([candidate(idA, 1), candidate(idB, 2)], { projectId: 'alpha' })
  assert.equal(first.length, 1, 'одинаковые логи — группа дублей')
  assert.ok(readsA + readsB > 0, 'первый проход читает логи')
  const afterFirst = identityCacheStats()
  assert.ok(afterFirst.misses > 0 && afterFirst.size >= 2, 'идентичности закешированы')
  const readsBefore = readsA + readsB

  const second = duplicateGroups([candidate(idA, 1), candidate(idB, 2)], { projectId: 'alpha' })
  assert.equal(second.length, 1, 'результат тот же')
  assert.equal(readsA + readsB, readsBefore, 'повторный проход не читает логи')
  assert.ok(identityCacheStats().hits > afterFirst.hits, 'сработал кэш идентичностей')
  clearIdentityCache()
})

// --- plan ------------------------------------------------------------------

test('plan: связь пары кэшируется — повторный план не читает localAhead-логи', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-perf-plan-'))
  try {
    const home = join(root, 'home')
    const mirror = join(root, 'mirror')
    const projectPath = 'C:\\work\\alpha'
    await mkdir(home, { recursive: true })
    await mkdir(mirror, { recursive: true })
    const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-perf', repoDir: mirror }
    config.projects = { alpha: { path: projectPath, title: 'alpha' } }
    await saveConfig(home, config)

    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(projectPath, id), [userEvent('первое')])
    const mirrorBytes = canonicalize(base, 'alpha')
    const extra = frame(userEvent('второе — только локально'))
    // Локальный лог хранит локальный cwd в заголовке, зеркальный — нейтральный;
    // хвосты у них сравнимы, и локальный хвост длиннее на одно событие.
    const localBytes = Buffer.concat([base, extra])
    const localDir = localSessionDir(home, projectPath, id)
    await mkdir(localDir, { recursive: true })
    await writeFile(join(localDir, 'session.v4.jsonl.zstd'), localBytes)
    const mirrorDir = join(mirror, 'sessions', 'alpha', id)
    await mkdir(mirrorDir, { recursive: true })
    await writeFile(join(mirrorDir, 'session.v4.jsonl.zstd'), mirrorBytes)

    resetPlanFastPath()
    resetStoreStats()
    const first = await buildPlan({ home, config, project: 'alpha' })
    assert.equal(first.counts.localAhead, 1, 'локальный лог впереди')
    const readsAfterFirst = planFastPathStats().logReads
    assert.ok(readsAfterFirst >= 2, 'первый план читает пару логов')
    assert.ok(storeStats().sessionBytesReads >= 2)

    resetStoreStats()
    const second = await buildPlan({ home, config, project: 'alpha' })
    assert.equal(second.counts.localAhead, 1, 'результат тот же')
    assert.equal(planFastPathStats().logReads, readsAfterFirst, 'новых чтений логов нет')
    assert.equal(storeStats().sessionBytesReads, 0)
    assert.ok(planFastPathStats().relationHits > 0, 'сработал кэш связи')
    assert.ok(planFastPathStats().relationCacheSize > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- store -----------------------------------------------------------------

test('store: заголовки локальных логов кэшируются по mtime+size', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-perf-store-'))
  try {
    const home = join(root, 'home')
    const projectPath = 'C:\\work\\alpha'
    const id = `session-${randomUUID()}`
    const dir = localSessionDir(home, projectPath, id)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(path, makeLog(headerFor(projectPath, id), [userEvent('раз')]))
    clearLocalHeaderCache()
    resetStoreStats()

    const first = await listLocalSessions(home)
    assert.equal(first.length, 1)
    assert.equal(storeStats().localHeaderReads, 1)
    assert.equal(storeStats().localMetadataHits, 0)

    const second = await listLocalSessions(home)
    assert.equal(second.length, 1)
    assert.equal(second[0].id, id)
    assert.equal(storeStats().localHeaderReads, 1, 'повторно заголовок не читается')
    assert.equal(storeStats().localMetadataHits, 1)

    // Файл изменился (размер и mtime) — заголовок читается заново.
    await writeFile(path, makeLog(headerFor(projectPath, id), [userEvent('раз'), userEvent('два')]))
    const stamp = new Date(Date.now() + 5_000)
    await utimes(path, stamp, stamp)
    await listLocalSessions(home)
    assert.equal(storeStats().localHeaderReads, 2, 'изменённый лог перечитан')
    assert.equal(storeStats().localMetadataMisses, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- titles ----------------------------------------------------------------

function bigLogWithTitleAtStart(prefixTitle) {
  const parts = [frame(headerFor('C:\\work\\alpha', `session-${randomUUID()}`)), frame(titleEvent(prefixTitle))]
  const noise = randomBytes(600_000).toString('base64')
  for (let index = 0; index < 5; index += 1) parts.push(frame(userEvent(`${index}:${noise}`)))
  return Buffer.concat(parts)
}

test('titles: без переименования возвращается название из префикса', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-title-prefix-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    const bytes = bigLogWithTitleAtStart('Название из начала')
    assert.ok(bytes.length > 2 * 1024 * 1024, 'лог больше 2 МБ')
    await writeFile(path, bytes)
    clearTitleCache()
    assert.equal(await titleOfLog(path), 'Название из начала')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('titles: позднее переименование в хвосте большого лога находится', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-title-tail-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    const bytes = Buffer.concat([bigLogWithTitleAtStart('Черновик'), frame(titleEvent('Финальное название')), frame(userEvent('после переименования'))])
    assert.ok(bytes.length > 2 * 1024 * 1024)
    await writeFile(path, bytes)
    clearTitleCache()
    assert.equal(await titleOfLog(path), 'Финальное название')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
