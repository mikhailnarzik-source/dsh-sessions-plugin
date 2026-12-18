/**
 * P0: семантическое сравнение потоков событий и разрешение конфликта `local`.
 *
 * Проверяем:
 * - logRelation сравнивает type/time/payload без seq и ссылок на seq;
 *   перенумерованный тот же поток — не развилка, истинная развилка — развилка,
 *   короткий локальный — cloudAhead;
 * - guardPush пропускает fast-forward при сдвинутой нумерации и не даёт
 *   короткому локальному затереть более полное зеркало;
 * - pull тоже понимает семантический префикс;
 * - resolve `local` перезаписывает зеркало локальной версией с бэкапом,
 *   пересчитывает session.json и закрывает конфликт; повторный push/pull — same;
 * - прямой push уважает зеркальные local-only.json объявления (L2) и не
 *   переписывает домашние session-modes.
 *
 * Запуск: node --import ./test/setup.mjs --test test/sync-semantic.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { canonicalCwd, defaultConfig, saveConfig } from '../lib/config.mjs'
import { canonicalize, localSessionDir, mirrorLogPath, splitLog } from '../lib/store.mjs'
import { pull, push } from '../lib/sync.mjs'
import { describeLogDivergence, logRelation, semanticEvents } from '../lib/plan-utils.mjs'
import {
  isDeclaredLocalOnly,
  readLocalOnly,
  readSessionModes,
  writeLocalOnly,
} from '../lib/session-modes.mjs'
import {
  ingestPullConflicts,
  readConflicts,
} from '../lib/conflicts.mjs'

const PROJECT = 'alpha'
const PROJECT_PATH_A = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha'
const PROJECT_PATH_B = process.platform === 'win32' ? 'D:\\projects\\alpha' : '/home/user/alpha'
const LOG_NAME = 'session.v4.jsonl.zstd'

function frameOf(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

function headerFor(cwd, id, extra = {}) {
  return { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd, isSeeded: false, delegationDepth: 0, ...extra }
}

function makeLog(header, events = []) {
  return Buffer.concat([frameOf(header), ...events.map(frameOf)])
}

async function writeLocal(home, cwd, id, bytes) {
  const dir = localSessionDir(home, cwd, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function writeMirror(repoDir, id, bytes, projectId = PROJECT) {
  const dir = join(repoDir, 'sessions', projectId, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  return dir
}

async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-semantic-'))
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const shared = join(root, 'shared')
  await mkdir(homeA, { recursive: true })
  await mkdir(homeB, { recursive: true })
  await mkdir(shared, { recursive: true })
  const configA = { ...defaultConfig(homeA), backend: 'folder', deviceId: 'device-a', repoDir: shared }
  configA.projects = { [PROJECT]: { path: PROJECT_PATH_A, title: PROJECT } }
  const configB = { ...defaultConfig(homeB), backend: 'folder', deviceId: 'device-b', repoDir: shared }
  configB.projects = { [PROJECT]: { path: PROJECT_PATH_B, title: PROJECT } }
  for (const config of [configA, configB]) {
    config.profile = { enabled: false }
    config.workspace = { enabled: false }
    config.attachments = false
    config.autoSync = { enabled: false, version: 2 }
  }
  await saveConfig(homeA, configA)
  await saveConfig(homeB, configB)
  return { root, homeA, homeB, shared, configA, configB }
}

/** Плагин в текущем процессе с временным DSH_HOME (как в conflicts.test.mjs). */
async function bootPlugin(env) {
  const { apply } = await import('../index.js')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = env.homeA
  const routes = new Map()
  const cleanups = []
  apply({
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: route => routes.set(route.path, route) } },
    tools: { register: () => {} },
  })
  const call = async (path, payload, method = 'POST') => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    call,
    dispose: async () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // маршруты уже сняты
        }
      }
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

// --- 1. Семантическое отношение потоков ------------------------------------

