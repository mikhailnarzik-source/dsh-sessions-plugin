/**
 * Задача 48 (ядро): «удалить навсегда» — сессия уходит локально, из рабочей
 * копии зеркала, из всех версий `_deleted`, из резерва, из локального архива,
 * из бэкапов и из конфликтных копий; вложения без оставшихся ссылок удаляются,
 * общие — остаются.
 *
 * Покрытие требований:
 *  T1 — план: все места и байты, группы, вложения, предупреждение о git;
 *  T2 — подтверждение, идемпотентность, журнал/отчёт, busy;
 *  T3 — пересчёт ссылок вложений (общие и «чужие» объекты не трогаются);
 *  T5 — группа «родитель+дети» одним вызовом, частичные ошибки в отчёте;
 *  T8 — отчёт: что удалено/где/сколько байт, журнал с датой и устройством;
 *  + без dsh-expenses, чистка резерва dry/confirm, feature-detect расходов.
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
import { withMirrorLock } from '../lib/mirror-write.mjs'
import { readTombstones } from '../lib/tombstones.mjs'
import { isDeleted, readDeletionLedger } from '../lib/deletion-ledger.mjs'
import {
  GIT_HISTORY_WARNING,
  applyDeleteEverywhere,
  applySecondaryPrune,
  attachmentHashesOfBytes,
  collectDeleteEverywherePlan,
  collectSecondaryPrunePlan,
  expandDeleteIds,
  notifyExpensesSessionDeleted,
  readDeleteJournal,
} from '../lib/delete-everywhere.mjs'

const EXCLUSIVE_HASH = 'a'.repeat(64)
const SHARED_HASH = 'b'.repeat(64)
const FOREIGN_HASH = 'c'.repeat(64)
const CONFLICT_HASH = 'd'.repeat(64)

/** Фреймы лога: заголовок + события (каждое событие — отдельный zstd-кадр). */
function logBytes(projectPath, id, { parent = '', title = '', attachmentHashes = [], extra = [] } = {}) {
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
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  const events = []
  if (title !== '') events.push({ type: 'session/title', data: { title } })
  for (const hash of attachmentHashes) {
    events.push({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: `attachmentId":"sha256:${hash}` }] } } })
  }
  events.push(...extra, { seq: 0 })
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

/** Записать каталог копии сессии с логом и, при желании, sidecar. */
async function writeCopy(dir, bytes, { title = '', sidecar = true } = {}) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  if (sidecar) await writeFile(join(dir, 'session.json'), JSON.stringify({ id: '', title }))
  return dir
}

/** Собрать временное окружение: home, зеркало, резерв (кеш + папка облака). */
async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-everywhere-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const replicaCache = join(root, 'replica-cache')
  const replicaFolder = join(root, 'replica-folder')
  const projectDir = join(root, 'project')
  for (const dir of [home, mirror, replicaCache, replicaFolder, projectDir]) await mkdir(dir, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-delete-everywhere',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: projectDir, title: 'alpha' } },
    secondary: { enabled: true, backend: 'folder', repoDir: replicaCache, folderDir: replicaFolder },
  }
  await saveConfig(home, config)
  return { root, home, mirror, replicaCache, replicaFolder, projectDir, config }
}

/** Похоронить окружение. */
async function dropEnvironment(env) {
  await rm(env.root, { recursive: true, force: true })
}

/** Написать объект вложения (имя файла — его sha256) в указанный корень. */
async function writeAttachment(root, hash, text) {
  const dir = join(root, 'objects', hash.slice(0, 2))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, hash), text)
  return join(dir, hash)
}

/**
 * Базовый расклад «копия везде»: локально, рабочая копия зеркала, две версии в
 * `_deleted` (прямая и `<stamp>/<id>`), копия резерва (кеш и папка), локальный
 * архив, бэкап, конфликтная копия.
 */
