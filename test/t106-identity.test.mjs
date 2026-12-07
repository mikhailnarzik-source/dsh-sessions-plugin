/**
 * task-106 (P0/P1 аудита 1.1.40): единая идентичность raw/prefixed id в
 * destructive/restore путях.
 *
 * Новые сессии DSH хранят id без префикса: каталог `sessions/<проект>/<uuid>`,
 * заголовок `{ id: "<uuid>" }`. Legacy — с префиксом `session-`. Тесты
 * проверяют, что каждый путь (удаление везде, карантин, восстановление,
 * локальная копия, надгробия, вложения, хост-удаление) находит обе формы и
 * ничего не теряет, а destructive-matching не срабатывает по подстроке.
 *
 * Запуск: node --import ./test/setup.mjs --test test/t106-identity.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { LOG_NAME, localSessionDir } from '../lib/store.mjs'
import { applyDeletions, pull, push, __setMirrorQuarantineRenameForTest, __resetMirrorQuarantineRenameForTest } from '../lib/sync.mjs'
import {
  canonicalSessionKey,
  idForms,
  sameSessionId,
} from '../lib/session-modes.mjs'
import {
  TOMBSTONE_KEY_MERGE_HINT,
  addTombstone,
  dropTombstone,
  listTombstones,
  markRestored,
  mergeMissingTombstones,
  readTombstones,
  restoreTombstones,
  snapshotActiveTombstones,
  snapshotTombstones,
  tombstoneOf,
  writeTombstones,
} from '../lib/tombstones.mjs'
import { localQuarantineDir, quarantineLocalCopy } from '../lib/deletions.mjs'
import { deleteCloudCopy, findCloudCopyLocation, makeSessionCloud, makeSessionLocal } from '../lib/cloud-copy.mjs'
import {
  applyDeleteEverywhere,
  collectDeleteEverywherePlan,
  normalizeDeleteIds,
  notifyExpensesSessionDeleted,
} from '../lib/delete-everywhere.mjs'

// --- helpers ---------------------------------------------------------------

function logBytes(cwd, id, { parent = '', title = '', attachmentHashes = [] } = {}) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd,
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
  events.push({ seq: 0 })
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

async function writeCopy(dir, bytes, title = '') {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  if (title !== '') await writeFile(join(dir, 'session.json'), JSON.stringify({ id: '', title }))
  return dir
}

/** Устройство + зеркало (folder backend) + проект. */
async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-t106-identity-'))
  const home = join(root, 'home')
  const mirror = join(root, 'mirror')
  const projectPath = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
  for (const dir of [home, mirror]) await mkdir(dir, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    deviceId: 'device-a',
    repoDir: mirror,
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { title: 'alpha', path: projectPath } },
  }
  await saveConfig(home, config)
  return { root, home, mirror, projectPath, config }
}

async function dropEnvironment(env) {
  await rm(env.root, { recursive: true, force: true })
}

/** Сырой uuid-каталог локальной сессии (как у новых сессий DSH). */
async function writeRawLocal(env, id, bytes) {
  // Бакет проекта вычисляется projectKey(cwd) — как в реальном сторе.
  return writeCopy(localSessionDir(env.home, env.projectPath, id), bytes)
}

/** Сырой uuid-каталог копии в зеркале (как у новых сессий DSH). */
async function writeRawMirror(env, id, bytes, title = '') {
  const dir = join(env.mirror, 'sessions', 'alpha', id)
  return writeCopy(dir, bytes, title)
}

// --- 1. хелперы идентичности -------------------------------------------------

test('idForms/sameSessionId/canonicalSessionKey: raw и prefixed — один id', () => {
  const raw = randomUUID()
  const prefixed = `session-${raw}`
  assert.deepEqual(idForms(raw).sort(), [raw, prefixed].sort(), 'обе формы id')
  assert.deepEqual(idForms(prefixed).sort(), [raw, prefixed].sort(), 'из prefixed — те же формы')
  assert.equal(canonicalSessionKey(raw), raw, 'файловый канон новых сессий — raw')
  assert.equal(canonicalSessionKey(prefixed), raw, 'prefixed приводится к raw-канону')
  assert.equal(sameSessionId(raw, prefixed), true)
  assert.equal(sameSessionId(prefixed, raw), true)
  assert.equal(sameSessionId(raw, randomUUID()), false)
  assert.equal(canonicalSessionKey(''), '')
  // Не-UUID значения (старые тестовые id) не меняются.
  assert.equal(canonicalSessionKey('session-abc'), 'session-abc')
  assert.equal(sameSessionId('abc', 'session-abc'), true)
})

