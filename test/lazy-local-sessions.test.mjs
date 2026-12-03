/**
 * P1-6: ленивое чтение локальных логов.
 *
 * Проверяем:
 * - `listLocalSessions` читает только префикс (заголовок) и не читает логи
 *   целиком: на 30 логах × 8 МБ список не держит в памяти сотни мегабайт;
 * - `session.bytes` — ленивый getter: без обращения файл не читается, повторное
 *   обращение читает заново (кеша в объекте нет — память не удерживается);
 * - `readSessionBytes` читает лог сессии по пути (для проходов «по одной»);
 * - `buildPlan` на тех же 30×8 МБ завершается без OOM и не материализует байты
 *   всех сессий: план читает логи по одному и отпускает буферы.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir, listLocalSessions, listMirrorSessions, readSessionBytes, resetStoreStats, storeStats } from '../lib/store.mjs'
import { buildPlan } from '../lib/plan.mjs'

const LOG_BYTES = 8 * 1024 * 1024
const SESSION_COUNT = 30
const MEGABYTE = 1024 * 1024

function headerFor(cwd, id) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  }
}

/** Кадр zstd с одной JSON-строкой события. */
function frameFor(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'))
}

/**
 * Большой лог: заголовок + несколько кадров событий + нулевой хвост до нужного
 * размера. `truncate` расширяет файл без записи мегабайт нулей, а разбор
 * заголовка и числа кадров работает по-настоящему (кадры валидные).
 */
function bigLog(cwd, id, frames) {
  const parts = [frameFor(headerFor(cwd, id))]
  for (let index = 0; index < frames; index += 1) parts.push(frameFor({ type: 'text', seq: index }))
  return Buffer.concat(parts)
}

async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lazy-local-'))
  const home = join(root, 'home')
  const projectPath = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
  await mkdir(home, { recursive: true })
  for (let index = 0; index < SESSION_COUNT; index += 1) {
    const id = `session-lazy-${String(index).padStart(2, '0')}`
    const bytes = bigLog(projectPath, id, index + 2)
    const dir = localSessionDir(home, projectPath, id)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(path, bytes)
    // Нулевой хвост: файл нужного размера, но лишние байты не пишем на диск
    // мегабайтами — сам размер и чтение лога проверяются как настоящие.
    await truncate(path, LOG_BYTES)
  }
  const config = { ...defaultConfig(home), backend: 'folder', deviceId: 'device-lazy' }
  config.repoDir = join(root, 'mirror')
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  await saveConfig(home, config)
  return { root, home, config, projectPath, totalBytes: SESSION_COUNT * LOG_BYTES }
}

