/**
 * P2-дельта (append-only): дописывание хвоста лога вместо полной перезаписи.
 *
 * Проверяется на двух уровнях:
 * - `lib/append-write.mjs`: план append, безопасная дозапись с проверкой длины,
 *   откат частичной записи при обрыве, атомарная полная запись;
 * - `push`/`pull` на временном сторе и зеркале: итоговые файлы байт-в-байт равны
 *   полной записи, не-prefix и ошибки уходят в fallback, метрики в summary.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { canonicalize, localSessionDir, mirrorLogPath, remapTo, splitLog } from '../lib/store.mjs'
import { pull, push } from '../lib/sync.mjs'
import { appendLogTail, appendPlan, isBytePrefix, writeLogAtomic } from '../lib/append-write.mjs'

// --- helpers ---------------------------------------------------------------

function makeLog(header, events) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function appendEvent(bytes, event) {
  return Buffer.concat([bytes, zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))])
}

/** Заголовок с тем же JSON, но сжатый другим уровнем zstd: байты ≠, смысл =. */
function recompressHeader(header, level) {
  const line = Buffer.from(`${JSON.stringify(header)}\n`)
  return zstdCompressSync(line, { params: { [zlibConstants.ZSTD_c_compressionLevel]: level } })
}

function headerFor(cwd, id = `session-${randomUUID()}`) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

async function walkFiles(dir) {
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walkFiles(path))
    else out.push(path)
  }
  return out
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-append-test-'))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const shared = join(root, 'shared')
  await mkdir(homeA, { recursive: true })
  await mkdir(homeB, { recursive: true })
  await mkdir(shared, { recursive: true })

  const projectPathA = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
  const projectPathB = process.platform === 'win32' ? 'D:\\projects\\alpha' : '/home/user/alpha'

  const configA = { ...defaultConfig(homeA), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  configA.projects = { alpha: { path: projectPathA, title: 'alpha' } }
  // Профиль и workspace в этом тесте не нужны: проверяем только логи сессий,
  // чтобы в каталоге бэкапов не было посторонних файлов.
  configA.profile = { enabled: false, autoApply: false }
  configA.workspace = { enabled: false }
  const configB = { ...defaultConfig(homeB), backend: 'folder', deviceId: 'device-b', repoDir: shared }
  configB.projects = { alpha: { path: projectPathB, title: 'alpha' } }
  configB.profile = { enabled: false, autoApply: false }
  configB.workspace = { enabled: false }

  await saveConfig(homeA, configA)
  await saveConfig(homeB, configB)

  return { root, homeA, homeB, shared, configA, configB, projectPathA, projectPathB }
}

// --- append-write: юнит-уровень -------------------------------------------

test('appendPlan: append только когда файл — байт-префикс нового лога', () => {
  const base = Buffer.from('header+event-0')
  const next = Buffer.from('header+event-0+event-1')
  const plan = appendPlan(base, next)
  assert.equal(plan.append, true)
  assert.equal(plan.prefixLength, base.length)
  assert.equal(plan.appendedBytes, next.length - base.length)
  assert.equal(plan.savedBytes, base.length)
  assert.deepEqual(plan.tail, next.subarray(base.length))

  assert.equal(appendPlan(undefined, next).append, false, 'новый файл — полная запись')
  assert.equal(appendPlan(Buffer.alloc(0), next).append, false, 'пустой файл — полная запись')
  assert.equal(appendPlan(base, base).append, false, 'без новых байт дописывать нечего')
  assert.equal(appendPlan(Buffer.from('header+X'), next).append, false, 'расхождение — полная запись')
  assert.equal(appendPlan(next, base).append, false, 'файл длиннее — полная запись')
  assert.equal(isBytePrefix(Buffer.from('abc'), Buffer.from('abc')), true)
  assert.equal(isBytePrefix(Buffer.from('abd'), Buffer.from('abc')), false)
})