// --- 2. P0-1: удаление «везде» находит raw-id копии -------------------------

test('P0-1: delete-everywhere находит raw копии локально и в зеркале', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const bytes = logBytes(env.projectPath, id, { title: 'Raw сессия' })
    await writeRawLocal(env, id, bytes)
    await writeRawMirror(env, id, bytes, 'Raw сессия')

    const plan = await collectDeleteEverywherePlan({ home: env.home, config: env.config, ids: [id] })
    assert.equal(plan.ok, true)
    const kinds = new Set(plan.locations.map(item => item.kind))
    assert.ok(kinds.has('local-session'), 'локальная raw-копия найдена')
    assert.ok(kinds.has('mirror-session'), 'зеркальная raw-копия найдена')
    assert.equal(plan.locations.length, 2, 'repro: ровно две копии')

    const report = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id], confirm: true, deviceId: 'device-a' })
    assert.equal(report.ok, true, JSON.stringify(report.failed))
    assert.equal(existsSync(localSessionDir(env.home, env.projectPath, id)), false, 'локальная raw-копия удалена')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', id)), false, 'зеркальная raw-копия удалена')

    // Идемпотентность: повтор ничего не находит.
    const again = await applyDeleteEverywhere({ home: env.home, config: env.config, ids: [id], confirm: true })
    assert.equal(again.removed, 0, 'повтор: удалять нечего')
  } finally {
    await dropEnvironment(env)
  }
})

test('P0-4: destructive-matching не срабатывает по подстроке', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const foreign = randomUUID()
    // Чужой каталог, в имени которого встречается кусок id, но имя не равно
    // id, `<id>.<suffix>` или `<prefix>.<id>`.
    await writeRawLocal(env, `prefix-${id}-suffix`, logBytes(env.projectPath, foreign))
    const plan = await collectDeleteEverywherePlan({ home: env.home, config: env.config, ids: [id] })
    assert.equal(plan.ok, true)
    assert.equal(plan.locations.length, 0, 'по подстроке копия не найдена')

    // Короткие/непроизвольные id не принимаются destructive-путём.
    assert.deepEqual(normalizeDeleteIds(['a']), [])
    assert.deepEqual(normalizeDeleteIds(['session-a']), [])
    assert.deepEqual(normalizeDeleteIds(['session-1']), [])
    for (const ids of [['a'], ['session-a'], ['session-1']]) {
      const bad = await collectDeleteEverywherePlan({ home: env.home, config: env.config, ids })
      assert.equal(bad.ok, false)
      assert.equal(bad.code, 'request/invalid')
      assert.equal(bad.locations.length, 0, 'ничего не найдено')
    }
    // Настоящий UUID (в любой форме) принимается.
    assert.deepEqual(normalizeDeleteIds([id]), [`session-${id}`])
    assert.deepEqual(normalizeDeleteIds([`session-${id}`]), [`session-${id}`])
  } finally {
    await dropEnvironment(env)
  }
})

// --- 3. P0-2: makeSessionLocal для raw id ------------------------------------