async function arrangeEverywhereCopies(env, ids, { parent = '', title = 'Сессия везде', attachments = [] } = {}) {
  const suffix = randomUUID().slice(0, 8)
  const copies = []
  for (const [index, id] of ids.entries()) {
    const bytes = logBytes(env.projectDir, id, {
      parent: index === 0 ? '' : parent,
      title: index === 0 ? title : `Субагент ${index}`,
      attachmentHashes: index === 0 ? attachments : [],
    })
    copies.push(await writeCopy(localSessionDir(env.home, env.projectDir, id), bytes, { title: index === 0 ? title : '' }))
    copies.push(await writeCopy(join(env.mirror, 'sessions', 'alpha', id), bytes, { title: index === 0 ? title : '' }))
    copies.push(await writeCopy(join(env.mirror, 'sessions', 'alpha', '_deleted', id), bytes))
    copies.push(await writeCopy(join(env.mirror, 'sessions', 'alpha', '_deleted', `2026-12-01T08-03-41-078Z`, id), bytes))
    copies.push(await writeCopy(join(env.replicaCache, 'sessions', 'alpha', id), bytes))
    copies.push(await writeCopy(join(env.replicaFolder, 'sessions', 'alpha', id), bytes))
    copies.push(await writeCopy(join(env.home, 'dsh-sync', 'deleted', `2026-12-02T10-00-00-000Z`, id), bytes))
    const backupDir = join(env.home, 'dsh-sync', 'backups', `2026-12-03T10-00-00-000Z-${suffix}`, 'alpha')
    await mkdir(backupDir, { recursive: true })
    await writeFile(join(backupDir, `${id}.zstd`), bytes)
  }
  // Конфликтная копия облачного клиента: другой каталог, тот же id в заголовке.
  const conflictId = ids[0]
  copies.push(await writeCopy(join(env.mirror, 'sessions', 'alpha', `${conflictId} (conflicted copy 2026-12-03)`), logBytes(env.projectDir, conflictId)))
  return copies
}

test('T1: план находит все копии, байты, группу и вложения; git не переписывается', async () => {
  const env = await makeEnvironment()
  try {
    const parent = `session-${randomUUID()}`
    const child = `session-${randomUUID()}`
    await arrangeEverywhereCopies(env, [parent, child], { parent, title: 'Родитель', attachments: [EXCLUSIVE_HASH, SHARED_HASH] })
    // Вложение: одно только у удаляемой сессии, второе — ещё и у чужой сессии.
    await writeAttachment(join(env.home, 'attachments', 'v1'), EXCLUSIVE_HASH, 'exclusive')
    await writeAttachment(join(env.home, 'attachments', 'v1'), SHARED_HASH, 'shared')
    await writeAttachment(join(env.mirror, 'attachments'), EXCLUSIVE_HASH, 'exclusive-mirror')
    await writeAttachment(join(env.replicaCache, 'attachments'), EXCLUSIVE_HASH, 'exclusive-replica')
    const foreign = `session-${randomUUID()}`
    const foreignDir = localSessionDir(env.home, env.projectDir, foreign)
    await writeCopy(foreignDir, logBytes(env.projectDir, foreign, { title: 'Чужая', attachmentHashes: [SHARED_HASH, FOREIGN_HASH] }))
    await writeAttachment(join(env.home, 'attachments', 'v1'), FOREIGN_HASH, 'foreign')

    const plan = await collectDeleteEverywherePlan({ home: env.home, config: env.config, ids: [parent] })
    assert.equal(plan.ok, true)
    assert.deepEqual([...plan.ids].sort(), [parent, child].sort(), 'родитель тянет детей')
    assert.equal(plan.groups.length, 1)
    assert.equal(plan.groups[0].children.length, 1)
    const kinds = new Set(plan.locations.map(item => item.kind))
    for (const kind of [
      'local-session', 'mirror-session', 'mirror-quarantine', 'replica-session',
      'local-quarantine', 'backup', 'mirror-session-conflict',
    ]) {
      assert.ok(kinds.has(kind), `в плане есть копия ${kind}`)
    }
    assert.ok(plan.totalBytes > 0, 'байты посчитаны')
    assert.equal(plan.locations.filter(item => item.kind === 'mirror-quarantine').length >= 2, true, 'все версии _deleted')
    assert.ok(plan.warnings.includes(GIT_HISTORY_WARNING), 'предупреждение про историю git')
    assert.equal(plan.git.rewritten, false)
    const deleteHashes = plan.attachments.delete.map(item => item.hash)
    assert.ok(deleteHashes.includes(EXCLUSIVE_HASH), 'вложение только удаляемой сессии — к удалению')
    assert.equal(deleteHashes.includes(SHARED_HASH), false, 'общее вложение остаётся')
    assert.equal(deleteHashes.includes(FOREIGN_HASH), false, 'чужое вложение не трогается')
    const kept = plan.attachments.keep.find(item => item.hash === SHARED_HASH)
    assert.ok(kept !== undefined && kept.refs >= 1, 'у общего вложения пересчитаны ссылки')
    const exclusivePaths = plan.attachments.delete.find(item => item.hash === EXCLUSIVE_HASH).paths
    assert.ok(exclusivePaths.length >= 3, 'копии вложения в локальном/зеркальном/резервном хранилище')
  } finally {
    await dropEnvironment(env)
  }
})

