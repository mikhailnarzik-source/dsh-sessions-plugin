/**
 * P1-4: пустые сессии — распознавание, пропуск в push/pull, авто-карантин.
 *
 * Требование (отчёт 40, раздел 7): «Без названия» (0 сообщений, нет
 * `session/title`) возвращалась из зеркала. Правила:
 * 1) пустые сессии не отправляются в push и не принимаются из pull;
 * 2) через `blankQuarantineHours` часов локальная копия уходит в карантин
 *    (`dsh-sync/deleted/<stamp>/<id>`, причина `blank`), с бэкапом лога и
 *    workspace.json;
 * 3) не трогаются явно защищённые правилом, активные и помеченные к удалению
 *    сессии; непустые — никогда. Привязка к workspace не защищает: иначе
 *    показанный в списке «Без названия» нельзя было бы убрать.
 *
 * Все тесты работают во временном каталоге (mkdtemp): живой ~/.dsh не трогается.
 * Запуск: node --import ./test/setup.mjs --test test/blank.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import {
  analyzeLogBlank,
  inspectBlankLogFile,
  isBlankSession,
  planBlankQuarantine,
  quarantineBlankSessions,
} from '../lib/blank.mjs'
import {
  BLANK_QUARANTINE_MAX_HOURS,
  defaultConfig,
  normalizeBlankQuarantineHours,
  saveConfig,
} from '../lib/config.mjs'
import { buildPlan } from '../lib/plan.mjs'
import { pull, push } from '../lib/sync.mjs'
import { LOG_NAME, localSessionDir, mirrorLogPath } from '../lib/store.mjs'
import { markSynced, readLedger, writeLedger } from '../lib/ledger.mjs'
import { WORKSPACE_STORE } from '../lib/workspace.mjs'
import { localQuarantineDir } from '../lib/deletions.mjs'
import { DELETED_AT_FILE, addTombstone, writeTombstones } from '../lib/tombstones.mjs'

// --- helpers ---------------------------------------------------------------

const PROJECT_PATH = process.platform === 'win32' ? 'C:\\work\\blank-project' : '/work/blank-project'

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function headerFor(cwd, id) {
  return { type: 'session', version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 }
}

function makeLog(cwd, id, events = []) {
  return Buffer.concat([frame(headerFor(cwd, id)), ...events.map(event => frame(event))])
}

const blankLog = (cwd, id) => makeLog(cwd, id, [])
const titleEvent = title => ({ type: 'session/title', seq: 0, time: Date.now(), data: { title } })
const userEvent = text => ({ type: 'user/message', seq: 1, time: Date.now(), data: { content: [{ type: 'text', text }] } })

async function writeSession(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  const path = join(dir, LOG_NAME)
  await writeFile(path, bytes)
  return { dir, path }
}

async function writeSessionFileAt(path, bytes, mtimeMs) {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, bytes)
  if (Number.isFinite(mtimeMs)) {
    const seconds = mtimeMs / 1000
    await utimes(path, seconds, seconds)
  }
  return path
}

async function makeEnvironment(prefix = 'dsh-blank') {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`))
  const home = join(root, 'home')
  const shared = join(root, 'shared')
  const project = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(shared, { recursive: true })
  await mkdir(project, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir: shared,
    remote: '',
    deviceId: 'device-a',
    profile: { enabled: false },
    workspace: { enabled: false },
    projects: { alpha: { path: PROJECT_PATH, title: 'alpha' } },
  }
  await saveConfig(home, config)
  return { root, home, shared, project, config, cleanup: () => rm(root, { recursive: true, force: true }) }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function writeWorkspaceStore(home, sessionIds, extraIds = []) {
  const file = join(home, WORKSPACE_STORE)
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(file, `${JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: 'ws-a',
      workspaceIds: ['ws-a'],
      pinnedSessionIds: [],
      archivedSessionIds: [],
    },
    tables: {
      workspaces: {
        'ws-a': {
          path: PROJECT_PATH,
          title: 'Alpha',
          sessionIds: [...sessionIds, ...extraIds],
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-02T00:00:00.000Z',
        },
      },
    },
  }, null, 2)}\n`)
  return file
}

// ===========================================================================
// 1. isBlankSession: только заголовок / title / сообщения / битый лог
// ===========================================================================

test('isBlankSession: заголовок без событий — пустая', () => {
  const bytes = blankLog(PROJECT_PATH, 'session-blank')
  const analysis = analyzeLogBlank(bytes)
  assert.equal(analysis.readable, true, 'лог разобран')
  assert.equal(analysis.blank, true, 'только заголовок — пустая')
  assert.equal(analysis.events, 0)
  assert.equal(isBlankSession({ bytes }), true)
})

test('isBlankSession: одно служебное событие без title — пустая', () => {
  const bytes = makeLog(PROJECT_PATH, 'session-service', [{ type: 'sandbox/mode', seq: 0, data: { mode: 'workspace-write' } }])
  const analysis = analyzeLogBlank(bytes)
  assert.equal(analysis.events, 1)
  assert.equal(analysis.contentEvents, 0)
  assert.equal(analysis.hasTitle, false)
  assert.equal(isBlankSession({ bytes }), true)
})

test('isBlankSession: DSH 0.3 — заголовок и три служебных события без title — пустая', () => {
  const bytes = makeLog(PROJECT_PATH, 'session-init', [
    { type: 'permission/preset', seq: 0, time: Date.now(), data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 1, time: Date.now(), data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time: Date.now(), data: { policy: 'ask' } },
  ])
  const analysis = analyzeLogBlank(bytes)
  assert.equal(analysis.events, 3)
  assert.equal(analysis.contentEvents, 0)
  assert.equal(analysis.hasTitle, false)
  assert.equal(analysis.blank, true, 'служебная инициализация — не переписка')
  assert.equal(isBlankSession({ bytes }), true)
})

test('isBlankSession: есть session/title — не пустая', () => {
  const bytes = makeLog(PROJECT_PATH, 'session-titled', [titleEvent('Моя сессия')])
  assert.equal(analyzeLogBlank(bytes).hasTitle, true)
  assert.equal(isBlankSession({ bytes }), false)
})

test('isBlankSession: есть сообщение — не пустая (даже без title)', () => {
  const bytes = makeLog(PROJECT_PATH, 'session-message', [userEvent('привет')])
  assert.equal(isBlankSession({ bytes }), false)
  assert.equal(isBlankSession({ bytes: makeLog(PROJECT_PATH, 'session-meta', [
    { type: 'sandbox/mode', seq: 0, data: {} },
    { type: 'approval/policy', seq: 1, data: {} },
  ]) }), true, 'только служебные события без переписки — пустая')
})

test('isBlankSession: битый или пустой лог пустым не считается', () => {
  assert.equal(isBlankSession({ bytes: Buffer.from('not-a-log-at-all') }), false)
  assert.equal(isBlankSession({ bytes: Buffer.alloc(0) }), false)
  assert.equal(analyzeLogBlank(Buffer.from('garbage')).readable, false)
})

test('isBlankSession: правило session.json (events ≤ 1 и title пустой)', () => {
  assert.equal(isBlankSession({ events: 0, title: '' }), true)
  assert.equal(isBlankSession({ events: 1, title: '' }), true)
  assert.equal(isBlankSession({ events: 1, title: '   ' }), true)
  assert.equal(isBlankSession({ events: 1, title: 'Название' }), false)
  assert.equal(isBlankSession({ events: 2, title: '' }), false)
  assert.equal(isBlankSession({ events: 0, title: 'Без названия' }), false, 'непустой title — не пустая')
})

test('isBlankSession: plain JSONL без zstd тоже разбирается', () => {
  const header = `${JSON.stringify(headerFor(PROJECT_PATH, 'session-plain'))}\n`
  assert.equal(isBlankSession({ bytes: Buffer.from(header) }), true)
  const withTitle = Buffer.from(`${header}${JSON.stringify(titleEvent('Тема'))}\n`)
  assert.equal(isBlankSession({ bytes: withTitle }), false)
})

test('normalizeBlankQuarantineHours: 0 — выключено, границы и опечатки', () => {
  assert.equal(normalizeBlankQuarantineHours(undefined), 24, 'по умолчанию 24 ч')
  assert.equal(normalizeBlankQuarantineHours(''), 24, 'пустое поле не сбрасывает')
  assert.equal(normalizeBlankQuarantineHours('abc', 12), 12, 'нечисловое — сохранённое')
  assert.equal(normalizeBlankQuarantineHours(0), 0, '0 — выключено')
  assert.equal(normalizeBlankQuarantineHours('48'), 48)
  assert.equal(normalizeBlankQuarantineHours(-5), 0)
  assert.equal(normalizeBlankQuarantineHours(12.9), 12)
  assert.equal(normalizeBlankQuarantineHours(100000), BLANK_QUARANTINE_MAX_HOURS, 'не больше года')
})

// ===========================================================================
// 2. push: пустые не отправляются, summary.blank
// ===========================================================================

test('push: пустая сессия не уходит в зеркало и не считается отправленной', async () => {
  const env = await makeEnvironment('dsh-blank-push')
  try {
    const blankId = `session-${randomUUID()}`
    const fullId = `session-${randomUUID()}`
    const blank = await writeSession(env.home, PROJECT_PATH, blankId, blankLog(PROJECT_PATH, blankId))
    await writeSession(env.home, PROJECT_PATH, fullId, makeLog(PROJECT_PATH, fullId, [titleEvent('Живая'), userEvent('есть сообщение')]))

    const result = await push({ home: env.home, config: env.config })
    assert.equal(result.pushed, 1, 'отправлена только непустая')
    assert.equal(existsSync(mirrorLogPath(env.shared, 'alpha', blankId)), false, 'пустой нет в зеркале')
    assert.equal(existsSync(mirrorLogPath(env.shared, 'alpha', fullId)), true, 'непустая в зеркале')
    assert.equal(result.blank.skipped, 1, 'счётчик пустых в summary')
    assert.deepEqual(result.blank.ids, [blankId], 'ids пустых в summary')
    assert.equal(result.blank.hours, 24, 'часы из настройки')
    assert.equal(result.blankSkipped, 1, 'совместимое поле blankSkipped')

    // Пустая не помечена в ledger как отправленная: её индикатор не «зелёный».
    const ledger = await readLedger(env.home)
    assert.equal(ledger.sessions[blankId] ?? ledger.sessions[`session-${blankId.replace(/^session-/, '')}`], undefined)
    assert.ok(existsSync(blank.path))
  } finally {
    await env.cleanup()
  }
})

test('push: DSH 0.3 пишет три служебных события — всё равно не отправляет пустую', async () => {
  const env = await makeEnvironment('dsh-blank-push-v4')
  try {
    const blankId = `session-${randomUUID()}`
    const bytes = makeLog(PROJECT_PATH, blankId, [
      { type: 'permission/preset', seq: 0, time: Date.now(), data: { preset: 'workspace-write' } },
      { type: 'sandbox/mode', seq: 1, time: Date.now(), data: { mode: 'workspace-write' } },
      { type: 'approval/policy', seq: 2, time: Date.now(), data: { policy: 'ask' } },
    ])
    await writeSession(env.home, PROJECT_PATH, blankId, bytes)
    const result = await push({ home: env.home, config: env.config })
    assert.equal(result.pushed, 0)
    assert.equal(result.blank.skipped, 1)
    assert.deepEqual(result.blank.ids, [blankId])
    assert.equal(existsSync(mirrorLogPath(env.shared, 'alpha', blankId)), false, 'служебная инициализация не уехала в зеркало')
  } finally {
    await env.cleanup()
  }
})

test('push: удалённая владельцем сессия не воскресает из старой локальной копии', async () => {
  const env = await makeEnvironment('dsh-tombstone-push')
  try {
    const id = `session-${randomUUID()}`
    await writeSession(env.home, PROJECT_PATH, id, makeLog(PROJECT_PATH, id, [titleEvent('Удалённая'), userEvent('была тут')]))
    const tombstones = { version: 2, sessions: {} }
    addTombstone(tombstones, id, 'device-c', { reason: 'manual', by: 'owner', title: 'Удалённая', at: Date.now() })
    await writeTombstones(env.shared, tombstones)

    const result = await push({ home: env.home, config: env.config })
    assert.equal(result.pushed, 0, 'метка сильнее локального файла')
    assert.equal(result.tombstone.skipped, 1)
    assert.deepEqual(result.tombstone.ids, [id])
    assert.equal(result.skipReasons.counts.tombstone, 1)
    assert.equal(existsSync(mirrorLogPath(env.shared, 'alpha', id)), false, 'в зеркале сессия не появилась')
  } finally {
    await env.cleanup()
  }
})

// ===========================================================================
// 3. plan: пустые не попадают в «к отправке»
// ===========================================================================

test('plan: пустые не считаются «только локально» и видны отдельным счётчиком', async () => {
  const env = await makeEnvironment('dsh-blank-plan')
  try {
    const blankId = `session-${randomUUID()}`
    const fullId = `session-${randomUUID()}`
    await writeSession(env.home, PROJECT_PATH, blankId, blankLog(PROJECT_PATH, blankId))
    await writeSession(env.home, PROJECT_PATH, fullId, makeLog(PROJECT_PATH, fullId, [userEvent('сообщение')]))

    const plan = await buildPlan({ home: env.home, config: env.config })
    assert.equal(plan.ok, true)
    assert.equal(plan.pushCounts.onlyLocal, 1, 'к отправке только непустая')
    assert.equal(plan.counts.onlyLocal, 1, 'в корзинах пустой тоже не «локальная»')
    assert.equal(plan.blank.count, 1, 'пустая посчитана отдельно')
    assert.deepEqual(plan.blank.ids, [blankId])
    assert.equal(plan.blank.hours, 24)
    assert.match(plan.message, /Пустых: 1/, 'план объясняет пропуск')
  } finally {
    await env.cleanup()
  }
})

// ===========================================================================
// 4. pull: пустая копия из зеркала не создаёт локальную сессию
// ===========================================================================

test('pull: пустая копия из зеркала пропускается с причиной', async () => {
  const env = await makeEnvironment('dsh-blank-pull')
  try {
    const blankId = `session-${randomUUID()}`
    const fullId = `session-${randomUUID()}`
    await writeSessionFileAt(mirrorLogPath(env.shared, 'alpha', blankId), blankLog(PROJECT_PATH, blankId))
    await writeSessionFileAt(mirrorLogPath(env.shared, 'alpha', fullId), makeLog(PROJECT_PATH, fullId, [userEvent('привет')]))

    const result = await pull({ home: env.home, config: env.config })
    assert.equal(result.imported, 1, 'принята только непустая')
    assert.equal(result.blank.skipped, 1, 'пустая копия пропущена')
    assert.deepEqual(result.blank.ids, [blankId])
    assert.equal(result.blankSkipped, 1, 'совместимое поле blankSkipped у pull')
    assert.equal(existsSync(localSessionDir(env.home, PROJECT_PATH, blankId)), false, 'локальной пустой не появилось')
    assert.equal(existsSync(localSessionDir(env.home, PROJECT_PATH, fullId)), true)

    // Повторный pull не создаёт «Без названия» и не считает её принятой.
    const again = await pull({ home: env.home, config: env.config })
    assert.equal(again.blank.skipped, 1)
    assert.equal(existsSync(localSessionDir(env.home, PROJECT_PATH, blankId)), false)
  } finally {
    await env.cleanup()
  }
})

// ===========================================================================
// 5. авто-карантин: часы, защита, бэкап, workspace union
// ===========================================================================

/** Окружение для карантина: сессии с разными ролями и старое время записи. */
async function makeQuarantineEnv() {
  const env = await makeEnvironment('dsh-blank-quarantine')
  const now = Date.now()
  const ids = {
    stale: `session-${randomUUID()}`,
    young: `session-${randomUUID()}`,
    full: `session-${randomUUID()}`,
    protected: `session-${randomUUID()}`,
    attached: `session-${randomUUID()}`,
    active: `session-${randomUUID()}`,
    tombstone: `session-${randomUUID()}`,
  }
  const old = now - 25 * 3_600_000
  const fresh = now - 60_000
  const entries = []
  for (const role of Object.keys(ids)) {
    const id = ids[role]
    const bytes = role === 'full'
      ? makeLog(PROJECT_PATH, id, [userEvent('содержимое')])
      : blankLog(PROJECT_PATH, id)
    const mtime = role === 'young' ? fresh : old
    const written = await writeSession(env.home, PROJECT_PATH, id, bytes)
    await utimes(written.path, mtime / 1000, mtime / 1000)
    entries.push({ id, path: written.path, dir: written.dir, blank: undefined })
  }
  // workspace.json: привязанная + посторонний непустой id + «застрявший» stale.
  await writeWorkspaceStore(env.home, [ids.attached, `session-${randomUUID()}`], [ids.stale])
  // ledger: у stale была отметка синхронизации — после карантина её быть не должно.
  const ledger = await readLedger(env.home)
  markSynced(ledger, ids.stale, await stat(entries.find(item => item.id === ids.stale).path))
  await writeLedger(env.home, ledger)
  return { ...env, now, old, fresh, ids, entries }
}