test('appendLogTail: дописывает хвост, итог байт-в-байт равен полной записи', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    const base = Buffer.from('aaaa-bbbb-cccc')
    const next = Buffer.from('aaaa-bbbb-cccc-dddd-eeee')
    await writeFile(path, base)

    const result = await appendLogTail(path, base.length, next.subarray(base.length))
    assert.equal(result.ok, true)
    assert.equal(result.appendedBytes, next.length - base.length)
    assert.deepEqual(await readFile(path), next)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('appendLogTail: длина файла изменилась — size-mismatch, файл не тронут', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    const actual = Buffer.from('aaaa-bbbb-cccc-extra')
    await writeFile(path, actual)
    const result = await appendLogTail(path, 8, Buffer.from('-tail'))
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'size-mismatch')
    assert.equal(result.actualSize, actual.length)
    assert.deepEqual(await readFile(path), actual, 'файл остался как был')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('appendLogTail: обрыв до записи хвоста — файл не тронут', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    const base = Buffer.from('aaaa-bbbb-cccc')
    await writeFile(path, base)
    const result = await appendLogTail(path, base.length, Buffer.from('-tail-bytes'), { fail: 'before-write' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'write-error')
    assert.equal(result.restored, true)
    assert.deepEqual(await readFile(path), base)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('appendLogTail: обрыв посреди записи — частичный хвост откатывается', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    const base = Buffer.from('aaaa-bbbb-cccc')
    await writeFile(path, base)
    const result = await appendLogTail(path, base.length, Buffer.from('-tail-bytes-0123456789'), { fail: 'partial-write' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'write-error')
    assert.equal(result.restored, true)
    // Ключевое: половина хвоста уже была записана, но файл вернулся к префиксу.
    assert.deepEqual(await readFile(path), base)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeLogAtomic: полная запись через tmp+rename, временных файлов не остаётся', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    await writeFile(path, Buffer.from('old'))
    const bytes = Buffer.from('new-full-log')
    await writeLogAtomic(path, bytes)
    assert.deepEqual(await readFile(path), bytes)
    const rest = (await readdir(dir)).filter(name => name !== 'log.zstd')
    assert.deepEqual(rest, [], 'временный файл убран')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeLogAtomic: брошенный старый .tmp убирается, свежий чужой — нет', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    await writeFile(path, Buffer.from('old'))
    const stalePath = join(dir, '.dsh-sync-write-log.zstd.111.aaa.tmp')
    const freshPath = join(dir, '.dsh-sync-write-log.zstd.222.bbb.tmp')
    await writeFile(stalePath, Buffer.from('stale-half'))
    await writeFile(freshPath, Buffer.from('active-writer'))
    const old = new Date(Date.now() - 10 * 60_000)
    await utimes(stalePath, old, old)

    await writeLogAtomic(path, Buffer.from('new-full-log'))

    assert.equal(existsSync(stalePath), false, 'брошенный .tmp после обрыва убран')
    assert.equal(existsSync(freshPath), true, 'свежий .tmp активного писателя не тронут')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeLogAtomic: ошибка rename не трогает целевой файл и убирает временный', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-append-write-'))
  try {
    const path = join(dir, 'log.zstd')
    const old = Buffer.from('old-log')
    await writeFile(path, old)
    await assert.rejects(() => writeLogAtomic(path, Buffer.from('new-log'), { fail: 'rename' }))
    assert.deepEqual(await readFile(path), old)
    const rest = (await readdir(dir)).filter(name => name !== 'log.zstd')
    assert.deepEqual(rest, [], 'временный файл убран')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// --- push: append в зеркало -------------------------------------------------

test('push: в зеркало дописывается только хвост, файл байт-идентичен полной записи', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.projectPathA, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, env.projectPathA, id, base)
    await push({ home: env.homeA, config: env.configA })

    const mirrorPath = mirrorLogPath(env.configA.repoDir, 'alpha', id)
    const before = await readFile(mirrorPath)

    const appended = appendEvent(base, { type: 'text', seq: 1, from: 'A' })
    await writeSession(env.homeA, env.projectPathA, id, appended)
    const result = await push({ home: env.homeA, config: env.configA })

    const after = await readFile(mirrorPath)
    const expected = canonicalize(appended, 'alpha')
    assert.deepEqual(after, expected, 'зеркало байт-в-байт равно полной записи')
    assert.equal(isBytePrefix(before, after), true)
    assert.equal(result.appendUsed, 1)
    assert.equal(result.appendedBytes, after.length - before.length)
    assert.equal(result.appendSavedBytes, before.length)
    assert.equal(result.appendFallbacks, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('push: не-prefix (заголовок сжат иначе) — полная запись, append не применяется', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.projectPathA, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, env.projectPathA, id, base)
    await push({ home: env.homeA, config: env.configA })

    // Зеркало: тот же заголовок по смыслу, но другие байты (другой уровень zstd).
    const mirrorPath = mirrorLogPath(env.configA.repoDir, 'alpha', id)
    const mirrored = await readFile(mirrorPath)
    const parsed = splitLog(mirrored)
    const altHeader = recompressHeader(parsed.header, 19)
    const altMirror = Buffer.concat([altHeader, parsed.tail])
    await writeFile(mirrorPath, altMirror)

    const appended = appendEvent(base, { type: 'text', seq: 1, from: 'A' })
    await writeSession(env.homeA, env.projectPathA, id, appended)
    const result = await push({ home: env.homeA, config: env.configA })

    const expected = canonicalize(appended, 'alpha')
    const after = await readFile(mirrorPath)
    assert.equal(isBytePrefix(altMirror, expected), false, 'предусловие: байты не префикс')
    assert.deepEqual(after, expected, 'полная запись дала байт-идентичный лог')
    assert.equal(result.appendUsed, 0)
    assert.equal(result.appendFallbacks, 0)
    assert.equal(result.pushed, 1)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('push: ошибка append — fallback на полную запись, зеркало не испорчено', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.projectPathA, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, env.projectPathA, id, base)
    await push({ home: env.homeA, config: env.configA })

    const appended = appendEvent(base, { type: 'text', seq: 1, from: 'A' })
    await writeSession(env.homeA, env.projectPathA, id, appended)
    const result = await push({
      home: env.homeA,
      config: env.configA,
      appendOptions: { fail: 'partial-write' },
    })

    const mirrorPath = mirrorLogPath(env.configA.repoDir, 'alpha', id)
    assert.deepEqual(await readFile(mirrorPath), canonicalize(appended, 'alpha'))
    assert.equal(result.appendUsed, 0)
    assert.equal(result.appendFallbacks, 1)
    assert.equal(result.pushed, 1)
    assert.equal((result.failures ?? []).length, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- pull: append в локальный лог -------------------------------------------

test('pull: локальный лог дописывается хвостом, бэкап сохраняется', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.projectPathA, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, env.projectPathA, id, base)
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })

    const localPath = join(localSessionDir(env.homeB, env.projectPathB, id), 'session.v4.jsonl.zstd')
    const previous = await readFile(localPath)

    const appended = appendEvent(base, { type: 'text', seq: 1, from: 'A' })
    await writeSession(env.homeA, env.projectPathA, id, appended)
    await push({ home: env.homeA, config: env.configA })
    const result = await pull({ home: env.homeB, config: env.configB })

    const mirror = await readFile(mirrorLogPath(env.configA.repoDir, 'alpha', id))
    const expected = remapTo(mirror, env.projectPathB)
    const after = await readFile(localPath)
    assert.deepEqual(after, expected, 'локальный лог байт-в-байт равен полной записи')
    assert.equal(isBytePrefix(previous, after), true)
    assert.equal(result.updated, 1)
    assert.equal(result.appendUsed, 1)
    assert.equal(result.appendedBytes, after.length - previous.length)
    assert.equal(result.appendSavedBytes, previous.length)
    assert.equal(result.appendFallbacks, 0)
    assert.equal(result.projects[0].appendUsed, 1)

    // Бэкап перед перезаписью: ровно одна копия прежнего локального лога.
    const backups = (await walkFiles(join(env.homeB, 'dsh-sync', 'backups'))).filter(file => file.endsWith(`${id}.zstd`))
    assert.equal(backups.length, 1, 'бэкап прежнего лога сохранён')
    assert.deepEqual(await readFile(backups[0]), previous)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: не-prefix (заголовок сжат иначе) — полная запись, append не применяется', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.projectPathA, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, env.projectPathA, id, base)
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })

    // Локальный файл: тот же заголовок по смыслу, но другие байты.
    const localPath = join(localSessionDir(env.homeB, env.projectPathB, id), 'session.v4.jsonl.zstd')
    const local = await readFile(localPath)
    const parsed = splitLog(local)
    const altLocal = Buffer.concat([recompressHeader(parsed.header, 19), parsed.tail])
    await writeFile(localPath, altLocal)

    const appended = appendEvent(base, { type: 'text', seq: 1, from: 'A' })
    await writeSession(env.homeA, env.projectPathA, id, appended)
    await push({ home: env.homeA, config: env.configA })
    const result = await pull({ home: env.homeB, config: env.configB })

    const mirror = await readFile(mirrorLogPath(env.configA.repoDir, 'alpha', id))
    const expected = remapTo(mirror, env.projectPathB)
    assert.equal(isBytePrefix(altLocal, expected), false, 'предусловие: байты не префикс')
    assert.deepEqual(await readFile(localPath), expected, 'полная запись дала байт-идентичный лог')
    assert.equal(result.updated, 1)
    assert.equal(result.appendUsed, 0)
    assert.equal(result.appendFallbacks, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: ошибка append — fallback, локальный файл байт-идентичен полной записи', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = makeLog(headerFor(env.projectPathA, id), [{ type: 'text', seq: 0 }])
    await writeSession(env.homeA, env.projectPathA, id, base)
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })

    const appended = appendEvent(base, { type: 'text', seq: 1, from: 'A' })
    await writeSession(env.homeA, env.projectPathA, id, appended)
    await push({ home: env.homeA, config: env.configA })
    const result = await pull({
      home: env.homeB,
      config: env.configB,
      appendOptions: { fail: 'partial-write' },
    })

    const mirror = await readFile(mirrorLogPath(env.configA.repoDir, 'alpha', id))
    const localPath = join(localSessionDir(env.homeB, env.projectPathB, id), 'session.v4.jsonl.zstd')
    assert.deepEqual(await readFile(localPath), remapTo(mirror, env.projectPathB))
    assert.equal(result.updated, 1)
    assert.equal(result.appendUsed, 0)
    assert.equal(result.appendFallbacks, 1)
    assert.equal((result.errors ?? []).length, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