test('T2: без confirm ничего не удаляется; с confirm — всё, повтор идемпотентен', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const copies = await arrangeEverywhereCopies(env, [id], { title: 'Удаляемая', attachments: [EXCLUSIVE_HASH] })
    await writeAttachment(join(env.home, 'attachments', 'v1'), EXCLUSIVE_HASH, 'exclusive')
    await writeAttachment(join(env.mirror, 'attachments'), EXCLUSIVE_HASH, 'exclusive-mirror')

    const refused = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id] })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'confirm-required')
    assert.equal(refused.plan.ok, true)
    for (const dir of copies) assert.ok(existsSync(dir), `без confirm копия цела: ${dir}`)

    const report = await applyDeleteEverywhere({
      home: env.home,
      config: env.config,
      ids: [id],
      confirm: true,
      deviceId: 'device-test',
    })
    assert.equal(report.ok, true, JSON.stringify(report.failed))
    assert.equal(report.partial, false)
    assert.ok(report.removed >= copies.length, `удалены все копии (${report.removed})`)
    assert.ok(report.removedBytes > 0)
    assert.equal(report.removedByKind['local-session'], 1)
    assert.ok((report.removedByKind['mirror-session'] ?? 0) + (report.removedByKind['mirror-session-conflict'] ?? 0) >= 2, 'рабочая и конфликтная копии')
    assert.equal(report.removedByKind['mirror-session-conflict'], 1, 'конфликтная копия классифицирована отдельно')
    assert.ok(report.removedByKind['mirror-quarantine'] >= 2, 'все версии _deleted')
    assert.ok(report.removedByKind['replica-session'] >= 1, 'резерв')
    assert.ok(report.removedByKind['local-quarantine'] >= 1)
    assert.ok(report.removedByKind['backup'] >= 1)
    assert.equal(report.attachments.removed, 1)
    for (const dir of copies) assert.equal(existsSync(dir), false, `копия удалена: ${dir}`)
    assert.equal(existsSync(join(env.home, 'attachments', 'v1', 'objects', EXCLUSIVE_HASH.slice(0, 2), EXCLUSIVE_HASH)), false, 'локальное вложение удалено')
    assert.equal(existsSync(join(env.mirror, 'attachments', 'objects', EXCLUSIVE_HASH.slice(0, 2), EXCLUSIVE_HASH)), false, 'зеркальное вложение удалено')
    assert.equal(report.idempotent, false)

    // Журнал: дата, устройство, начало и итог destructive-шага.
    const journal = await readDeleteJournal(env.home)
    assert.ok(journal.length >= 2)
    assert.equal(journal[0].status, 'started')
    assert.equal(journal[0].deviceId, 'device-test')
    assert.ok(typeof journal[0].at === 'string' && journal[0].at.length > 10)
    assert.equal(journal[journal.length - 1].status, 'done')
    assert.ok(journal[journal.length - 1].bytes > 0)
    const history = (await readFile(join(env.home, 'dsh-sync', 'history.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(history.some(row => row.action === 'delete-everywhere' && row.deviceId === 'device-test'), 'итог в общем журнале')

    // Повтор: копий нет, но действие не падает и ничего не ломает.
    const again = await applyDeleteEverywhere({
      home: env.home,
      config: env.config,
      ids: [id],
      confirm: true,
      deviceId: 'device-test',
    })
    assert.equal(again.ok, true)
    assert.equal(again.removed, 0)
    assert.equal(again.idempotent, true)
    const journalAgain = await readDeleteJournal(env.home)
    assert.equal(journalAgain[journalAgain.length - 1].status, 'done')
  } finally {
    await dropEnvironment(env)
  }
})