test('карантин: убирает старые пустые, включая привязанную к workspace; защищённые/активные не трогает', async () => {
  const env = await makeQuarantineEnv()
  try {
    const { ids } = env
    const sessions = env.entries
    const result = await quarantineBlankSessions({
      home: env.home,
      sessions,
      hours: 24,
      now: env.now,
      confirm: true,
      deviceId: 'device-a',
      attachedIds: [ids.attached],
      protectedIds: [ids.protected],
      activeIds: [ids.active],
      tombstoneIds: [ids.tombstone],
    })
    assert.equal(result.ok, true)
    assert.equal(result.quarantined, 2, 'убраны две старые пустые: непривязанная и привязанная')
    assert.deepEqual(result.ids, [ids.stale, ids.attached])

    const dirOf = id => sessions.find(item => item.id === id).dir
    assert.equal(existsSync(dirOf(ids.stale)), false, 'каталог пустой убран')
    assert.equal(existsSync(dirOf(ids.attached)), false, 'привязанная пустая убрана, чтобы исчезнуть из списка')
    for (const role of ['young', 'full', 'protected', 'active', 'tombstone']) {
      assert.equal(existsSync(dirOf(ids[role])), true, `${role} не тронута`)
    }

    // Карантин: каталог + причина blank.
    const quarantineDir = localQuarantineDir(env.home, ids.stale, env.now)
    assert.equal(existsSync(quarantineDir), true, 'копия в локальном карантине')
    const deleted = await readJson(join(quarantineDir, DELETED_AT_FILE))
    assert.equal(deleted.reason, 'blank', 'причина карантина — blank')

    // Бэкап лога (до переноса) лежит рядом по времени.
    const stamp = new Date(env.now).toISOString().replace(/[:.]/g, '-')
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'backups', stamp, 'blank', `${ids.stale}.zstd`)), true, 'бэкап лога')

    // Ledger: отметки синхронизации пустой сессии больше нет.
    const ledger = await readLedger(env.home)
    assert.equal(ledger.sessions[ids.stale], undefined, 'ledger очищен')

    // workspace.json: убран только пустой id, остальные и бэкап на месте.
    const workspaceFile = join(env.home, WORKSPACE_STORE)
    const store = await readJson(workspaceFile)
    const kept = store.tables.workspaces['ws-a'].sessionIds
    assert.equal(kept.includes(ids.stale), false, 'пустой id убран из workspace.json')
    assert.equal(kept.includes(ids.attached), false, 'привязанный пустой id тоже отвязан')
    assert.equal(kept.filter(id => id.startsWith('session-')).length, 1, 'посторонний id не потерян')
    assert.equal(existsSync(`${workspaceFile}.before-blank-${stamp}`), true, 'бэкап workspace.json')

    // Журнал: итог авто-карантина для панели.
    const report = await readJson(join(env.home, 'dsh-sync', 'blank-quarantine.json'))
    assert.equal(report.quarantined, 2)
    assert.deepEqual(report.ids, [ids.stale, ids.attached])
    assert.equal(report.hours, 24)
  } finally {
    await env.cleanup()
  }
})