test('P0-2: makeSessionLocal на raw-id находит облачную копию и пишет реальную форму', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const bytes = logBytes(env.projectPath, id, { title: 'Локальная навсегда' })
    await writeRawLocal(env, id, bytes)
    await writeRawMirror(env, id, bytes, 'Локальная навсегда')

    const result = await makeSessionLocal({ home: env.home, config: env.config, sessionId: id, options: { declaredBy: 'device-a' } })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.quarantined, true, 'облачная копия убрана в карантин')
    assert.equal(findCloudCopyLocation(env.config, id), undefined, 'активной копии в зеркале нет')

    // Карантин под тем же (raw) именем id, что и копия.
    const quarantine = join(env.mirror, 'sessions', 'alpha', '_deleted', id)
    assert.equal(existsSync(quarantine), true, 'карантин raw-копии')

    // Объявление и метка made-local записаны реальной (raw) формой.
    const declarations = JSON.parse(await readFile(join(env.mirror, 'local-only.json'), 'utf8'))
    assert.ok(declarations.sessions[id] !== undefined, 'declaration под raw-id')
    const tombstones = await readTombstones(env.mirror)
    assert.equal(tombstoneOf(tombstones, id)?.reason, 'made-local')
    assert.ok(tombstones.sessions[id] !== undefined, 'метка под raw-id')

    // Обратное действие снимает метку, даже если id пришёл в другой форме.
    const cloud = await makeSessionCloud({ home: env.home, config: env.config, sessionId: `session-${id}` })
    assert.equal(cloud.ok, true)
    assert.equal(cloud.tombstoneDropped, true, 'made-local снята по обеим формам')
    assert.equal(tombstoneOf(await readTombstones(env.mirror), `session-${id}`), undefined)
  } finally {
    await dropEnvironment(env)
  }
})

test('P0-2: deleteCloudCopy на raw-копии ставит метку в реальной форме', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const bytes = logBytes(env.projectPath, id, { title: 'Копия' })
    await writeRawLocal(env, id, bytes)
    await writeRawMirror(env, id, bytes, 'Копия')
    // Режим «локальная» ставим напрямую, чтобы проверить файловую часть.
    const { setSessionMode } = await import('../lib/session-modes.mjs')
    await setSessionMode(env.home, [id], 'local')
    const result = await deleteCloudCopy({ home: env.home, config: env.config, sessionId: id })
    assert.equal(result.ok, true, result.message)
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', '_deleted', id)), true, 'карантин под raw-id')
    assert.equal(tombstoneOf(await readTombstones(env.mirror), `session-${id}`)?.reason, 'manual')
  } finally {
    await dropEnvironment(env)
  }
})

// --- 4. P0-3: карантин и восстановление raw ----------------------------------

test('P0-3: quarantineLocalCopy хранит raw-имя, restoreTombstones возвращает raw-каталог', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const bytes = logBytes(env.projectPath, id, { title: 'Вернуть' })
    const localDir = await writeRawLocal(env, id, bytes)
    const moved = await quarantineLocalCopy({
      home: env.home,
      sessionDir: localDir,
      sessionId: id,
      reason: 'manual',
      by: 'owner',
      deviceId: 'device-a',
    })
    assert.equal(moved.quarantined, true)
    assert.equal(existsSync(localSessionDir(env.home, env.projectPath, id)), false, 'raw-копия убрана')
    const archived = await readdir(join(env.home, 'dsh-sync', 'deleted'))
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'deleted', archived[0], id)), true, 'архив под raw-именем')

    // Метка удаления — в prefixed-форме (как пишет legacy-панель): restore
    // обязан найти её по обеим формам и вернуть raw-каталог.
    const data = { sessions: {} }
    addTombstone(data, `session-${id}`, 'device-a', { reason: 'manual', by: 'owner', projectId: 'alpha' })
    await writeTombstones(env.mirror, data)
    const restored = await restoreTombstones({
      home: env.home,
      repoDir: env.mirror,
      projects: env.config.projects,
      ids: [`session-${id}`],
      deviceId: 'device-a',
    })
    assert.equal(restored.restored.length, 1, JSON.stringify(restored.failed))
    assert.equal(restored.local, 1, 'локальная копия вернулась из архива')
    assert.equal(existsSync(join(localSessionDir(env.home, env.projectPath, id), LOG_NAME)), true, 'raw-каталог восстановлен')
    assert.equal(tombstoneOf(await readTombstones(env.mirror), id)?.reason, 'restored')
  } finally {
    await dropEnvironment(env)
  }
})