test('T3: общие вложения остаются с пересчётом, чужие объекты не удаляются', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const keeper = `session-${randomUUID()}`
    await arrangeEverywhereCopies(env, [id], { attachments: [EXCLUSIVE_HASH, SHARED_HASH] })
    await writeCopy(localSessionDir(env.home, env.projectDir, keeper), logBytes(env.projectDir, keeper, { attachmentHashes: [SHARED_HASH] }))
    const exclusiveLocal = await writeAttachment(join(env.home, 'attachments', 'v1'), EXCLUSIVE_HASH, 'exclusive')
    const sharedLocal = await writeAttachment(join(env.home, 'attachments', 'v1'), SHARED_HASH, 'shared')
    const foreign = await writeAttachment(join(env.home, 'attachments', 'v1'), FOREIGN_HASH, 'nobody-references')

    const report = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id], confirm: true })
    assert.equal(report.ok, true)
    assert.equal(existsSync(exclusiveLocal), false, 'эксклюзивное вложение удалено')
    assert.equal(existsSync(sharedLocal), true, 'общее вложение оставлено')
    assert.equal(existsSync(foreign), true, 'объект без ссылок не удалён (не был указан ссылкой удаляемой сессии)')
    assert.equal(report.attachments.keptShared, 1, 'пересчёт ссылок: 1 общее вложение')
  } finally {
    await dropEnvironment(env)
  }
})

test('T5: группа «родитель + субагенты» удаляется одним вызовом; частичные ошибки в отчёте', async () => {
  const env = await makeEnvironment()
  try {
    const parent = `session-${randomUUID()}`
    const kids = [`session-${randomUUID()}`, `session-${randomUUID()}`]
    await arrangeEverywhereCopies(env, [parent, ...kids], { parent, title: 'Родитель с детьми' })
    const expanded = await expandDeleteIds({ home: env.home, config: env.config, ids: [parent] })
    assert.deepEqual([...expanded.ids].sort(), [parent, ...kids].sort())
    assert.equal(expanded.children.length, 2)

    // Частичная ошибка: одна зеркальная копия «не удаляется» — остальные должны уйти.
    const mirrorParentDir = join(env.mirror, 'sessions', 'alpha', parent)
    const broken = join(env.mirror, 'sessions', 'alpha', kids[0])
    const remove = async (target, options) => {
      if (target === broken) {
        const error = new Error('файл занят')
        error.code = 'EBUSY'
        throw error
      }
      return rm(target, options)
    }
    const report = await applyDeleteEverywhere({
      home: env.home,
      config: env.config,
      ids: [parent],
      confirm: true,
      deviceId: 'device-group',
      remove,
    })
    assert.equal(report.ok, false, 'частичная ошибка видна в отчёте')
    assert.equal(report.partial, true)
    assert.equal(report.failedCount, 1)
    assert.equal(report.failed[0].path, broken)
    assert.equal(existsSync(broken), true, 'сбойная копия осталась (не полуудалена)')
    assert.equal(existsSync(mirrorParentDir), false, 'остальные копии удалены')
    assert.equal(report.ids.length, 3, 'в отчёте вся группа')
    const journal = await readDeleteJournal(env.home)
    assert.equal(journal[journal.length - 1].status, 'partial')
    // Повторный запуск после «разблокировки» доводит дело до конца.
    const retry = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [parent], confirm: true, deviceId: 'device-group' })
    assert.equal(retry.ok, true)
    assert.equal(existsSync(broken), false)
  } finally {
    await dropEnvironment(env)
  }
})