test('карантин: раньше порога — не трогает, часы подставляются', async () => {
  const env = await makeEnvironment('dsh-blank-hours')
  try {
    const id = `session-${randomUUID()}`
    const written = await writeSession(env.home, PROJECT_PATH, id, blankLog(PROJECT_PATH, id))
    const mtime = Date.now() - 7 * 3_600_000
    await utimes(written.path, mtime / 1000, mtime / 1000)
    const sessions = [{ id, path: written.path, dir: written.dir }]

    const early = await quarantineBlankSessions({ home: env.home, sessions, hours: 24, now: mtime + 23 * 3_600_000, confirm: true })
    assert.equal(early.quarantined, 0, '23 ч меньше порога 24 ч')
    assert.deepEqual(early.skipped.young, [id], 'молодая — в skipped.young')
    assert.equal(existsSync(written.dir), true)

    const later = await quarantineBlankSessions({ home: env.home, sessions, hours: 6, now: mtime + 7 * 3_600_000, confirm: true })
    assert.equal(later.hours, 6, 'часы подставлены настройкой')
    assert.equal(later.quarantined, 1, 'порог 6 ч пройден — убрана')
  } finally {
    await env.cleanup()
  }
})

test('карантин: 0 часов — выключено, без confirm — только план', async () => {
  const env = await makeEnvironment('dsh-blank-off')
  try {
    const id = `session-${randomUUID()}`
    const written = await writeSession(env.home, PROJECT_PATH, id, blankLog(PROJECT_PATH, id))
    const mtime = Date.now() - 30 * 3_600_000
    await utimes(written.path, mtime / 1000, mtime / 1000)
    const sessions = [{ id, path: written.path, dir: written.dir }]

    const off = await quarantineBlankSessions({ home: env.home, sessions, hours: 0, now: Date.now(), confirm: true })
    assert.equal(off.off, true)
    assert.equal(off.quarantined, 0)
    assert.equal(existsSync(written.dir), true, 'при 0 авто-карантин выключен')

    const planned = await quarantineBlankSessions({ home: env.home, sessions, hours: 24, now: Date.now(), confirm: false })
    assert.equal(planned.confirmRequired, true, 'без confirm — только план')
    assert.equal(planned.ids.length, 1)
    assert.equal(existsSync(written.dir), true, 'без подтверждения ничего не убрано')
  } finally {
    await env.cleanup()
  }
})

