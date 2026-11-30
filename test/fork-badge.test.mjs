/**
 * R3: форк-сессия DSH — признак, `forkOf` в снимке, бейдж и дедупликация.
 *
 * Как DSH хранит форк (проверено по исходникам установленной сборки и логам):
 * - заголовок лога v4 помечает форк `isSeeded: true`; граница наследованного
 *   префикса лежит на событии `session/end-seed`, а id родителя в заголовке
 *   нового форка НЕ сохраняется;
 * - историческая запись обычного форка — `parentSession` без `origin`;
 * - субагент отличается `origin: 'subagent'`.
 * Поэтому `forkOf` есть только там, где DSH записал источник (исторический форк
 * или копия из синхронизации), а бейдж «форк» — у всех веток.
 *
 * Запуск: node --import ./test/setup.mjs --test test/fork-badge.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { localSessionDir } from '../lib/store.mjs'
import { buildLabels } from '../lib/labels.mjs'
import { isForkHeader, isForkLog } from '../lib/format.mjs'
import {
  computeSessionIdentity,
  duplicateGroups,
  findDuplicate,
  findDuplicateAmongLogs,
  identityIndexOf,
  importDecision,
} from '../lib/catalog.mjs'

const LOG_NAME = 'session.v4.jsonl.zstd'
const PROJECT = 'alpha'
const PROJECT_PATH = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
const CREATED_AT = Date.UTC(2026, 10, 20, 10, 0, 0)

// --- помощники -------------------------------------------------------------

function frameOf(event) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))
}

function makeLog(header, events = []) {
  return Buffer.concat([frameOf(header), ...events.map(frameOf)])
}

function headerFor(id, options = {}) {
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: options.createdAt ?? CREATED_AT,
    cwd: options.cwd ?? PROJECT_PATH,
    isSeeded: options.seeded === true,
    delegationDepth: options.depth ?? 0,
  }
  if (options.parent !== undefined) header.parentSession = options.parent
  if (options.origin !== undefined) header.origin = options.origin
  return header
}

function titleEvent(title, seq = 0) {
  return { type: 'session/title', seq, time: CREATED_AT + 500, data: { title } }
}

function userEvent(text, seq = 1) {
  return { type: 'user/message', seq, time: CREATED_AT + 1000, data: { content: [{ type: 'text', text }] } }
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fork-badge-'))
  const home = join(root, 'home')
  await mkdir(home, { recursive: true })
  const repoDir = join(root, 'mirror')
  await mkdir(join(repoDir, 'sessions', PROJECT), { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    deviceId: 'device-fork',
    repoDir,
    attachments: false,
    profile: { enabled: false },
    workspace: { enabled: false },
    // Явный отказ от автосинхронизации: v2 не мигрируется (см. lib/config.mjs).
    autoSync: { enabled: false, version: 2 },
  }
  config.projects = { [PROJECT]: { path: PROJECT_PATH, title: PROJECT } }
  await saveConfig(home, config)
  return { root, home, repoDir, config }
}

/** Локальный лог сессии; возвращает snapshot для sessionPersistence. */
async function writeLocalSession(home, id, options = {}) {
  const dir = localSessionDir(home, PROJECT_PATH, id)
  await mkdir(dir, { recursive: true })
  const path = join(dir, LOG_NAME)
  const header = headerFor(id, options)
  const title = options.title ?? `Сессия ${id.slice(-4)}`
  await writeFile(path, makeLog(header, [titleEvent(title), userEvent('привет')]))
  return { header: { ...header }, location: { path }, title }
}

function routeCaller(routes) {
  return async (path, payload) => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
}

async function bootPlugin({ home, persistence }) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply } = await import('../index.js')
  const routes = new Map()
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => (name === 'sessionPersistence' ? persistence : undefined),
  }
  apply(ctx)
  return {
    routes,
    call: routeCaller(routes),
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // маршруты уже сняты
        }
      }
    },
    restoreHome: () => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

// --- 1. признак форка по заголовку -----------------------------------------