test('T8: отчёт содержит «что/где/сколько», историю git не переписываем, expenses не тронут', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    await arrangeEverywhereCopies(env, [id])
    const expensesFile = join(env.home, 'dsh-expenses', 'sessions.json')
    await mkdir(join(env.home, 'dsh-expenses'), { recursive: true })
    await writeFile(expensesFile, JSON.stringify({
      version: 1,
      sessions: { [id]: { id, createdAt: 1_800_000_000_000, costUsd: 1.25, title: 'История' } },
    }, null, 2))

    const report = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id], confirm: true, deviceId: 'device-report' })
    assert.equal(report.ok, true)
    assert.equal(report.confirmed, true)
    assert.equal(report.deviceId, 'device-report')
    assert.ok(Array.isArray(report.removedDetails) && report.removedDetails.length > 0, 'детали «где удалено»')
    for (const row of report.removedDetails) {
      assert.ok(typeof row.kind === 'string' && row.kind !== '')
      assert.ok(typeof row.path === 'string' && row.path !== '')
      assert.ok(Number(row.bytes) > 0)
    }
    assert.ok(report.removedBytes > 0, 'сколько байт')
    assert.equal(report.git.rewritten, false)
    assert.ok(report.warnings.includes(GIT_HISTORY_WARNING))
    // CLI не пишет в чужой dsh-expenses: файл остаётся без изменений.
    const expensesAfter = JSON.parse(await readFile(expensesFile, 'utf8'))
    const key = Object.keys(expensesAfter.sessions).find(item => item === id || item === id.replace(/^session-/, ''))
    assert.ok(key, 'запись в расходах осталась')
    assert.equal(expensesAfter.sessions[key].deleted, undefined, 'пометку удаления CLI не ставит')
    assert.equal(expensesAfter.sessions[key].costUsd, 1.25, 'сумма истории сохранена')
    assert.ok(report.expenses !== undefined)
  } finally {
    await dropEnvironment(env)
  }
})

test('T2b: занятое зеркало — действие не начинается, отдаёт busy (для 409)', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const dir = localSessionDir(env.home, env.projectDir, id)
    await writeCopy(dir, logBytes(env.projectDir, id))
    const previousWait = process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
    process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = '120'
    try {
      const holder = withMirrorLock(env.home, 'sync-host', () => new Promise(resolve => setTimeout(resolve, 400)))
      await new Promise(resolve => setTimeout(resolve, 30))
      const report = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id], confirm: true, deviceId: 'device-busy' })
      assert.equal(report.ok, false)
      assert.equal(report.busy, true)
      assert.equal(report.code, 'mirror/busy')
      assert.ok(existsSync(dir), 'при busy ничего не удалено')
      await holder
    } finally {
      if (previousWait === undefined) delete process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
      else process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = previousWait
    }
  } finally {
    await dropEnvironment(env)
  }
})

test('D8-хвост: ledger пишется CLI-режимом (родитель user, дети cascade), tombstones не создаются', async () => {
  const env = await makeEnvironment()
  try {
    const parent = `session-${randomUUID()}`
    const child = `session-${randomUUID()}`
    await arrangeEverywhereCopies(env, [parent, child], { parent })
    const report = await applyDeleteEverywhere({
      home: env.home,
      config: env.config,
      ids: [parent],
      confirm: true,
      writeTombstones: true,
      deviceId: 'device-cli',
    })
    assert.equal(report.ok, true)
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ok, true)
    assert.equal(isDeleted(ledger, parent), true)
    assert.equal(isDeleted(ledger, child), true)
    assert.equal(ledger.entries.get(parent.replace(/^session-/, '')).r, 'user')
    assert.equal(ledger.entries.get(child.replace(/^session-/, '')).r, 'cascade')
    assert.equal(existsSync(join(env.mirror, 'tombstones.json')), false, 'tombstones больше не пишутся')
  } finally {
    await dropEnvironment(env)
  }
})

