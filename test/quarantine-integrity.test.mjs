/**
 * P1 целостности карантина (lib/deletions.mjs + lib/sync.mjs).
 *
 * Сбой rename в карантин (EACCES/EXDEV/занятый каталог) не должен удалять копию
 * сессии: раньше она удалялась «как раньше», и сбой файловой системы означал
 * безвозвратную потерю. Теперь копия остаётся, вызывающий видит rename-failed,
 * а повторная синхронизация переносит её в карантин. Старая карантинная копия
 * того же id не затирается, а уезжает в `.superseded-*`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import {
  __resetQuarantineRenameForTest,
  __setQuarantineRenameForTest,
  localQuarantineDir,
  localSupersededDir,
  quarantineLocalCopy,
} from '../lib/deletions.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'
import { DELETED_AT_FILE, addTombstone, writeTombstones } from '../lib/tombstones.mjs'
import { pull } from '../lib/sync.mjs'

function sessionBytes(projectPath, id) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd: projectPath,
    isSeeded: false,
    delegationDepth: 0,
  }
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: 0, text: 'привет' })}\n`)),
  ])
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-quarantine-integrity-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const projectPath = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(mirror, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-quarantine',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: projectPath, title: 'alpha' } },
  }
  await saveConfig(home, config)
  return { root, home, mirror, projectPath, config }
}

async function writeLocalSession(home, projectPath, id) {
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), sessionBytes(projectPath, id))
  return dir
}

function fsError(code) {
  const error = new Error(`fake ${code}`)
  error.code = code
  return error
}

test('quarantineLocalCopy: EACCES не удаляет копию, возвращает rename-failed/kept', async () => {
  const env = await makeEnvironment()
  const id = `session-${randomUUID()}`
  try {
    const dir = await writeLocalSession(env.home, env.projectPath, id)
    const logBefore = await readFile(join(dir, LOG_NAME))
    const result = await quarantineLocalCopy({
      home: env.home,
      sessionDir: dir,
      sessionId: id,
      reason: 'manual',
      renameImpl: async () => { throw fsError('EACCES') },
      retries: 1,
      retryDelayMs: 0,
    })
    assert.equal(result.quarantined, false)
    assert.equal(result.code, 'rename-failed')
    assert.equal(result.kept, true, 'явно сообщает, что копия оставлена')
    assert.equal(result.error, 'EACCES')
    assert.equal(existsSync(dir), true, 'исходная копия на месте')
    assert.deepEqual(await readFile(join(dir, LOG_NAME)), logBefore, 'содержимое не тронуто')
    assert.equal(existsSync(result.dir), false, 'карантина нет')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('quarantineLocalCopy: EXDEV — повтор, вторая попытка переносит копию', async () => {
  const env = await makeEnvironment()
  const id = `session-${randomUUID()}`
  try {
    const dir = await writeLocalSession(env.home, env.projectPath, id)
    let calls = 0
    const result = await quarantineLocalCopy({
      home: env.home,
      sessionDir: dir,
      sessionId: id,
      reason: 'manual',
      renameImpl: async (from, to) => {
        calls += 1
        if (calls === 1) throw fsError('EXDEV')
        const { rename } = await import('node:fs/promises')
        await rename(from, to)
      },
      retries: 2,
      retryDelayMs: 0,
    })
    assert.equal(calls, 2, 'rename повторён после EXDEV')
    assert.equal(result.quarantined, true)
    assert.equal(result.code, 'quarantined')
    assert.equal(existsSync(dir), false, 'исходная копия перенесена')
    const target = result.dir
    assert.ok(existsSync(join(target, LOG_NAME)), 'лог в карантине')
    const record = JSON.parse(await readFile(join(target, DELETED_AT_FILE), 'utf8'))
    assert.equal(record.reason, 'manual')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('quarantineLocalCopy: старая карантинная копия уходит в .superseded-*, а не затирается', async () => {
  const env = await makeEnvironment()
  const id = `session-${randomUUID()}`
  const now = Date.now()
  try {
    const target = localQuarantineDir(env.home, id, now)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, LOG_NAME), 'старая карантинная копия', 'utf8')

    const dir = await writeLocalSession(env.home, env.projectPath, id)
    const result = await quarantineLocalCopy({
      home: env.home,
      sessionDir: dir,
      sessionId: id,
      reason: 'manual',
      now,
      retryDelayMs: 0,
    })
    assert.equal(result.quarantined, true)
    assert.equal(result.dir, target, 'карантин того же прохода')
    assert.equal(existsSync(dir), false)
    const newLog = await readFile(join(target, LOG_NAME))
    assert.notDeepEqual(newLog, Buffer.from('старая карантинная копия'), 'в карантине новая копия')

    const root = join(env.home, 'dsh-sync', 'deleted')
    const stamps = await readdir(root)
    const stampDir = stamps.sort().reverse()[0]
    const entries = await readdir(join(root, stampDir))
    const supersededName = entries.find(name => name.startsWith(`${id}${'.superseded-'}`))
    assert.ok(supersededName, 'старая копия перенесена в .superseded-*')
    const oldCopy = join(root, stampDir, supersededName, LOG_NAME)
    assert.equal(await readFile(oldCopy, 'utf8'), 'старая карантинная копия', 'старая копия не потеряна')
    assert.ok(localSupersededDir(target).includes('.superseded-'))
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('pull: сбой rename не удаляет копию (summary.quarantineFailed), следующий pull удаляет', async () => {
  const env = await makeEnvironment()
  const id = `session-${randomUUID()}`
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = env.home
  try {
    const dir = await writeLocalSession(env.home, env.projectPath, id)
    const marks = { sessions: {} }
    addTombstone(marks, id, 'device-other', { reason: 'manual', by: 'owner', title: 'Удалённая' })
    await writeTombstones(env.mirror, marks)

    __setQuarantineRenameForTest(async () => { throw fsError('EACCES') })
    try {
      const failed = await pull({ home: env.home, config: env.config })
      // summary.deleted появляется только при успешном удалении: при сбое его нет.
      assert.equal((failed.deleted ?? 0) === 0, true, 'неудачный перенос не считается удалением')
      assert.ok((failed.quarantineFailed ?? 0) >= 1, 'неудача видна в сводке')
      assert.ok(Array.isArray(failed.quarantineFailedIds) && failed.quarantineFailedIds.includes(id))
      assert.match(String(failed.warning), /карантин/i)
      assert.equal(existsSync(dir), true, 'копия сессии осталась на месте')
      assert.equal(existsSync(join(dir, LOG_NAME)), true)
    } finally {
      __resetQuarantineRenameForTest()
    }

    // Следующий проход (rename уже работает) доводит удаление до карантина.
    const retried = await pull({ home: env.home, config: env.config })
    assert.equal(retried.deleted, 1, 'повторный проход удаляет по той же метке')
    assert.equal(existsSync(dir), false, 'копия перенесена в карантин при повторе')
    const root = join(env.home, 'dsh-sync', 'deleted')
    const stamps = await readdir(root)
    assert.ok(stamps.length > 0)
    assert.ok(existsSync(join(root, stamps.sort().reverse()[0], id, LOG_NAME)), 'копия в локальном карантине')
  } finally {
    __resetQuarantineRenameForTest()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(env.root, { recursive: true, force: true })
  }
})