test('planBlankQuarantine: защищённые не читаются как кандидаты, привязанная пустая — кандидат', async () => {
  const env = await makeEnvironment('dsh-blank-plan-short')
  try {
    const protectedId = `session-${randomUUID()}`
    const attachedId = `session-${randomUUID()}`
    const written = []
    const old = Date.now() - 30 * 3_600_000
    for (const id of [protectedId, attachedId]) {
      const session = await writeSession(env.home, PROJECT_PATH, id, blankLog(PROJECT_PATH, id))
      await utimes(session.path, old / 1000, old / 1000)
      written.push({ id, dir: session.dir, path: session.path })
    }
    const plan = await planBlankQuarantine({
      sessions: written,
      hours: 24,
      now: Date.now(),
      protectedIds: [protectedId],
      attachedIds: [attachedId],
    })
    assert.deepEqual(plan.candidates.map(item => item.id), [attachedId])
    assert.deepEqual(plan.skipped.protected, [protectedId])
    assert.deepEqual(plan.skipped.attached, [])
  } finally {
    await env.cleanup()
  }
})

test('inspectBlankLogFile: большой лог не читается и пустым не считается', async () => {
  const env = await makeEnvironment('dsh-blank-inspect')
  try {
    const id = `session-${randomUUID()}`
    const big = Buffer.concat([blankLog(PROJECT_PATH, id), Buffer.alloc(64 * 1024, 1)])
    const written = await writeSession(env.home, PROJECT_PATH, id, Buffer.alloc(1))
    await writeFile(written.path, big)
    const inspected = await inspectBlankLogFile(written.path)
    assert.equal(inspected.large, true, 'файл больше предела — не читаем')
    assert.equal(inspected.blank, false)
  } finally {
    await env.cleanup()
  }
})