test('isForkHeader: isSeeded, исторический parentSession и субагент', () => {
  assert.equal(isForkHeader(headerFor('session-a', { seeded: true })), true, 'isSeeded — форк')
  assert.equal(isForkHeader(headerFor('session-b', { parent: 'session-p' })), true, 'parentSession без origin — исторический форк')
  assert.equal(isForkHeader(headerFor('session-c', { seeded: true, parent: 'session-p' })), true, 'форк с id источника')
  assert.equal(isForkHeader(headerFor('session-d', { parent: 'session-p', origin: 'subagent' })), false, 'субагент — не форк')
  assert.equal(isForkHeader(headerFor('session-e')), false, 'обычная сессия — не форк')
  assert.equal(isForkHeader(undefined), false)
  assert.equal(isForkLog(makeLog(headerFor('session-f', { seeded: true }))), true)
  assert.equal(isForkLog(Buffer.from('не zstd')), false, 'нечитаемый лог — не форк')
})

// --- 2. /sessions и /state -------------------------------------------------

test('/sessions: isFork/forkOf аддитивны, /state: labels.badges.fork', async () => {
  const env = await makeEnvironment()
  const ids = {
    parent: `session-${randomUUID()}`,
    nativeFork: `session-${randomUUID()}`,
    historicalFork: `session-${randomUUID()}`,
    subagent: `session-${randomUUID()}`,
    forkSubagent: `session-${randomUUID()}`,
  }
  const snapshots = []
  snapshots.push(await writeLocalSession(env.home, ids.parent, { title: 'Родитель' }))
  // Нативный форк нового DSH: isSeeded без parentSession.
  snapshots.push(await writeLocalSession(env.home, ids.nativeFork, { title: 'Ветка', seeded: true }))
  // Исторический форк: isSeeded + id источника.
  snapshots.push(await writeLocalSession(env.home, ids.historicalFork, { title: 'Старая ветка', seeded: true, parent: ids.parent }))
  snapshots.push(await writeLocalSession(env.home, ids.subagent, { title: 'Субагент', parent: ids.parent, origin: 'subagent', depth: 1 }))
  snapshots.push(await writeLocalSession(env.home, ids.forkSubagent, { title: 'Форк-субагент', seeded: true, parent: ids.parent, origin: 'subagent', depth: 1 }))
  let boot
  try {
    boot = await bootPlugin({ home: env.home, persistence: { list: async () => snapshots } })
    const listed = await boot.call('/api/dsh-sync/sessions', {})
    assert.equal(listed.status, 200)
    assert.equal(listed.body.ok, true)
    const byId = new Map(listed.body.sessions.map((row) => [row.id, row]))

    const parent = byId.get(ids.parent)
    assert.equal(parent.isFork, false)
    assert.equal(parent.forkOf, '', 'у обычной сессии forkOf пуст')

    const nativeFork = byId.get(ids.nativeFork)
    assert.equal(nativeFork.isFork, true, 'нативный форк помечен')
    assert.equal(nativeFork.forkOf, '', 'новый DSH не пишет id родителя — поле честно пустое')

    const historical = byId.get(ids.historicalFork)
    assert.equal(historical.isFork, true)
    assert.equal(historical.forkOf, ids.parent, 'исторический форк: forkOf = id родителя')

    const subagent = byId.get(ids.subagent)
    assert.equal(subagent.isFork, false, 'субагент — не форк')
    assert.equal(subagent.forkOf, '')

    const forkSubagent = byId.get(ids.forkSubagent)
    assert.equal(forkSubagent.isFork, true, 'форк-субагент — форк')
    assert.equal(forkSubagent.forkOf, ids.parent)

    const state = await boot.call('/api/dsh-sync/state', {})
    assert.equal(state.status, 200)
    assert.deepEqual(state.body.labels.badges.fork, { label: 'форк', tone: 'info' }, 'бейдж «форк» в словаре labels')
  } finally {
    boot?.dispose()
    boot?.restoreHome()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('/sessions без sessionPersistence: признак форка читается из лога', async () => {
  const env = await makeEnvironment()
  const forkId = `session-${randomUUID()}`
  let boot
  try {
    await writeLocalSession(env.home, forkId, { title: 'Ветка из файла', seeded: true, parent: `session-${randomUUID()}` })
    boot = await bootPlugin({ home: env.home, persistence: undefined })
    const listed = await boot.call('/api/dsh-sync/sessions', {})
    assert.equal(listed.status, 200)
    const row = listed.body.sessions.find((item) => item.id === forkId)
    assert.ok(row, 'сессия найдена файловым обходом')
    assert.equal(row.isFork, true, 'isSeeded виден и без sessionPersistence')
    assert.equal(typeof row.forkOf, 'string')
  } finally {
    boot?.dispose()
    boot?.restoreHome()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 3. дедупликация -------------------------------------------------------

test('дедупликация: форк не считается дублем и не склеивает родителя', () => {
  const forkBytes = makeLog(headerFor('session-fork', { seeded: true }), [titleEvent('Ветка'), userEvent('привет')])
  const parentBytes = makeLog(headerFor('session-parent'), [titleEvent('Ветка'), userEvent('привет')])
  const forkIdentity = computeSessionIdentity({ bytes: forkBytes, projectId: PROJECT })
  assert.equal(forkIdentity.isFork, true, 'идентичность несёт признак форка')

  // Форк никогда не пропускается как дубль, даже при совпавших хешах.
  const index = identityIndexOf([
    { id: 'session-parent', contentHash: forkIdentity.contentHash, lineageKey: forkIdentity.lineageKey },
  ])
  assert.deepEqual(
    importDecision({ index, identity: forkIdentity }),
    { action: 'import', reason: '' },
    'приезжающий форк принимается всегда',
  )
  assert.equal(findDuplicate(index, forkIdentity), undefined, 'findDuplicate не считает форк копией')
  assert.equal(
    findDuplicateAmongLogs({ sessions: [{ id: 'session-parent', bytes: parentBytes }], bytes: forkBytes, id: 'session-fork', projectId: PROJECT }),
    undefined,
    'поиск копии по логам не предлагает форк',
  )

  // Обычная сессия и форк с одинаковой идентичностью — не группа дублей.
  const groups = duplicateGroups([
    { id: 'session-parent', contentHash: 'h'.repeat(64), lineageKey: 'l'.repeat(40) },
    { id: 'session-fork', contentHash: 'h'.repeat(64), lineageKey: 'l'.repeat(40), isFork: true },
  ], { projectId: PROJECT })
  assert.deepEqual(groups, [], 'форк исключён из групп дублей')

  // Форк-лог, похожий на копию другого id, тоже не группируется.
  const forkCopy = makeLog(headerFor('session-fork-2', { seeded: true }), [titleEvent('Ветка'), userEvent('привет')])
  const noGroups = duplicateGroups([
    { id: 'session-fork', bytes: forkBytes, sizeBytes: forkBytes.length },
    { id: 'session-fork-2', bytes: forkCopy, sizeBytes: forkCopy.length },
  ], { projectId: PROJECT })
  assert.deepEqual(noGroups, [], 'два форка не считаются копиями друг друга')

  // Без признака форка прежнее поведение сохраняется.
  assert.equal(isForkHeader(headerFor('session-parent')), false)
  const parentGroups = duplicateGroups([
    { id: 'session-parent', contentHash: 'h'.repeat(64), lineageKey: 'l'.repeat(40) },
    { id: 'session-parent-copy', contentHash: 'h'.repeat(64), lineageKey: 'l'.repeat(40) },
  ], { projectId: PROJECT })
  assert.equal(parentGroups.length, 1, 'обычные копии по-прежнему находят друг друга')
  assert.deepEqual(
    importDecision({
      index: identityIndexOf([{ id: 'session-parent', contentHash: 'h'.repeat(64), lineageKey: 'l'.repeat(40) }]),
      identity: { id: 'session-parent-copy', contentHash: 'h'.repeat(64), lineageKey: 'l'.repeat(40) },
    }).action,
    'skip',
    'обычная копия пропускается как дубль',
  )
  assert.equal(buildLabels().badges.fork.label, 'форк')
})