test('lazy local: список 30×8 МБ не читает логи и почти не тратит память', async () => {
  const env = await makeHome()
  try {
    resetStoreStats()
    const before = process.memoryUsage()
    const sessions = await listLocalSessions(env.home)
    const after = process.memoryUsage()
    const stats = storeStats()

    assert.equal(sessions.length, SESSION_COUNT, 'все сессии найдены')
    assert.equal(stats.localFullReads, 0, 'логи целиком при сборке списка не читались')
    assert.equal(stats.localBytesReads, 0, 'ленивые байты не запрашивались')
    // Заголовок — единицы сотен байт на сессию, а не 8 МБ.
    assert.ok(
      stats.localHeaderBytes <= SESSION_COUNT * 64 * 1024,
      `прочитано заголовков ${stats.localHeaderBytes} Б — меньше предела`,
    )
    assert.ok(
      stats.localHeaderBytes < env.totalBytes / 64,
      'заголовки — малая доля объёма логов',
    )
    const growth = after.rss - before.rss
    // Счётчики чтения детерминированы; RSS-бюджет проверяем только явно.
    if (process.env.DSH_PERF_STRICT === '1') {
      assert.ok(
        growth < env.totalBytes / 2,
        `рост RSS ${(growth / MEGABYTE).toFixed(1)} МБ меньше половины объёма логов (${env.totalBytes / MEGABYTE} МБ)`,
      )
    }
    // Ленивое свойство: собственного значения bytes нет, только getter.
    for (const session of sessions) {
      const descriptor = Object.getOwnPropertyDescriptor(session, 'bytes')
      assert.equal(typeof descriptor?.get, 'function', 'bytes — ленивый getter')
      assert.equal(descriptor.enumerable, false)
      assert.ok(typeof session.header?.id === 'string', 'заголовок уже разобран')
    }
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('lazy local: bytes читается по требованию и не кешируется в объекте', async () => {
  const env = await makeHome()
  try {
    const sessions = await listLocalSessions(env.home)
    resetStoreStats()
    const first = sessions[0]
    assert.equal(storeStats().localBytesReads, 0, 'до обращения файл не читался')
    const bytes = first.bytes
    assert.equal(bytes.length, LOG_BYTES, 'байты прочитаны по требованию')
    assert.equal(storeStats().localBytesReads, 1)
    // Повторное обращение снова читает файл: в объекте байты не удерживаются.
    first.bytes
    assert.equal(storeStats().localBytesReads, 2, 'кеша в объекте нет — память не растёт')
    assert.equal(storeStats().localFullReads, 0, 'полное чтение только через getter запрошено')

    // readSessionBytes — явное чтение по пути для проходов «по одной сессии».
    const explicit = await readSessionBytes(first)
    assert.equal(explicit.length, LOG_BYTES)
    assert.equal(storeStats().sessionBytesReads, 1)
    assert.equal(storeStats().sessionBytesTotal, LOG_BYTES)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('lazy local: паритет с зеркалом — оба списка читают только заголовки', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lazy-parity-'))
  try {
    const home = join(root, 'home')
    const repoDir = join(root, 'mirror')
    const projectId = 'alpha'
    const cwd = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
    await mkdir(home, { recursive: true })
    const ids = ['session-parity-1', 'session-parity-2', 'session-parity-3']
    for (const id of ids) {
      const local = localSessionDir(home, cwd, id)
      await mkdir(local, { recursive: true })
      await writeFile(join(local, 'session.v4.jsonl.zstd'), bigLog(cwd, id, 4))
      const mirrorDir = join(repoDir, 'sessions', projectId, id)
      await mkdir(mirrorDir, { recursive: true })
      await writeFile(join(mirrorDir, 'session.v4.jsonl.zstd'), bigLog(cwd, id, 4))
    }
    resetStoreStats()
    const localSessions = await listLocalSessions(home)
    const localStats = storeStats()
    resetStoreStats()
    const mirrorSessions = await listMirrorSessions(repoDir, projectId, { bytes: false })
    const mirrorStats = storeStats()

    assert.equal(localSessions.length, ids.length)
    assert.equal(mirrorSessions.length, ids.length)
    assert.equal(localStats.localFullReads, 0, 'локальный список: логи целиком не читались')
    assert.equal(mirrorStats.mirrorFullReads, 0, 'зеркало: логи целиком не читались')
    // Обе стороны отдают готовый заголовок для связей и панели.
    for (const session of [...localSessions, ...mirrorSessions]) {
      assert.equal(typeof session.header?.id, 'string')
      assert.equal(typeof session.isFork, 'boolean')
    }
    // Приём освобождает байты зеркального лога после сессии (releaseBytes):
    // следующее обращение снова читает файл, а не держит проект в памяти.
    const withBytes = await listMirrorSessions(repoDir, projectId)
    const target = withBytes[0]
    target.bytes.length
    const readsAfterFirst = storeStats().mirrorFullReads
    target.releaseBytes()
    target.bytes.length
    assert.equal(storeStats().mirrorFullReads, readsAfterFirst + 1, 'после releaseBytes байты читаются заново')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('lazy local: план на 30×8 МБ читает логи по одному, без OOM и удержания байтов', async () => {
  const env = await makeHome()
  try {
    resetStoreStats()
    const before = process.memoryUsage()
    const plan = await buildPlan({ home: env.home, config: env.config })
    const after = process.memoryUsage()
    const stats = storeStats()

    assert.equal(plan.ok, true)
    assert.equal(plan.counts.onlyLocal, SESSION_COUNT, 'все 30 сессий — только локальные')
    assert.equal(plan.sizes.onlyLocal, SESSION_COUNT * LOG_BYTES)
    // План читал логи по одному явно (readSessionBytes), а не через ленивое
    // свойство объекта сессии: байты не удерживаются в списке.
    assert.equal(stats.localBytesReads, 0, 'lazy getter не материализовался')
    assert.ok(stats.sessionBytesReads >= SESSION_COUNT, `логи читались по одной: ${stats.sessionBytesReads}`)
    assert.ok(
      stats.sessionBytesTotal >= env.totalBytes,
      `план прочитал не меньше объёма логов: ${stats.sessionBytesTotal}`,
    )
    const growth = after.rss - before.rss
    // RSS на CI-раннерах зависит от GC/платформы; жёсткий бюджет — только
    // по явному DSH_PERF_STRICT=1. Детерминированные счётчики проверяются выше.
    if (process.env.DSH_PERF_STRICT === '1') {
      assert.ok(
        growth < env.totalBytes,
        `рост RSS ${(growth / MEGABYTE).toFixed(1)} МБ меньше всего объёма логов (${env.totalBytes / MEGABYTE} МБ) — байты не держатся`,
      )
    }
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