test('D6: чистка резерва — dry-run показывает лишние каталоги, confirm удаляет с байтами', async () => {
  const env = await makeEnvironment()
  try {
    const keepId = `session-${randomUUID()}`
    const missingId = `session-${randomUUID()}`
    const deletedId = `session-${randomUUID()}`
    const orphanId = `session-${randomUUID()}`
    // В зеркале есть keepId и tombstone для deletedId; missingId нет вовсе (но
    // локально он есть), orphanId есть только в резерве — это «единственная копия».
    await writeCopy(join(env.mirror, 'sessions', 'alpha', keepId), logBytes(env.projectDir, keepId))
    await writeCopy(join(env.mirror, 'sessions', 'alpha', '_deleted', deletedId), logBytes(env.projectDir, deletedId))
    await writeCopy(localSessionDir(env.home, env.projectDir, missingId), logBytes(env.projectDir, missingId))
    await writeFile(join(env.mirror, 'tombstones.json'), JSON.stringify({
      version: 2,
      updatedAt: new Date().toISOString(),
      sessions: { [deletedId]: { at: new Date().toISOString(), device: 'd', reason: 'manual', by: 'owner' } },
    }))
    const keepReplica = join(env.replicaCache, 'sessions', 'alpha', keepId)
    const missingReplica = join(env.replicaCache, 'sessions', 'alpha', missingId)
    const deletedReplica = join(env.replicaCache, 'sessions', 'alpha', '_deleted', deletedId)
    const orphanReplica = join(env.replicaCache, 'sessions', 'alpha', orphanId)
    await writeCopy(keepReplica, logBytes(env.projectDir, keepId))
    await writeCopy(missingReplica, logBytes(env.projectDir, missingId))
    await writeCopy(deletedReplica, logBytes(env.projectDir, deletedId))
    await writeCopy(orphanReplica, logBytes(env.projectDir, orphanId))
    const folderMissing = join(env.replicaFolder, 'sessions', 'alpha', missingId)
    await writeCopy(folderMissing, logBytes(env.projectDir, missingId))

    const plan = await collectSecondaryPrunePlan({ home: env.home, config: env.config })
    assert.equal(plan.ok, true)
    assert.equal(plan.count >= 3, true, `в плане лишние каталоги (${plan.count})`)
    const missing = plan.items.filter(item => item.id === missingId)
    assert.ok(missing.some(item => item.reason === 'missing-in-mirror'), 'id, которого нет в зеркале (локально есть)')
    const deleted = plan.items.filter(item => item.id === deletedId)
    assert.ok(deleted.some(item => item.reason === 'tombstoned'), 'id, помеченный удалённым')
    const orphan = plan.items.find(item => item.id === orphanId)
    assert.equal(orphan.reason, 'only-replica', 'единственная копия помечена отдельно')
    assert.equal(orphan.onlyCopy, true)
    assert.equal(plan.onlyReplica, 1)
    assert.ok(plan.warnings.some(text => /единственные копии/.test(text)))
    assert.equal(plan.items.some(item => item.id === keepId), false, 'живая копия не в плане')
    assert.ok(plan.totalBytes > 0)
    assert.ok(existsSync(missingReplica), 'dry-run ничего не удалил')

    const refused = await applySecondaryPrune({ home: env.home, config: env.config })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'confirm-required')
    assert.ok(existsSync(missingReplica))

    const needsExplicit = await applySecondaryPrune({ home: env.home, config: env.config, confirm: true, deviceId: 'device-prune' })
    assert.equal(needsExplicit.ok, false)
    assert.equal(needsExplicit.code, 'only-replica-required', 'единственные копии требуют отдельного allowOnlyCopy')
    assert.ok(existsSync(orphanReplica), 'без allowOnlyCopy единственная копия не удалена')

    const report = await applySecondaryPrune({ home: env.home, config: env.config, confirm: true, deviceId: 'device-prune', allowOnlyCopy: true })
    assert.equal(report.ok, true)
    assert.ok(report.removed >= 3)
    assert.ok(report.removedBytes > 0)
    assert.equal(report.onlyReplica, 1, 'в отчёте видно, что удалена единственная копия')
    assert.equal(existsSync(missingReplica), false)
    assert.equal(existsSync(deletedReplica), false)
    assert.equal(existsSync(orphanReplica), false)
    assert.equal(existsSync(folderMissing), false, 'папка облака тоже почищена')
    assert.ok(existsSync(keepReplica), 'живая копия резерва осталась')
    const journal = await readDeleteJournal(env.home)
    assert.equal(journal[journal.length - 1].deviceId, 'device-prune')
    assert.equal(journal[journal.length - 1].action, 'secondary-prune')
  } finally {
    await dropEnvironment(env)
  }
})