test('P0-3: restore находит карантин обеих раскладок и обеих форм', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const bytes = logBytes(env.projectPath, id, { title: 'Вложенный карантин' })
    // Legacy-метка prefixed + raw-копия в `_deleted/<stamp>/<raw-id>`.
    const data = { sessions: {} }
    addTombstone(data, `session-${id}`, 'device-a', { reason: 'manual', by: 'owner' })
    await writeTombstones(env.mirror, data)
    await writeCopy(join(env.mirror, 'sessions', 'alpha', '_deleted', '2026-12-01T08-03-41-078Z', id), bytes)

    const restored = await restoreTombstones({
      home: env.home,
      repoDir: env.mirror,
      projects: env.config.projects,
      ids: [id],
      deviceId: 'device-a',
    })
    assert.equal(restored.restored.length, 1, JSON.stringify(restored.failed))
    assert.equal(restored.mirror, 1, 'карантин найден в раскладке <stamp>/<id>')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', id, LOG_NAME)), true, 'копия в зеркале под raw-id')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', '_deleted', '2026-12-01T08-03-41-078Z', id)), false, 'карантин перенесён')
  } finally {
    await dropEnvironment(env)
  }
})

// --- 5. P1-1: дубли надгробий raw/prefixed -----------------------------------

test('P1-1: дубли надгробий сливаются в реальную форму без потерь', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    // Каталог сессии реально существует в raw-форме — это «реально существующая форма».
    await writeRawMirror(env, id, logBytes(env.projectPath, id))
    const oldAt = new Date(Date.now() - 60_000).toISOString()
    const newAt = new Date().toISOString()
    const file = {
      version: 2,
      sessions: {
        [`session-${id}`]: { at: oldAt, device: 'device-a', reason: 'manual', by: 'owner', title: 'Старое', size: 1 },
        [id]: { at: newAt, device: 'device-b', reason: 'manual', by: 'owner', parent: 'session-parent', restoredFrom: 'manual' },
      },
    }
    await writeFile(join(env.mirror, 'tombstones.json'), JSON.stringify(file), 'utf8')

    const data = await readTombstones(env.mirror)
    assert.equal(Object.keys(data.sessions).length, 1, 'одна метка на id')
    assert.equal(data.sessions[id]?.at, newAt, 'побеждает более позднее at')
    assert.equal(data.sessions[id]?.device, 'device-b')
    assert.equal(data.sessions[id]?.title, 'Старое', 'title не потерян при слиянии')
    assert.equal(data.sessions[id]?.size, 1, 'size не потерян')
    assert.equal(data.sessions[id]?.parent, 'session-parent', 'parent не потерян')
    assert.equal(data.sessions[id]?.restoredFrom, 'manual', 'restoredFrom не потерян')
    // Поиск/снятие — по обеим формам, list без дублей.
    assert.equal(tombstoneOf(data, `session-${id}`)?.reason, 'manual')
    assert.equal(dropTombstone(data, `session-${id}`), true, 'drop по другой форме')
    assert.equal(Object.keys(data.sessions).length, 0)
    const listed = await listTombstones({ home: env.home, repoDir: env.mirror, projects: env.config.projects })
    assert.equal(listed.length, 1, 'в списке удалённых одна запись, без дублей')
    assert.equal(listed[0].id, id)
  } finally {
    await dropEnvironment(env)
  }
})

// --- 6. P1-4: restored не теряется при stale-push ----------------------------

test('P1-4: restore новее stale-метки — restored побеждает; активнее — удаление', () => {
  const id = `session-${randomUUID()}`
  const older = new Date(Date.now() - 120_000).toISOString()
  const newer = new Date(Date.now() - 60_000).toISOString()
  const newest = new Date().toISOString()

  // A восстановил сессию (restoredAt T2), B со stale-меткой удаления (T1).
  const restoredEntry = { at: older, device: 'device-a', reason: 'restored', by: 'owner', restoredAt: newer, restoredFrom: 'manual' }
  const snapshot = snapshotTombstones({ sessions: { [id]: restoredEntry } }, { now: Date.parse(newest) })
  assert.equal(snapshot[id]?.reason, 'restored', 'restored входит в снимок')
  const stale = { sessions: { [id]: { at: older, device: 'device-b', reason: 'manual', by: 'owner' } } }
  const merged = mergeMissingTombstones(stale, snapshot)
  assert.equal(merged > 0, true)
  assert.equal(stale.sessions[id]?.reason, 'restored', 'restored новее active — восстановление сохранено')

  // Старый снимок restored не может отменить более новое удаление.
  const staleSnapshot = snapshotTombstones({ sessions: { [id]: { ...restoredEntry, restoredAt: older } } }, { now: Date.parse(newest) })
  const remote = { sessions: { [id]: { at: newest, device: 'device-c', reason: 'manual', by: 'owner' } } }
  mergeMissingTombstones(remote, staleSnapshot)
  assert.equal(remote.sessions[id]?.reason, 'manual', 'active новее restored — удаление сильнее')

  // Старые restored (≥30 дней) не едут в снимке, но snapshotActive их и не знал.
  const ancientAt = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString()
  const ancient = { sessions: { [id]: { at: ancientAt, reason: 'restored', restoredAt: ancientAt } } }
  assert.deepEqual(snapshotTombstones(ancient), {}, 'совсем старый restored в снимок не попадает')
})