// ===========================================================================
// 6. host-часть: маршрут «Убрать пустые сейчас», /state и настройка
// ===========================================================================

const BLANK_QUARANTINE_PATH = '/api/dsh-sync/blank-quarantine'

/** Поднять host-часть с временным DSH_HOME и подставным ctx (как в m6-ui). */
async function bootPlugin(env, { snapshots = [], workspaces = [] } = {}) {
  const previousHome = process.env.DSH_HOME
  const previousTtl = process.env.DSH_SYNC_STATE_SNAPSHOT_TTL_MS
  process.env.DSH_HOME = env.home
  process.env.DSH_SYNC_STATE_SNAPSHOT_TTL_MS = '0'
  const module = await import('../index.js')
  const routes = new Map()
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => {
      if (name === 'sessionPersistence') return { list: async () => snapshots }
      if (name === 'workspaceRegistry') return { list: () => workspaces }
      return undefined
    },
  }
  module.apply(ctx)
  module.invalidateSessionStates()
  return {
    module,
    routes,
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // таймеры уже сняты
        }
      }
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      if (previousTtl === undefined) delete process.env.DSH_SYNC_STATE_SNAPSHOT_TTL_MS
      else process.env.DSH_SYNC_STATE_SNAPSHOT_TTL_MS = previousTtl
    },
  }
}