test('logRelation: seq/ссылки на seq не влияют на смысл; истинная развилка и короткий локальный различаются', () => {
  const id = `session-${randomUUID()}`
  const base = [
    { type: 'session/title', seq: 0, time: 1000, data: { title: 'Тема', messageSeqs: [0], source: { kind: 'user' } } },
    { type: 'text', seq: 1, time: 2000, data: { text: 'привет', sequence: 'keep', consequence: true } },
  ]
  const shifted = [
    { type: 'session/title', seq: 100, time: 1000, data: { title: 'Тема', messageSeqs: [100], source: { kind: 'user' } } },
    { type: 'text', seq: 101, time: 2000, data: { text: 'привет', sequence: 'keep', consequence: true } },
  ]
  const localExtra = [
    ...shifted,
    {
      type: 'session-log-deepseek/delivery-accepted',
      seq: 102,
      time: 3000,
      data: { sessionId: id, throughSeq: 101, fromSeq: 1, toSeq: 101, sourceEventSeqs: [100, 101], refs: [{ seq: 101, kind: 'event' }] },
    },
  ]
  const localBytes = makeLog(headerFor(PROJECT_PATH_A, id), localExtra)
  const mirrorBytes = makeLog(headerFor(canonicalCwd(PROJECT), id), base)
  const sameSemantic = makeLog(headerFor(PROJECT_PATH_B, id), shifted)

  assert.equal(logRelation(localBytes, mirrorBytes), 'localAhead', 'зеркало — семантический префикс локального')
  assert.equal(logRelation(mirrorBytes, localBytes), 'cloudAhead', 'локальный — семантический префикс зеркала')
  assert.equal(logRelation(sameSemantic, mirrorBytes), 'same', 'тот же поток с другой нумерацией')

  // Истинная развилка: на той же позиции разные payload.
  const localBranch = makeLog(headerFor(PROJECT_PATH_A, id), [...base, { type: 'text', seq: 2, time: 3000, data: { text: 'локально' } }])
  const mirrorBranch = makeLog(headerFor(canonicalCwd(PROJECT), id), [...shifted, { type: 'text', seq: 102, time: 3000, data: { text: 'зеркало' } }])
  assert.equal(logRelation(localBranch, mirrorBranch), 'conflicts')

  // Поля, лишь содержащие подстроку «seq», не выкидываются.
  const localWord = makeLog(headerFor(PROJECT_PATH_A, id), [{ type: 'text', seq: 0, time: 1, data: { sequence: 'A' } }])
  const mirrorWord = makeLog(headerFor(canonicalCwd(PROJECT), id), [{ type: 'text', seq: 0, time: 1, data: { sequence: 'B' } }])
  assert.equal(logRelation(localWord, mirrorWord), 'conflicts', 'sequence — обычный payload')
  assert.equal(isDeclaredLocalOnly({ sessions: { [id]: {} } }, id), true)
})

test('semanticEvents: стабильная сериализация, без seq/через-seq, с сохранением type/time/data', () => {
  const id = `session-${randomUUID()}`
  const log = makeLog(headerFor(PROJECT_PATH_A, id, { parentSession: 'session-parent' }), [
    { data: { b: 2, a: 1, messageSeqs: [5], nested: { keep: true, seq: 9, refs: [{ toSeq: 5, x: 1 }] } }, seq: 7, time: 123, type: 'text', sourceEventSeqs: [1] },
  ])
  const [event] = semanticEvents(log)
  assert.equal(event, '{"data":{"a":1,"b":2,"nested":{"keep":true,"refs":[{"x":1}]}},"time":123,"type":"text"}')
  assert.equal(event.includes('"seq"'), false)
  assert.equal(event.includes('Seq'), false)
  // Заголовок и seq не входят в сравнение.
  assert.equal(semanticEvents(makeLog(headerFor(PROJECT_PATH_B, id), [{ seq: 99, time: 123, type: 'text', data: { b: 2, a: 1, nested: { keep: true, refs: [{ x: 1 }] } } }]))[0], event)
})