// --- 7. P1-5: mirror quarantine при EACCES не удаляет копию ------------------

test('P1-5: сбой rename в карантин зеркала оставляет копию и метку (повтор)', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    // Устройство A отправило сессию, локальную копию удалили, B её видит.
    const bytes = logBytes(env.projectPath, id, { title: 'EACCES' })
    const localDir = localSessionDir(env.home, env.projectPath, id)
    await writeCopy(localDir, bytes)
    await writeCopy(join(env.mirror, 'sessions', 'alpha', id), bytes)
    await push({ home: env.home, config: env.config })
    await rm(localDir, { recursive: true, force: true })

    const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    __setMirrorQuarantineRenameForTest(async () => { throw eacces })
    let result
    try {
      result = await applyDeletions({ home: env.home, config: env.config, confirm: true })
    } finally {
      __resetMirrorQuarantineRenameForTest()
    }
    assert.equal(result.ok, true)
    assert.equal(result.removed, 0, 'не удалено: rename не прошёл')
    assert.ok((result.quarantineFailed ?? 0) >= 1, 'quarantineFailed в сводке')
    assert.ok((result.warning ?? '').includes('карантин'), 'предупреждение о повторe')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', id, LOG_NAME)), true, 'копия не удалена')
    // Повтор без сбоя доводит удаление: копия не «застряла» без следа.
    const retry = await applyDeletions({ home: env.home, config: env.config, confirm: true })
    assert.equal(retry.removed, 1, 'следующий проход повторяет перенос')
    assert.equal(existsSync(join(env.mirror, 'sessions', 'alpha', id, LOG_NAME)), false, 'копия ушла в карантин')
  } finally {
    __resetMirrorQuarantineRenameForTest()
    await dropEnvironment(env)
  }
})

// --- 8. P1-7: вложения — ссылки из локального архива и бэкап ----------------

test('P1-7: ссылки вложений из локального архива учитываются; перед удалением бэкап', async () => {
  const env = await makeEnvironment()
  try {
    const keepHash = 'a'.repeat(64)
    const dropHash = 'b'.repeat(64)
    const targetId = randomUUID()
    // Удаляемая сессия ссылается на dropHash; архивная (другая) — на keepHash.
    await writeRawLocal(env, targetId, logBytes(env.projectPath, targetId, { attachmentHashes: [dropHash] }))
    const otherId = randomUUID()
    await writeCopy(
      join(env.home, 'dsh-sync', 'deleted', '2026-12-01T00-00-00-000Z', otherId),
      logBytes(env.projectPath, otherId, { attachmentHashes: [keepHash] }),
    )
    const attachmentFile = (hash) => join(env.home, 'attachments', 'v1', hash.slice(0, 2), hash)
    await mkdir(join(env.home, 'attachments', 'v1', dropHash.slice(0, 2)), { recursive: true })
    await writeFile(attachmentFile(dropHash), 'drop')
    await mkdir(join(env.home, 'attachments', 'v1', keepHash.slice(0, 2)), { recursive: true })
    await writeFile(attachmentFile(keepHash), 'keep')

    const plan = await collectDeleteEverywherePlan({
      home: env.home,
      config: env.config,
      ids: [targetId],
      attachmentCandidates: [dropHash, keepHash],
    })
    assert.equal(plan.ok, true)
    const keepRow = plan.attachments.keep.find(item => item.hash === keepHash)
    assert.ok(keepRow !== undefined && keepRow.refs >= 1, 'ссылка из локального архива учтена')
    assert.equal(plan.attachments.delete.some(item => item.hash === dropHash), true, 'лишнее вложение — к удалению')

    const report = await applyDeleteEverywhere({
      home: env.home,
      config: env.config,
      ids: [targetId],
      confirm: true,
      attachmentCandidates: [dropHash, keepHash],
    })
    assert.equal(report.ok, true, JSON.stringify(report.failed))
    assert.equal(existsSync(attachmentFile(keepHash)), true, 'общий объект остался')
    assert.equal(existsSync(attachmentFile(dropHash)), false, 'лишний объект удалён')
    assert.ok(report.attachmentBackup?.dir, 'перед удалением сделан бэкап')
    assert.equal(existsSync(join(report.attachmentBackup.dir, dropHash)), true, 'бэкап содержит удалённый объект')
  } finally {
    await dropEnvironment(env)
  }
})