async function callRoute(routes, path, { method = 'POST', payload } = {}) {
  const route = routes.get(path)
  assert.ok(route, `маршрут ${path} зарегистрирован`)
  const init = { method, headers: { 'content-type': 'application/json' } }
  if (method !== 'GET') init.body = JSON.stringify(payload ?? {})
  const response = await route.fetch(new Request(`http://local${path}`, init))
  return { status: response.status, body: await response.json() }
}

/** Окружение host-части: пустая сессия постарше 24 ч и живая непустая. */
async function makeHostEnv() {
  const env = await makeEnvironment('dsh-blank-host')
  const now = Date.now()
  const blankId = `session-${randomUUID()}`
  const fullId = `session-${randomUUID()}`
  const blank = await writeSession(env.home, PROJECT_PATH, blankId, blankLog(PROJECT_PATH, blankId))
  const full = await writeSession(env.home, PROJECT_PATH, fullId, makeLog(PROJECT_PATH, fullId, [userEvent('живое')]))
  const old = now - 30 * 3_600_000
  await utimes(blank.path, old / 1000, old / 1000)
  await utimes(full.path, old / 1000, old / 1000)
  const snapshots = [
    { header: { id: blankId, cwd: PROJECT_PATH }, location: { path: blank.path }, title: '' },
    { header: { id: fullId, cwd: PROJECT_PATH }, location: { path: full.path }, title: 'Живая' },
  ]
  return { ...env, now, blankId, fullId, blank, full, snapshots }
}

