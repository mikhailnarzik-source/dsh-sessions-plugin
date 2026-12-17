/**
 * Ядро безвозвратного удаления: deletion-ledger, permanent-delete (planId/TTL,
 * localOnly, fail-closed, слои), мигратор tombstones → ledger, протокол зеркала.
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
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'
import { encodeSegment } from '../lib/format.mjs'
import { LOG_FORMAT } from '../lib/frames.mjs'
import { protocolDescriptor, readProtocol, writeProtocol } from '../lib/mirror-meta.mjs'
import {
  appendDeletion,
  appendDeletionToFile,
  compactDeletionLedger,
  deletionLedgerDir,
  isDeleted,
  ledgerDeviceFile,
  makeLedgerEntry,
  readDeletionLedger,
  repoLedgerDir,
} from '../lib/deletion-ledger.mjs'
import { applyPermanentDelete, DELETE_LAYER_NAMES, planPermanentDelete } from '../lib/permanent-delete.mjs'
import { planPermanentDeleteMigration } from '../tools/migrate-permanent-delete.mjs'
import { addTombstone, readTombstones, writeTombstones } from '../lib/tombstones.mjs'
import { isDeclaredLocalOnly, readLocalOnly, writeLocalOnly, declareLocalOnly } from '../lib/session-modes.mjs'

function logBytes(projectPath, id, { parent = '' } = {}) {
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
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: 0 })}\n`)),
  ])
}

async function writeSession(dir, bytes) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function makeEnv() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-permanent-delete-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const projectDir = join(root, 'project')
  for (const dir of [home, mirror, projectDir]) await mkdir(dir, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    remote: '',
    repoDir: mirror,
    deviceId: 'device-pd',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: projectDir, title: 'alpha' } },
  }
  await saveConfig(home, config)
  return { root, home, mirror, projectDir, config }
}

// --- ledger ----------------------------------------------------------------

test('ledger: union по устройствам, raw id, без метаданных, dedupe и compact', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const raw = id.replace(/^session-/, '')
    const local = await appendDeletion({ home: env.home, repoDir: env.mirror, deviceId: 'device-a', ids: [id], reason: 'user', jobId: 'job-1', now: 1000 })
    assert.equal(local.ok, true)
    assert.equal(local.appended, 1)
    assert.equal(isDeleted(await readDeletionLedger({ home: env.home }), `session-${raw}`), true)
    assert.equal(isDeleted(await readDeletionLedger({ home: env.home }), raw), true)
    // Второе устройство пишет свой файл; union видит оба.
    const b = await appendDeletion({ home: env.home, repoDir: env.mirror, deviceId: 'device-b', sessionId: raw, reason: 'cascade', now: 2000 })
    assert.equal(b.ok, true)
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ok, true)
    assert.equal(ledger.ids.has(raw), true)
    assert.deepEqual(ledger.devices, ['device-a', 'device-b'])
    // Строка ledger компактная: только v/id/at/r/j, без title/size/parent.
    const line = (await readFile(join(deletionLedgerDir(env.home), ledgerDeviceFile('device-a')), 'utf8')).trim()
    const entry = JSON.parse(line)
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'id', 'j', 'r', 'v'])
    assert.equal(entry.v, 1)
    assert.equal(entry.id, raw)
    assert.equal(entry.r, 'user')
    assert.equal(entry.j, 'job-1')
    assert.equal(entry.at, 1000)
    // Повтор того же устройства не дублирует строку.
    const again = await appendDeletion({ home: env.home, repoDir: env.mirror, deviceId: 'device-a', ids: [id] })
    assert.equal(again.appended, 0)
    const file = join(deletionLedgerDir(env.home), ledgerDeviceFile('device-a'))
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 1)
    // compact убирает дубли, но не записи.
    await writeFile(file, `${line}\n${line}\n${JSON.stringify(makeLedgerEntry(`session-${randomUUID()}`, { at: 3000 }))}\n`, 'utf8')
    const compacted = await compactDeletionLedger(file)
    assert.equal(compacted.ok, true)
    assert.equal(compacted.compacted, 1)
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 2)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('ledger: битая строка — fail-closed, append не перезаписывает файл', async () => {
  const env = await makeEnv()
  try {
    const dir = join(repoLedgerDir(env.mirror))
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'device-x.jsonl')
    const validId = randomUUID()
    const broken = `{"v":1,"id":"${validId}","at":1,"r":"user"}\n{битая строка\n`
    await writeFile(file, broken, 'utf8')
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ok, false)
    assert.equal(ledger.code, 'ledger/corrupt')
    assert.equal(ledger.errors.length, 1)
    assert.equal(ledger.errors[0].line, 2)
    // Валидная строка до битой всё равно прочитана (fail-closed не теряет id).
    assert.equal(ledger.ids.has(validId), true)
    const appended = await appendDeletionToFile(file, [makeLedgerEntry('session-def')])
    assert.equal(appended.ok, false)
    assert.equal(appended.code, 'ledger/corrupt')
    assert.equal(await readFile(file, 'utf8'), broken, 'битый файл не тронут')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- permanent-delete ------------------------------------------------------

test('permanent-delete: план → planId → удаление всех слоёв без карантина и tombstones', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const bytes = logBytes(env.projectDir, id)
    const localDir = await writeSession(localSessionDir(env.home, env.projectDir, id), bytes)
    const mirrorDir = await writeSession(join(env.mirror, 'sessions', 'alpha', id), bytes)
    const legacyQuarantine = await writeSession(join(env.mirror, 'sessions', 'alpha', '_deleted', id), bytes)

    const planned = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: false })
    assert.equal(planned.code, 'confirm-required')
    assert.equal(typeof planned.planId, 'string')
    assert.ok(planned.planId.length > 10)
    assert.equal(planned.plan.layers.ledger.status, 'pending')
    assert.equal(existsSync(localDir), true, 'план ничего не удаляет')

    // Неверный planId — отказ, файлы целы.
    const rejected = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: 'plan-nope' })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'delete/plan-invalid')
    assert.equal(existsSync(localDir), true)

    const report = await applyPermanentDelete({
      home: env.home,
      config: env.config,
      ids: [id],
      confirm: true,
      planId: planned.planId,
      requirePlanId: true,
      deviceId: 'device-pd',
    })
    assert.equal(report.ok, true, JSON.stringify({ failed: report.failed, layers: report.layers }))
    assert.equal(report.overall, 'done')
    assert.ok(report.jobId.startsWith('del-'))
    assert.equal(report.alreadyDeleted, false)
    for (const name of DELETE_LAYER_NAMES) assert.ok(report.layers[name], `слой ${name} в отчёте`)
    assert.equal(report.layers.ledger.status, 'done')
    assert.equal(report.layers.local.status, 'done')
    assert.equal(report.layers.mirror.status, 'done')
    assert.equal(report.layers.attachments.status, 'done')
    assert.equal(report.layers.history.status, 'skipped')
    assert.equal(existsSync(localDir), false, 'локальная копия удалена')
    assert.equal(existsSync(mirrorDir), false, 'копия зеркала удалена')
    assert.equal(existsSync(legacyQuarantine), false, 'старый _deleted удалён')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', '_deleted')), false, '_deleted больше не создаётся')
    assert.equal(existsSync(join(env.mirror, 'tombstones.json')), false, 'tombstones не создаются')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'deleted')), false, 'локальный архив не создаётся')

    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ok, true)
    assert.equal(ledger.ids.has(id.replace(/^session-/, '')), true)
    assert.equal(ledger.entries.get(id.replace(/^session-/, '')).j, report.jobId)
    // job сохранён.
    const job = JSON.parse(await readFile(join(env.home, 'dsh-sync', 'delete-jobs', `${report.jobId}.json`), 'utf8'))
    assert.equal(job.overall, 'done')
    assert.equal(job.ids[0], id)
    // Повторный planId одноразовый.
    const reused = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: planned.planId })
    assert.equal(reused.ok, false)
    assert.equal(reused.code, 'delete/plan-invalid')

    // Идемпотентный повтор с новым планом: alreadyDeleted=true, ok=true.
    const second = await planPermanentDelete({ home: env.home, config: env.config, ids: [id] })
    const repeat = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: second.planId })
    assert.equal(repeat.ok, true, JSON.stringify(repeat.layers))
    assert.equal(repeat.alreadyDeleted, true)
    assert.equal(repeat.removed, 0)
    assert.equal(repeat.overall, 'done')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('permanent-delete: planId с истёкшим TTL отклоняется', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    await writeSession(localSessionDir(env.home, env.projectDir, id), logBytes(env.projectDir, id))
    const planned = await planPermanentDelete({ home: env.home, config: env.config, ids: [id] })
    const future = Date.now() + 11 * 60_000
    const rejected = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: planned.planId, now: future, requirePlanId: true })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'delete/plan-invalid')
    assert.match(rejected.message, /истёк|устарел/)
    assert.equal(existsSync(localSessionDir(env.home, env.projectDir, id)), true, 'ничего не удалено')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('permanent-delete: localOnly → 409 delete/local-only-disabled, ничего не удалено', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    await writeSession(localSessionDir(env.home, env.projectDir, id), logBytes(env.projectDir, id))
    const data = await readLocalOnly(join(env.home, 'dsh-sync'))
    declareLocalOnly(data, id, { by: 'owner' })
    await writeLocalOnly(join(env.home, 'dsh-sync'), data)
    const planned = await planPermanentDelete({ home: env.home, config: env.config, ids: [id] })
    const report = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: planned.planId })
    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(report.code, 'delete/local-only-disabled')
    assert.equal(existsSync(localSessionDir(env.home, env.projectDir, id)), true)
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ids.has(id.replace(/^session-/, '')), false, 'ledger не пишется при отказе')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('permanent-delete: битый ledger — fail-closed, ничего не удалено', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const localDir = await writeSession(localSessionDir(env.home, env.projectDir, id), logBytes(env.projectDir, id))
    const mirrorDir = await writeSession(join(env.mirror, 'sessions', 'alpha', id), logBytes(env.projectDir, id))
    const dir = join(repoLedgerDir(env.mirror))
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'device-x.jsonl')
    const broken = '{не json\n'
    await writeFile(file, broken, 'utf8')
    const report = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: 'ignored' })
    assert.equal(report.ok, false)
    assert.equal(report.code, 'ledger/corrupt')
    assert.equal(report.removed, 0)
    assert.equal(existsSync(localDir), true)
    assert.equal(existsSync(mirrorDir), true)
    assert.equal(await readFile(file, 'utf8'), broken, 'битый ledger не перезаписан')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('permanent-delete: session.lock → 409 при failOnLocked, ledger не пишется', async () => {
  const env = await makeEnv()
  try {
    const id = `session-${randomUUID()}`
    const localDir = await writeSession(localSessionDir(env.home, env.projectDir, id), logBytes(env.projectDir, id))
    await writeFile(join(localDir, 'session.lock'), '{}')
    const mirrorDir = await writeSession(join(env.mirror, 'sessions', 'alpha', id), logBytes(env.projectDir, id))
    const planned = await planPermanentDelete({ home: env.home, config: env.config, ids: [id] })
    const report = await applyPermanentDelete({ home: env.home, config: env.config, ids: [id], confirm: true, planId: planned.planId, failOnLocked: true })
    assert.equal(report.ok, false)
    assert.equal(report.status, 409)
    assert.equal(report.code, 'delete/session-locked')
    assert.equal(existsSync(localDir), true)
    assert.equal(existsSync(mirrorDir), true)
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ids.size, 0, 'ledger пуст — удаление не начиналось')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('permanent-delete: группа — родитель user, субагенты cascade; ребёнок удаляется везде', async () => {
  const env = await makeEnv()
  try {
    const parent = `session-${randomUUID()}`
    const child = `session-${randomUUID()}`
    await writeSession(localSessionDir(env.home, env.projectDir, parent), logBytes(env.projectDir, parent))
    await writeSession(localSessionDir(env.home, env.projectDir, child), logBytes(env.projectDir, child, { parent }))
    await writeSession(join(env.mirror, 'sessions', 'alpha', parent), logBytes(env.projectDir, parent))
    await writeSession(join(env.mirror, 'sessions', 'alpha', child), logBytes(env.projectDir, child, { parent }))
    const planned = await planPermanentDelete({ home: env.home, config: env.config, ids: [parent] })
    assert.deepEqual([...planned.ids].sort(), [parent, child].sort())
    const report = await applyPermanentDelete({ home: env.home, config: env.config, ids: [parent], confirm: true, planId: planned.planId })
    assert.equal(report.ok, true, JSON.stringify(report.failed))
    assert.equal(existsSync(localSessionDir(env.home, env.projectDir, parent)), false)
    assert.equal(existsSync(localSessionDir(env.home, env.projectDir, child)), false)
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', child)), false)
    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.entries.get(parent.replace(/^session-/, '')).r, 'user')
    assert.equal(ledger.entries.get(child.replace(/^session-/, '')).r, 'cascade')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- протокол --------------------------------------------------------------

test('протокол: LOG_FORMAT=6, protocol.json v3/minClient 1.5.3, dsh.format не понижается', async () => {
  assert.equal(LOG_FORMAT, 6)
  assert.deepEqual(protocolDescriptor(), { v: 3, minClient: '1.5.3', ledger: 'deletions', history: 'snapshot' })
  const env = await makeEnv()
  try {
    const written = await writeProtocol(env.mirror)
    assert.equal(written.v, 3)
    const read = await readProtocol(env.mirror)
    assert.equal(read.ledger, 'deletions')
    assert.equal(read.history, 'snapshot')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- миграция --------------------------------------------------------------

test('миграция: dry-run ничего не меняет; --apply переносит tombstones в ledger, чистит артефакты, идемпотентна', async () => {
  const env = await makeEnv()
  try {
    // Старое зеркало: tombstones.json с разными причинами и _deleted.
    const data = await readTombstones(env.mirror)
    const ids = {
      manual: `session-${randomUUID()}`,
      child: `session-${randomUUID()}`,
      madeLocal: `session-${randomUUID()}`,
      duplicate: `session-${randomUUID()}`,
      blank: `session-${randomUUID()}`,
      restored: `session-${randomUUID()}`,
    }
    addTombstone(data, ids.manual, 'device-old', { reason: 'manual', by: 'owner', title: 'не переносится' })
    addTombstone(data, ids.child, 'device-old', { reason: 'children', by: 'owner', parent: ids.manual })
    addTombstone(data, ids.madeLocal, 'device-old', { reason: 'made-local', by: 'owner' })
    addTombstone(data, ids.duplicate, 'device-old', { reason: 'duplicate', by: 'sync' })
    addTombstone(data, ids.blank, 'device-old', { reason: 'blank', by: 'sync' })
    addTombstone(data, ids.restored, 'device-old', { reason: 'manual', by: 'owner' })
    data.sessions[ids.restored].restoredAt = new Date().toISOString()
    data.sessions[ids.restored].reason = 'restored'
    await writeTombstones(env.mirror, data)

    const qDir = await writeSession(join(env.mirror, 'sessions', 'alpha', '_deleted', ids.manual), logBytes(env.projectDir, ids.manual))
    const backupsRoot = join(env.home, 'dsh-sync', 'backups', '2026-12-01')
    await mkdir(backupsRoot, { recursive: true })
    await writeFile(join(backupsRoot, `${ids.manual}.zstd`), 'old backup')
    await writeFile(join(backupsRoot, 'notes.txt'), 'не сессия')
    for (const name of ['verify-quarantine', 'blank-quarantine']) await mkdir(join(env.home, 'dsh-sync', name), { recursive: true })

    const dry = await planPermanentDeleteMigration({ home: env.home, mode: 'dry-run' })
    assert.equal(dry.ok, true)
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.ledger.entries, 4, 'manual, cascade, dedupe, blank; restored пропущен')
    assert.equal(dry.localOnly.ids.length, 1)
    assert.equal(existsSync(join(env.mirror, 'tombstones.json')), true, 'dry-run не трогает tombstones')
    assert.equal(existsSync(qDir), true, 'dry-run не трогает _deleted')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'deletions')), false, 'dry-run не пишет ledger')

    const applied = await planPermanentDeleteMigration({ home: env.home, mode: 'apply' })
    assert.equal(applied.ok, true)
    assert.equal(applied.ledger.added, 4)
    assert.equal(existsSync(join(env.mirror, 'tombstones.json')), false, 'tombstones.json удалён')
    assert.equal(existsSync(qDir), false, '_deleted удалён')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', '_deleted')), false)
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'backups', '2026-12-01', `${ids.manual}.zstd`)), false, 'сессионный бэкап удалён')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'backups', '2026-12-01', 'notes.txt')), true, 'не-сессионный файл остался')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'verify-quarantine')), false)
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'blank-quarantine')), false)

    const ledger = await readDeletionLedger({ home: env.home, repoDir: env.mirror })
    assert.equal(ledger.ok, true)
    const key = id => id.replace(/^session-/, '')
    assert.equal(ledger.entries.get(key(ids.manual)).r, 'user')
    assert.equal(ledger.entries.get(key(ids.child)).r, 'cascade')
    assert.equal(ledger.entries.get(key(ids.duplicate)).r, 'dedupe')
    assert.equal(ledger.entries.get(key(ids.blank)).r, 'blank')
    assert.equal(ledger.ids.has(key(ids.restored)), false, 'restored пропущен')
    assert.equal(ledger.ids.has(key(ids.madeLocal)), false, 'made-local не в ledger')
    // Заголовок/размер в ledger не переносятся.
    const rawLine = await readFile(join(repoLedgerDir(env.mirror), ledgerDeviceFile('device-pd')), 'utf8')
    assert.doesNotMatch(rawLine, /не переносится|title|size/)
    // made-local → local-only.json.
    const localOnly = await readLocalOnly(join(env.home, 'dsh-sync'))
    assert.equal(isDeclaredLocalOnly(localOnly, ids.madeLocal), true)
    assert.equal(isDeclaredLocalOnly(localOnly, ids.manual), false)

    // Повтор идемпотентен: новых записей и артефактов нет.
    const again = await planPermanentDeleteMigration({ home: env.home, mode: 'apply' })
    assert.equal(again.ok, true)
    assert.equal(again.ledger.entries, 0)
    assert.equal(again.ledger.added, 0)
    assert.equal(again.artifacts.length, 0)
    assert.equal((await readFile(join(repoLedgerDir(env.mirror), ledgerDeviceFile('device-pd')), 'utf8')).trim().split('\n').length, 4)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