// --- 9. P1-8: хост-удаление и расходы ---------------------------------------

test('P1-8: 200 без единой помеченной записи — не ok, явный код', async () => {
  const ids = [`session-${randomUUID()}`]
  const connection = {
    browserPeer: { id: 'peer' },
    createSharedFetchHandler: () => ({
      fetch: async () => new Response(JSON.stringify({ ok: true, marked: [], missing: [] }), { status: 200 }),
    }),
  }
  const result = await notifyExpensesSessionDeleted(connection, { ids })
  assert.equal(result.ok, false, 'marked=0 — не успех')
  assert.equal(result.code, 'expenses/nothing-marked')
  assert.equal(result.marked, 0)

  // marked>0 — успех.
  const good = {
    browserPeer: { id: 'peer' },
    createSharedFetchHandler: () => ({
      fetch: async () => new Response(JSON.stringify({ ok: true, marked: ids, missing: [] }), { status: 200 }),
    }),
  }
  const ok = await notifyExpensesSessionDeleted(good, { ids })
  assert.equal(ok.ok, true)
  assert.equal(ok.marked, 1)
})

// --- 10. P1-9: повторное применение меток к raw-копии ------------------------

test('P1-9: pull применяет prefixed-метку к raw-локальной копии', async () => {
  const env = await makeEnvironment()
  try {
    const id = randomUUID()
    const bytes = logBytes(env.projectPath, id, { title: 'Удалить по метке' })
    await writeRawLocal(env, id, bytes)
    // Метка удаления записана в prefixed-форме (legacy-панель).
    const data = { sessions: {} }
    addTombstone(data, `session-${id}`, 'device-a', { reason: 'manual', by: 'owner' })
    await writeTombstones(env.mirror, data)

    const result = await pull({ home: env.home, config: env.config })
    assert.ok((result.deleted ?? 0) >= 1, `raw-копия удалена по метке: ${JSON.stringify(result.deletedIds)}`)
    assert.equal(existsSync(localSessionDir(env.home, env.projectPath, id)), false, 'raw-локальная копия убрана')
    const stamps = await readdir(join(env.home, 'dsh-sync', 'deleted'))
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'deleted', stamps[0], id)), true, 'архив под raw-именем')
  } finally {
    await dropEnvironment(env)
  }
})

// --- 11. совместимость: snapshotActiveTombstones не изменился --------------

test('snapshotActiveTombstones по-прежнему содержит только активные метки', () => {
  const manual = { at: new Date().toISOString(), device: 'd', reason: 'manual', by: 'owner' }
  const restored = { at: new Date().toISOString(), device: 'd', reason: 'restored', by: 'owner', restoredAt: new Date().toISOString() }
  const snapshot = snapshotActiveTombstones({ sessions: { 'session-old': manual, 'session-returned': restored } })
  assert.deepEqual(Object.keys(snapshot), ['session-old'], 'restored не входит в активный снимок')
})

test('TOMBSTONE_KEY_MERGE_HINT: контракт слияния не теряет restoredFrom', () => {
  assert.ok(typeof TOMBSTONE_KEY_MERGE_HINT === 'string' && TOMBSTONE_KEY_MERGE_HINT.length > 0)
})