test('host: /state показывает пустых, настройку часов; маршрут требует подтверждение', async () => {
  const env = await makeHostEnv()
  let boot
  try {
    boot = await bootPlugin(env, { snapshots: env.snapshots })
    const state = await callRoute(boot.routes, '/api/dsh-sync/state', { method: 'GET' })
    assert.equal(state.status, 200)
    assert.equal(state.body.ok, true)
    assert.equal(state.body.config.blankQuarantineHours, 24, 'настройка в /state')
    assert.equal(state.body.status.blank.count, 1, 'пустая сессия видна в статусе')
    assert.deepEqual(state.body.status.blank.ids, [env.blankId])
    assert.equal(state.body.status.blank.hours, 24)
    assert.equal(state.body.status.onlyLocal, 1, 'пустая не считается «ждут отправки»')

    const planned = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: {} })
    assert.equal(planned.status, 200)
    assert.equal(planned.body.confirmRequired, true, 'без confirm — просит подтверждение')
    assert.equal(planned.body.count, 1)
    assert.equal(existsSync(env.blank.dir), true, 'без подтверждения не убрано')

    const done = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: { confirm: true } })
    assert.equal(done.body.ok, true)
    assert.equal(done.body.quarantined, 1, 'по подтверждению убрана одна пустая')
    assert.deepEqual(done.body.ids, [env.blankId])
    assert.equal(existsSync(env.blank.dir), false, 'пустая убрана')
    assert.equal(existsSync(env.full.dir), true, 'непустая не тронута')

    const after = await callRoute(boot.routes, '/api/dsh-sync/state', { method: 'GET' })
    assert.equal(after.body.status.blank.count, 0, 'статус обновился')
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})

test('host: /state не считает объявленную локальную сессию ожидающей отправки', async () => {
  const env = await makeHostEnv()
  await mkdir(join(env.home, 'dsh-sync'), { recursive: true })
  await writeFile(join(env.home, 'dsh-sync', 'local-only.json'), JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    sessions: { [env.fullId]: { declaredBy: 'test', at: new Date().toISOString(), reason: 'owner' } },
  }))
  let boot
  try {
    boot = await bootPlugin(env, { snapshots: env.snapshots })
    const state = await callRoute(boot.routes, '/api/dsh-sync/state', { method: 'GET' })
    assert.equal(state.status, 200)
    assert.equal(state.body.status.onlyLocal, 0, 'локальная навсегда не ждёт отправки')
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})

test('host: настройка blankQuarantineHours сохраняется через /config', async () => {
  const env = await makeHostEnv()
  let boot
  try {
    boot = await bootPlugin(env, { snapshots: env.snapshots })
    const saved = await callRoute(boot.routes, '/api/dsh-sync/config', {
      payload: { backend: 'folder', repoDir: env.shared, projectPath: PROJECT_PATH, projectId: 'alpha', blankQuarantineHours: 48 },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.config.blankQuarantineHours, 48, 'новое значение в /state')
    const file = await readJson(join(env.home, 'dsh-sync.json'))
    assert.equal(file.blankQuarantineHours, 48, 'значение записано в конфиг')

    const zero = await callRoute(boot.routes, '/api/dsh-sync/config', {
      payload: { backend: 'folder', repoDir: env.shared, projectPath: PROJECT_PATH, projectId: 'alpha', blankQuarantineHours: 0 },
    })
    assert.equal(zero.body.config.blankQuarantineHours, 0, '0 — авто-карантин выключен')
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})

test('host: привязанная к workspace пустая сессия убирается и отвязывается', async () => {
  const env = await makeHostEnv()
  let boot
  try {
    await writeWorkspaceStore(env.home, [env.blankId])
    boot = await bootPlugin(env, {
      snapshots: env.snapshots,
      workspaces: [{ id: 'ws-a', path: PROJECT_PATH, title: 'Alpha', sessionIds: [env.blankId] }],
    })
    const planned = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: { confirm: true } })
    assert.equal(planned.body.quarantined, 1, 'привязанный пустой черновик убираем')
    assert.equal(existsSync(env.blank.dir), false)
    const store = JSON.parse(await readFile(join(env.home, WORKSPACE_STORE), 'utf8'))
    const ids = store.tables.workspaces['ws-a'].sessionIds
    assert.equal(ids.includes(env.blankId), false, 'id убран из workspace.json')
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})

test('карантин: ручное «Убрать пустые сейчас» не смотрит на возраст, но активные не трогает', async () => {
  const env = await makeEnvironment('dsh-blank-manual')
  try {
    const freshId = `session-${randomUUID()}`
    const activeId = `session-${randomUUID()}`
    const fresh = await writeSession(env.home, PROJECT_PATH, freshId, blankLog(PROJECT_PATH, freshId))
    const active = await writeSession(env.home, PROJECT_PATH, activeId, blankLog(PROJECT_PATH, activeId))
    const sessions = [
      { id: freshId, path: fresh.path, dir: fresh.dir },
      { id: activeId, path: active.path, dir: active.dir },
    ]
    const result = await quarantineBlankSessions({
      home: env.home,
      sessions,
      hours: 0,
      now: Date.now(),
      confirm: true,
      manual: true,
      activeIds: [activeId],
    })
    assert.equal(result.manual, true)
    assert.equal(result.quarantined, 1, 'молодая пустая убрана ручным действием')
    assert.deepEqual(result.ids, [freshId])
    assert.equal(existsSync(fresh.dir), false)
    assert.equal(existsSync(active.dir), true, 'активная сессия осталась')
  } finally {
    await env.cleanup()
  }
})

test('host: при blankQuarantineHours=0 авто-карантин выключен, кнопка «Убрать сейчас» работает', async () => {
  const env = await makeHostEnv()
  let boot
  try {
    const configFile = join(env.home, 'dsh-sync.json')
    const saved = await readJson(configFile)
    await saveConfig(env.home, { ...saved, blankQuarantineHours: 0 })
    boot = await bootPlugin(env, { snapshots: env.snapshots })
    const auto = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: { confirm: true } })
    assert.equal(auto.body.off, true, 'авто-карантин выключен')
    assert.equal(auto.body.quarantined, 0)
    assert.equal(existsSync(env.blank.dir), true)

    const manual = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: { confirm: true, manual: true } })
    assert.equal(manual.body.quarantined, 1, 'ручная кнопка работает при выключенном авто-карантине')
    assert.equal(existsSync(env.blank.dir), false)
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})

