/**
 * 1.1.11: конфликты в pullOnly-проекте не красят строку сессии.
 *
 * Инцидент DSH HOME: расхождение было только в pull-only зеркале `harness`
 * (старая копия HOME от 26.11), локальные данные целы, а строка сессии всё равно
 * показывала красный «конфликт». Причина — бейдж строился по всем
 * `conflictDetails` приёма без учёта проекта.
 *
 * Проверяем:
 * - `filterConflictsForBadge` оставляет writable-конфликты, исключает pullOnly,
 *   считает записи без projectId writable (обратная совместимость) и дедуплицирует id;
 * - движок приёма кладёт `projectId` в каждую деталь конфликта;
 * - `last-run.json` (его пишет sync-child) хранит отфильтрованные conflictIds,
 *   но полное число конфликтов в summary остаётся.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { canonicalCwd, defaultConfig, filterConflictsForBadge, saveConfig } from '../lib/config.mjs'
import { localSessionDir } from '../lib/store.mjs'
import { pull } from '../lib/sync.mjs'

// --- helpers ---------------------------------------------------------------

const LOG_NAME = 'session.v4.jsonl.zstd'

function makeLog(header, events = []) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function headerFor(cwd, id = `session-${randomUUID()}`) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function writeMirrorSession(repoDir, projectId, id, bytes) {
  const dir = join(repoDir, 'sessions', projectId, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

const WRITABLE_PATH = process.platform === 'win32' ? 'E:\\Work\\Harness' : '/work/harness'
const PULL_ONLY_PATH = process.platform === 'win32' ? 'J:\\Harness' : '/home/user/harness'

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-conflict-badge-'))
  const home = join(root, 'home')
  const shared = join(root, 'shared')
  await mkdir(home, { recursive: true })
  await mkdir(shared, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir: shared,
    remote: '',
    deviceId: 'device-home',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: {
      home: { path: WRITABLE_PATH, title: 'home' },
      harness: { path: PULL_ONLY_PATH, title: 'harness', pullOnly: true },
    },
  }
  await saveConfig(home, config)
  return { root, home, shared, config }
}

/**
 * Конфликт в каждом проекте: локально и в зеркале один и тот же id, но обе
 * стороны дописали РАЗНОЕ (ни один хвост не префикс другого) — это развилка,
 * а не «обновление».
 */
async function prepareConflicts(env) {
  const writableId = `session-${randomUUID()}`
  const pullOnlyId = `session-${randomUUID()}`
  // Writable-проект «home»: локальная копия и зеркало разошлись.
  await writeSession(env.home, WRITABLE_PATH, writableId,
    makeLog(headerFor(WRITABLE_PATH, writableId), [{ type: 'text', seq: 0, text: 'local-writable' }]))
  await writeMirrorSession(env.shared, 'home', writableId,
    makeLog(headerFor(canonicalCwd('home'), writableId), [{ type: 'text', seq: 0, text: 'remote-writable' }]))
  // pullOnly-проект «harness»: ровно случай DSH HOME — старая копия в зеркале.
  await writeSession(env.home, PULL_ONLY_PATH, pullOnlyId,
    makeLog(headerFor(PULL_ONLY_PATH, pullOnlyId), [{ type: 'text', seq: 0, text: 'local-pull-only' }]))
  await writeMirrorSession(env.shared, 'harness', pullOnlyId,
    makeLog(headerFor(canonicalCwd('harness'), pullOnlyId), [{ type: 'text', seq: 0, text: 'remote-pull-only' }]))
  return { writableId, pullOnlyId }
}

// --- чистая функция --------------------------------------------------------

test('filterConflictsForBadge: writable остаётся, pullOnly исключается', () => {
  const projects = {
    home: { path: 'E:\\DeepSeek Harness' },
    harness: { path: 'E:\\DeepSeek Harness', pullOnly: true },
  }
  assert.deepEqual(
    filterConflictsForBadge([{ id: 'session-a', projectId: 'home' }], projects),
    ['session-a'],
    'конфликт writable-проекта подсвечивается',
  )
  assert.deepEqual(
    filterConflictsForBadge([{ id: 'session-b', projectId: 'harness' }], projects),
    [],
    'конфликт pullOnly-проекта не красит строку',
  )
})

test('filterConflictsForBadge: смешанный список, порядок и дедупликация', () => {
  const projects = {
    home: { path: 'E:\\DeepSeek Harness' },
    'home-alias': { path: 'E:\\DeepSeek Harness', pullOnly: true },
  }
  const list = [
    { id: 'session-a', projectId: 'home' },
    { id: 'session-b', projectId: 'home-alias' },
    { id: 'session-a', projectId: 'home' }, // та же сессия из второго writable-проекта
    { id: 'session-c', projectId: 'home' },
    null,
    { id: '', projectId: 'home' },
  ]
  assert.deepEqual(
    filterConflictsForBadge(list, projects),
    ['session-a', 'session-c'],
    'только writable id, порядок первого появления, без дублей',
  )
})