test('чистка резерва заблокирована, если зеркало недоступно (даже с confirm и allowOnlyCopy)', async () => {
  const env = await makeEnvironment()
  try {
    const orphanId = `session-${randomUUID()}`
    const orphanReplica = join(env.replicaCache, 'sessions', 'alpha', orphanId)
    await writeCopy(orphanReplica, logBytes(env.projectDir, orphanId))
    const brokenConfig = { ...env.config, repoDir: join(env.root, 'missing-mirror') }
    const plan = await collectSecondaryPrunePlan({ home: env.home, config: brokenConfig })
    assert.equal(plan.blocked, true, 'план помечен как опасный')
    assert.match(plan.blockReason, /зеркало недоступно/)
    const result = await applySecondaryPrune({
      home: env.home,
      config: brokenConfig,
      confirm: true,
      allowOnlyCopy: true,
      deviceId: 'device-prune',
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'prune/blocked')
    assert.ok(existsSync(orphanReplica), 'копия резерва не удалена при недоступном зеркале')
  } finally {
    await dropEnvironment(env)
  }
})

test('резерв не настроен: чистка — пустой план, а не ошибка', async () => {
  const env = await makeEnvironment()
  try {
    const config = { ...env.config, secondary: { enabled: false, backend: 'folder' } }
    const plan = await collectSecondaryPrunePlan({ home: env.home, config })
    assert.equal(plan.ok, true)
    assert.equal(plan.count, 0)
    assert.match(plan.message, /не настроен/)
  } finally {
    await dropEnvironment(env)
  }
})

test('expenses: feature-detect — недоступен не ошибка, доступен — помечает', async () => {
  // Destructive-путь принимает только UUID (намеренно, чтобы не удалить чужое).
  const ids = [`session-${randomUUID()}`]
  // Нет connection/createSharedFetchHandler — просто skipped.
  assert.deepEqual(await notifyExpensesSessionDeleted(null, { ids }), { ok: false, skipped: 'connection-missing' })
  assert.deepEqual(
    await notifyExpensesSessionDeleted({ fetch: { register: () => {} } }, { ids }),
    { ok: false, skipped: 'connection-missing' },
  )
  // Маршрута нет (404) — тоже не ошибка удаления.
  const missingRoute = {
    browserPeer: { id: 'peer' },
    createSharedFetchHandler: () => ({ fetch: async () => new Response('{}', { status: 404 }) }),
  }
  assert.deepEqual(await notifyExpensesSessionDeleted(missingRoute, { ids }), { ok: false, skipped: 'route-missing', status: 404 })
  // Маршрут есть: тело запроса содержит ids/deletedAt/deletedBy.
  let seenBody
  const available = {
    browserPeer: { id: 'peer' },
    createSharedFetchHandler: (prefix) => ({
      fetch: async (request, peer) => {
        assert.equal(prefix, '/api')
        assert.equal(peer, available.browserPeer)
        assert.equal(new URL(request.url).pathname, '/api/dsh-expenses/session-deleted')
        seenBody = await request.json()
        return new Response(JSON.stringify({ ok: true, marked: ids, missing: [] }), { status: 200 })
      },
    }),
  }
  const ok = await notifyExpensesSessionDeleted(available, { ids, deletedAt: '2026-12-07T00:00:00.000Z', deletedBy: 'device-x' })
  assert.equal(ok.ok, true)
  assert.equal(ok.marked, 1)
  assert.deepEqual(seenBody, { ids, deletedAt: '2026-12-07T00:00:00.000Z', deletedBy: 'device-x' })
  // Исключение моста — skipped, а не падение удаления.
  const broken = {
    browserPeer: {},
    createSharedFetchHandler: () => ({ fetch: async () => { throw new Error('нет связи') } }),
  }
  assert.deepEqual(await notifyExpensesSessionDeleted(broken, { ids }), { ok: false, skipped: 'error' })
})

test('безопасность: открытая сессия (session.lock) не удаляется, остальное — да', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const localDir = await writeCopy(localSessionDir(env.home, env.projectDir, id), logBytes(env.projectDir, id))
    await writeFile(join(localDir, 'session.lock'), '{}')
    const mirrorDir = await writeCopy(join(env.mirror, 'sessions', 'alpha', id), logBytes(env.projectDir, id))
    const report = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id], confirm: true, deviceId: 'device-lock' })
    assert.equal(report.ok, false, 'открытая копия не даёт «удалено везде»')
    assert.equal(report.overall, 'partial')
    assert.equal(report.skippedLocked, 1)
    assert.equal(report.partial, true, 'открытая копия — не «полностью удалено»')
    assert.equal(report.layers.local.status, 'failed')
    assert.ok(existsSync(localDir), 'каталог открытой сессии не тронут')
    assert.equal(existsSync(mirrorDir), false, 'остальные копии удалены')
    assert.ok(report.warnings.some(text => /открыта/.test(text)))
  } finally {
    await dropEnvironment(env)
  }
})

test('вложение: хеши читаются из кадров лога (формат ссылок DSH)', () => {
  const bytes = logBytes('/work/project', 'session-x', { attachmentHashes: [EXCLUSIVE_HASH] })
  const hashes = [...attachmentHashesOfBytes(bytes)]
  assert.deepEqual(hashes, [EXCLUSIVE_HASH])
})