test('describeLogDivergence: общий префикс, размеры веток и последние события', () => {
  const id = `session-${randomUUID()}`
  const base = [
    { type: 'session/title', seq: 0, time: 1000, data: { title: 'Тема' } },
    { type: 'user/message', seq: 1, time: 2000, data: { content: [{ type: 'text', text: 'привет' }] } },
  ]
  const local = makeLog(headerFor(PROJECT_PATH_A, id), [
    ...base,
    { type: 'assistant/message', seq: 2, time: 3000, data: { message: { content: [{ type: 'text', text: 'локальный ответ' }] } } },
    { type: 'session/end-seed', seq: 3, time: 4000, data: {} },
  ])
  const remote = makeLog(headerFor(PROJECT_PATH_B, id), [
    ...base,
    { type: 'tool/call', seq: 2, time: 3500, data: { name: 'bash', arguments: '{"cmd":"ls"}' } },
    { type: 'session/end-seed', seq: 3, time: 4100, data: {} },
  ])
  const details = describeLogDivergence(local, remote)
  assert.equal(details.baseEvents, 2, 'общий префикс без заголовка и end-seed')
  assert.equal(details.localEvents, 3, 'размер локальной ветки')
  assert.equal(details.remoteEvents, 3, 'размер ветки в зеркале')
  assert.equal(details.localAdded, 1)
  assert.equal(details.remoteAdded, 1)
  assert.deepEqual(details.lastLocal, { type: 'assistant/message', at: new Date(3000).toISOString(), preview: 'локальный ответ' })
  assert.equal(details.lastRemote.type, 'tool/call')
  assert.match(details.lastRemote.preview, /bash/)
  assert.equal(details.lastRemote.at, new Date(3500).toISOString())
  assert.equal('preview' in details, false, 'наружу отдаются только счётчики и две сводки')
})

// --- 2. push/pull: fast-forward, короткий локальный, истинная развилка ------