test('filterConflictsForBadge: без projectId — считаем writable (старый last-run)', () => {
  const projects = { harness: { path: 'J:\\Harness', pullOnly: true } }
  assert.deepEqual(
    filterConflictsForBadge([{ id: 'session-old' }], projects),
    ['session-old'],
    'старая запись без projectId остаётся видимой',
  )
  // Неизвестный проект (нет в конфиге) тоже не повод молча скрывать конфликт.
  assert.deepEqual(
    filterConflictsForBadge([{ id: 'session-unknown', projectId: 'ghost' }], projects),
    ['session-unknown'],
  )
  // Конфиг может отсутствовать/быть битым: проект тогда неизвестен, а
  // неизвестный проект считается writable — фильтр не падает и не теряет id.
  assert.deepEqual(filterConflictsForBadge([{ id: 'session-x', projectId: 'harness' }], undefined), ['session-x'])
  assert.deepEqual(filterConflictsForBadge([{ id: 'session-x', projectId: 'harness' }], null), ['session-x'])
  assert.deepEqual(filterConflictsForBadge(undefined, projects), [])
  assert.deepEqual(filterConflictsForBadge('nope', projects), [])
})

// --- движок приёма: projectId в деталях ------------------------------------

test('pull: каждая деталь конфликта знает свой проект', async () => {
  const env = await makeEnvironment()
  try {
    const { writableId, pullOnlyId } = await prepareConflicts(env)
    const summary = await pull({ home: env.home, config: env.config })
    const details = summary.conflictDetails ?? []
    const writable = details.find(item => item.id === writableId)
    const pullOnly = details.find(item => item.id === pullOnlyId)
    assert.ok(writable, 'writable-конфликт попал в conflictDetails')
    assert.ok(pullOnly, 'pullOnly-конфликт попал в conflictDetails')
    assert.equal(writable.projectId, 'home', 'у конфликта writable-проекта есть projectId')
    assert.equal(pullOnly.projectId, 'harness', 'у конфликта pullOnly-проекта есть projectId')
    // Полное число конфликтов в summary не теряется — фильтр только для бейджа.
    assert.equal(summary.conflicts, 2, 'summary видит оба конфликта')

    assert.deepEqual(
      filterConflictsForBadge(details, env.config.projects),
      [writableId],
      'бейдж: только writable-конфликт',
    )
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- интеграция: last-run.json, который пишет sync-child -------------------

test('sync-child pull: last-run.conflictIds без pullOnly, полное число в summary', async () => {
  const env = await makeEnvironment()
  try {
    const { writableId, pullOnlyId } = await prepareConflicts(env)
    const script = fileURLToPath(new URL('../lib/sync-child.mjs', import.meta.url))
    const child = spawnSync(process.execPath, [script, 'pull'], {
      env: { ...process.env, DSH_HOME: env.home },
      encoding: 'utf8',
      timeout: 120_000,
    })
    assert.equal(child.status, 0, `дочерний процесс завершился: ${child.stderr}`)
    const result = JSON.parse(child.stdout.trim().split('\n').pop())
    assert.equal(result.ok, true)
    assert.ok(Array.isArray(result.conflictIds), 'в ответе есть conflictIds')
    assert.deepEqual(result.conflictIds, [writableId], 'ответ: pullOnly-конфликт не красит строку')
    assert.equal(result.pull.conflicts, 2, 'полное число конфликтов в pull-сводке')
    assert.deepEqual(result.pull.conflictIds, [writableId], 'в pull-сводке те же отфильтрованные id')

    const lastRun = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.deepEqual(lastRun.conflictIds, [writableId], 'last-run.json: pullOnly-конфликт не подсвечивается')
    assert.equal(lastRun.conflictIds.includes(pullOnlyId), false, 'id pullOnly-конфликта отсутствует')
    assert.equal(lastRun.pull?.conflicts, 2, 'число конфликтов проекта осталось полным')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('sync-child pull: конфликт writable-проекта остаётся в last-run.conflictIds', async () => {
  const env = await makeEnvironment()
  try {
    // Только writable-проект: конфликт должен подсветиться.
    env.config.projects = { home: { path: WRITABLE_PATH, title: 'home' } }
    await saveConfig(env.home, env.config)
    const id = `session-${randomUUID()}`
    await writeSession(env.home, WRITABLE_PATH, id,
      makeLog(headerFor(WRITABLE_PATH, id), [{ type: 'text', seq: 0, text: 'local' }]))
    await writeMirrorSession(env.shared, 'home', id,
      makeLog(headerFor(canonicalCwd('home'), id), [{ type: 'text', seq: 0, text: 'remote' }]))

    const script = fileURLToPath(new URL('../lib/sync-child.mjs', import.meta.url))
    const child = spawnSync(process.execPath, [script, 'pull'], {
      env: { ...process.env, DSH_HOME: env.home },
      encoding: 'utf8',
      timeout: 120_000,
    })
    assert.equal(child.status, 0, `дочерний процесс завершился: ${child.stderr}`)
    const lastRun = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.deepEqual(lastRun.conflictIds, [id], 'writable-конфликт подсвечивается')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