test('host: защита правилом родителя наследуется — пустой субагент не убирается', async () => {
  const env = await makeEnvironment('dsh-blank-rule')
  try {
    const parentId = `session-${randomUUID()}`
    const childId = `session-${randomUUID()}`
    const parent = await writeSession(env.home, PROJECT_PATH, parentId, makeLog(PROJECT_PATH, parentId, [userEvent('родитель')]))
    const childHeader = { ...headerFor(PROJECT_PATH, childId), parentSession: parentId }
    const child = await writeSession(env.home, PROJECT_PATH, childId, Buffer.concat([
      frame(childHeader),
    ]))
    const old = Date.now() - 30 * 3_600_000
    await utimes(parent.path, old / 1000, old / 1000)
    await utimes(child.path, old / 1000, old / 1000)
    // Правило protect у родителя: resolveRulesForSessions наследует его ребёнку.
    const { emptyRules, writeSessionRules } = await import('../lib/session-rules.mjs')
    const rules = emptyRules()
    rules.sessions[parentId] = { protect: true, updatedAt: new Date().toISOString() }
    await writeSessionRules(env.home, rules)

    const snapshots = [
      { header: { id: parentId, cwd: PROJECT_PATH }, location: { path: parent.path }, title: 'Родитель' },
      { header: childHeader, location: { path: child.path }, title: '' },
    ]
    const boot = await bootPlugin(env, { snapshots })
    try {
      const planned = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: { confirm: true } })
      assert.equal(planned.body.quarantined, 0, 'защищённый правилом родителя субагент не убран')
      assert.equal(existsSync(child.dir), true)
      assert.ok((planned.body.skipped.protected ?? []).includes(childId), 'причина — защита правилом')
    } finally {
      boot.dispose()
    }
  } finally {
    await env.cleanup()
  }
})

test('host: autoOwner-защита не мешает уборке пустого, а явный пресет keep защищает', async () => {
  const env = await makeHostEnv()
  let boot
  try {
    const keepId = `session-${randomUUID()}`
    const keep = await writeSession(env.home, PROJECT_PATH, keepId, blankLog(PROJECT_PATH, keepId))
    const old = Date.now() - 30 * 3_600_000
    await utimes(keep.path, old / 1000, old / 1000)
    env.snapshots.push({ header: { id: keepId, cwd: PROJECT_PATH }, location: { path: keep.path }, title: '' })

    const { emptyRules, writeSessionRules } = await import('../lib/session-rules.mjs')
    const rules = emptyRules()
    const updatedAt = new Date().toISOString()
    // Так выглядит запись после autoAssignOwners: владелец + автоматический protect.
    rules.sessions[env.blankId] = { protect: true, ownerDevice: 'device-a', updatedAt }
    // Явный пресет keep — пользователь действительно просит сохранить.
    rules.sessions[keepId] = { preset: 'keep', protect: true, ownerDevice: 'device-a', updatedAt }
    await writeSessionRules(env.home, rules)

    boot = await bootPlugin(env, { snapshots: env.snapshots })
    const result = await callRoute(boot.routes, BLANK_QUARANTINE_PATH, { payload: { confirm: true } })
    assert.equal(result.body.quarantined, 1)
    assert.deepEqual(result.body.ids, [env.blankId], 'убрана пустая с autoOwner, keep осталась')
    assert.equal(existsSync(env.blank.dir), false)
    assert.equal(existsSync(keep.dir), true, 'явно защищённая keep не тронута')
  } finally {
    boot?.dispose()
    await env.cleanup()
  }
})