test('push: сдвинутая нумерация — fast-forward; короткий локальный — guard; pull понимает семантический префикс', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = [
      { type: 'session/title', seq: 0, time: 1000, data: { title: 'Тема', messageSeqs: [0] } },
      { type: 'text', seq: 1, time: 2000, data: { text: 'привет' } },
    ]
    await writeLocal(env.homeA, PROJECT_PATH_A, id, makeLog(headerFor(PROJECT_PATH_A, id), base))
    assert.equal((await push({ home: env.homeA, config: env.configA })).pushed, 1)
    await pull({ home: env.homeB, config: env.configB })

    // На B тот же поток перенумерован + добавлено событие (как после ремонта лога).
    const localBEvents = [
      { type: 'session/title', seq: 100, time: 1000, data: { title: 'Тема', messageSeqs: [100] } },
      { type: 'text', seq: 101, time: 2000, data: { text: 'привет' } },
      { type: 'text', seq: 102, time: 3000, data: { text: 'новее' } },
    ]
    const localB = makeLog(headerFor(PROJECT_PATH_B, id), localBEvents)
    await writeLocal(env.homeB, PROJECT_PATH_B, id, localB)

    const pushedB = await push({ home: env.homeB, config: env.configB })
    assert.equal(pushedB.pushed, 1, 'fast-forward несмотря на другую нумерацию seq')
    assert.equal((pushedB.guarded ?? []).length, 0, 'guard не сработал на семантическом префиксе')
    const mirrorAfterB = await readFile(mirrorLogPath(env.shared, PROJECT, id))
    assert.deepEqual(splitLog(mirrorAfterB).tail, canonicalize(localB, PROJECT).subarray(splitLog(canonicalize(localB, PROJECT)).frameEnd), 'зеркало перезаписано канонизированной локальной версией')
    assert.equal(logRelation(canonicalize(localB, PROJECT), mirrorAfterB), 'same')

    // A всё ещё на старой короткой версии: push не перезаписывает более полное зеркало.
    const pushedA = await push({ home: env.homeA, config: env.configA })
    assert.equal(pushedA.pushed, 0)
    assert.equal((pushedA.guarded ?? []).length, 1, 'короткий локальный лог удержан guard')
    assert.match(pushedA.guarded[0].message, /короче зеркального/)
    assert.deepEqual(await readFile(mirrorLogPath(env.shared, PROJECT, id)), mirrorAfterB, 'зеркало не затёрто')

    // pull на A: зеркало семантически продолжает локальный лог — обновление без форка.
    const pulledA = await pull({ home: env.homeA, config: env.configA })
    assert.equal(pulledA.updated, 1, 'семантический cloudAhead принят')
    assert.equal(pulledA.conflicts, 0)
    const localAAfter = await readFile(join(localSessionDir(env.homeA, PROJECT_PATH_A, id), LOG_NAME))
    assert.deepEqual(splitLog(localAAfter).tail, splitLog(mirrorAfterB).tail)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('push: тот же смысл при другой нумерации перезаписывает зеркало (same), следующий push — skipped same', async () => {
  const env = await makeEnvironment()
  try {
    const id = `session-${randomUUID()}`
    const base = [
      { type: 'session/title', seq: 0, time: 1000, data: { title: 'Тема', messageSeqs: [0] } },
      { type: 'text', seq: 1, time: 2000, data: { text: 'привет' } },
    ]
    await writeLocal(env.homeA, PROJECT_PATH_A, id, makeLog(headerFor(PROJECT_PATH_A, id), base))
    await push({ home: env.homeA, config: env.configA })
    await pull({ home: env.homeB, config: env.configB })

    const shifted = makeLog(headerFor(PROJECT_PATH_B, id), [
      { type: 'session/title', seq: 10, time: 1000, data: { title: 'Тема', messageSeqs: [10] } },
      { type: 'text', seq: 11, time: 2000, data: { text: 'привет' } },
    ])
    await writeLocal(env.homeB, PROJECT_PATH_B, id, shifted)
    const first = await push({ home: env.homeB, config: env.configB })
    assert.equal(first.pushed, 1)
    assert.equal((first.guarded ?? []).length, 0)
    const second = await push({ home: env.homeB, config: env.configB })
    assert.equal(second.pushed, 0)
    assert.equal(second.skipped >= 1, true, 'после перезаписи — same/skipped')
    assert.equal((second.guarded ?? []).length, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 3. resolve local -------------------------------------------------------

test('resolve local: зеркало перезаписано локальной версией с бэкапом, session.json пересчитан, конфликт закрыт, дальше same', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = `session-${randomUUID()}`
    const localBytes = makeLog(headerFor(PROJECT_PATH_A, id), [
      { type: 'session/title', seq: 0, time: 111, data: { title: 'Локальная' } },
      { type: 'text', seq: 1, time: 222, data: { text: 'local-version' } },
    ])
    const remoteBytes = makeLog(headerFor(canonicalCwd(PROJECT), id), [
      { type: 'text', seq: 0, time: 333, data: { text: 'remote-version' } },
    ])
    await writeLocal(env.homeA, PROJECT_PATH_A, id, localBytes)
    await writeMirror(env.shared, id, remoteBytes)
    await ingestPullConflicts(env.homeA, { conflictDetails: [{ id, projectId: PROJECT, message: 'развилка', localTail: 1, remoteTail: 1 }] }, env.configA)

    const response = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.ok, true)
    assert.equal(response.body.changed, true)
    assert.notEqual(response.body.backup, '', 'бэкап старой зеркальной копии сделан')
    assert.equal(existsSync(response.body.backup), true)
    assert.deepEqual(await readFile(response.body.backup), remoteBytes, 'в бэкапе именно старая зеркальная копия')
    assert.equal(response.body.open, 0)

    const mirrorBytes = await readFile(mirrorLogPath(env.shared, PROJECT, id))
    const canonicalLocal = canonicalize(localBytes, PROJECT)
    assert.deepEqual(splitLog(mirrorBytes).tail, splitLog(canonicalLocal).tail, 'хвост зеркала = канонизированный локальный')
    assert.equal(splitLog(mirrorBytes).header.cwd, canonicalCwd(PROJECT))

    const sidecar = JSON.parse(await readFile(join(env.shared, 'sessions', PROJECT, id, 'session.json'), 'utf8'))
    assert.equal(sidecar.events, 2)
    assert.equal(sidecar.lastEventAt, new Date(222).toISOString())
    assert.equal(sidecar.sizeBytes, mirrorBytes.length)
    assert.equal(sidecar.logHash, createHash('sha256').update(mirrorBytes).digest('hex'))
    assert.equal(typeof sidecar.contentHash, 'string')
    assert.notEqual(sidecar.contentHash, '')

    const inbox = await readConflicts(env.homeA)
    assert.equal(inbox.items[0].status, 'resolved')
    assert.equal(inbox.items[0].resolution, 'local')

    const pushed = await push({ home: env.homeA, config: env.configA, prune: false })
    assert.equal(pushed.pushed, 0)
    assert.equal((pushed.guarded ?? []).length, 0, 'после resolve local push не упирается в guard')
    const pulled = await pull({ home: env.homeA, config: env.configA })
    assert.equal(pulled.conflicts, 0)
    assert.equal(pulled.updated ?? 0, 0)
    assert.equal((pulled.forkIds ?? []).length, 0)

    const repeat = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(repeat.status, 200)
    assert.equal(repeat.body.alreadyResolved, true)
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

test('resolve local: ошибка (нет локальной копии) не закрывает конфликт', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env)
  try {
    const id = `session-${randomUUID()}`
    await writeMirror(env.shared, id, makeLog(headerFor(canonicalCwd(PROJECT), id), [{ type: 'text', seq: 0, time: 1, data: { text: 'remote' } }]))
    await ingestPullConflicts(env.homeA, { conflictDetails: [{ id, projectId: PROJECT, message: 'развилка', localTail: 1, remoteTail: 1 }] }, env.configA)
    const response = await boot.call('/api/dsh-sync/conflicts/resolve', { id, projectId: PROJECT, resolution: 'local' })
    assert.equal(response.status, 400)
    assert.equal(response.body.ok, false)
    assert.equal(response.body.open, 1, 'конфликт остался открытым')
    const inbox = await readConflicts(env.homeA)
    assert.equal(inbox.items[0].status, 'open')
  } finally {
    await boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- 4. local-only в прямом push (L2) --------------------------------------

test('push видит зеркальный local-only.json: не отправляет объявленную сессию и её детей, домашние режимы не переписывает', async () => {
  const env = await makeEnvironment()
  try {
    const parentId = randomUUID()
    const childId = randomUUID()
    const parent = makeLog(headerFor(PROJECT_PATH_B, parentId), [{ type: 'text', seq: 0, time: 1, data: { text: 'только локально' } }])
    const child = makeLog(headerFor(PROJECT_PATH_B, childId, { parentSession: parentId, origin: 'subagent', delegationDepth: 1 }), [{ type: 'text', seq: 0, time: 2, data: { text: 'ребёнок' } }])
    await writeLocal(env.homeB, PROJECT_PATH_B, parentId, parent)
    await writeLocal(env.homeB, PROJECT_PATH_B, childId, child)

    // Объявление с другого устройства лежит в зеркале в raw-форме id.
    const at = new Date().toISOString()
    await writeLocalOnly(env.shared, {
      version: 1,
      updatedAt: at,
      sessions: { [parentId]: { declaredBy: 'device-a', at, reason: 'owner' } },
    })
    const declarations = await readLocalOnly(env.shared)
    assert.equal(isDeclaredLocalOnly(declarations, `session-${parentId}`), true, 'id с префиксом находится в raw-объявлении')
    const modesBefore = await readSessionModes(env.homeB)

    const result = await push({ home: env.homeB, config: env.configB })
    assert.equal(result.pushed, 0, 'ни родитель, ни ребёнок не отправлены')
    assert.equal(existsSync(mirrorLogPath(env.shared, PROJECT, parentId)), false)
    assert.equal(existsSync(mirrorLogPath(env.shared, PROJECT, childId)), false)
    assert.equal((result.localSkipped ?? 0) >= 2, true, 'оба пропуска посчитаны как локальные')
    assert.equal((result.guarded ?? []).length, 0)

    const modesAfter = await readSessionModes(env.homeB)
    assert.deepEqual(modesAfter, modesBefore, 'домашние session-modes не переписаны')
    assert.equal(modesAfter.sessions[`session-${parentId}`], undefined, 'режим не записан в домашний файл')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
