/**
 * Аудит 23, пункт 8: атомарный outbox и явная политика вытеснения.
 *
 * Проверяем не только «файл записался», а контракт аудита:
 * - запись атомарна (temp рядом + fsync + rename): сбой не оставляет полфайла
 *   и не портит предыдущую версию; оставшийся после «убийства» temp не мешает;
 * - битый/обрезанный JSON уходит в карантин bad-outbox-<ts>.json, очередь
 *   читается пустой, наружу идёт warning, панель не падает;
 * - политика: дедупликация по (kind, ключ), затем вытеснение самых старых,
 *   push — последними; факт вытеснения пишется в outboxDropped ({count,kinds,at})
 *   и виден в статусе/уведомлении;
 * - повторная запись ничего не теряет, два процесса не перемешивают файл,
 *   размер очереди и истории вытеснений не растёт бесконечно.
 *
 * Запуск: node --import ./test/setup.mjs --test --test-concurrency=1 test/outbox-atomic.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  OUTBOX_DROPPED_HISTORY_LIMIT,
  OUTBOX_DROPPED_FILE,
  OUTBOX_FILE,
  OUTBOX_QUARANTINE_PREFIX,
  OUTBOX_TEMP_MAX_AGE_MS,
  clearOutboxDropped,
  describeOutboxDropped,
  enqueueOutbox,
  mergeOutbox,
  outboxPath,
  outboxSummary,
  parseOutbox,
  planEviction,
  readOutbox,
  readOutboxDropped,
  readOutboxQuarantine,
  removeOutbox,
  writeFileAtomic,
  writeOutbox,
  OUTBOX_LOCK_FILE,
} from '../lib/outbox.mjs'
import { defaultConfig, saveConfig } from '../lib/config.mjs'

// --- helpers ---------------------------------------------------------------

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function makeHome(prefix = 'dsh-sync-outbox-atomic-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const home = join(root, 'home')
  await mkdir(home, { recursive: true })
  return { root, home }
}

/** Операция для чистых тестов политики (файловая система не нужна). */
function op(type, payload, atMs) {
  const at = new Date(atMs).toISOString()
  return { id: `${type}-${atMs}`, type, payload, at, nextAt: at, attempts: 0, lastError: '' }
}

const T0 = Date.parse('2026-01-01T00:00:00.000Z')

async function listSyncDir(home) {
  try {
    return await readdir(join(home, 'dsh-sync'))
  } catch {
    return []
  }
}

async function readOutboxText(home) {
  return JSON.parse(await readFile(outboxPath(home), 'utf8'))
}

async function badOutboxFiles(home) {
  const names = await listSyncDir(home)
  return names.filter((name) => name.startsWith(OUTBOX_QUARANTINE_PREFIX) && name.endsWith('.json'))
}

// --- 1. политика вытеснения (чистые функции) --------------------------------

test('A8: planEviction дедуплицирует по (kind, ключ) и не теряет прогресс повторов', () => {
  const first = { ...op('push', { action: 'push' }, T0), attempts: 2, lastError: 'старая ошибка' }
  const second = { ...op('push', { action: 'push' }, T0 + 1_000), attempts: 1, lastError: 'новая ошибка' }
  const duplicateDelete = { ...op('delete', { ids: ['session-b', 'session-a'] }, T0 + 2_000) }
  const sameDeleteAgain = { ...op('delete', { ids: ['session-a', 'session-b'] }, T0 + 3_000) }
  const plan = planEviction([first, second, duplicateDelete, sameDeleteAgain], { limit: 100 })
  assert.equal(plan.keep.length, 2, 'два дубля каждого ключа слились в одну операцию')
  assert.equal(plan.dropped.length, 0)
  assert.equal(plan.info, null, 'под лимитом вытеснения нет')
  const push = plan.keep.find((entry) => entry.type === 'push')
  assert.equal(push.attempts, 2, 'максимальный прогресс повторов сохранён')
  assert.equal(push.lastError, 'новая ошибка', 'текст свежей ошибки сохранён')
  assert.equal(push.at, new Date(T0 + 1_000).toISOString(), 'свежая запись — база дубля')

  // mergeOutbox — тот же дедуп, но явной функцией (экспорт аудита).
  const merged = mergeOutbox([first], [second])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].attempts, 2)
})

test('A8: лимит — сначала вытесняются самые старые незащищённые операции', () => {
  const operations = [
    op('delete', { ids: ['d1'] }, T0 + 1_000),
    op('delete', { ids: ['d2'] }, T0 + 2_000),
    op('push', { action: 'push' }, T0 + 3_000),
    op('mode', { ids: ['s1'], mode: 'local' }, T0 + 4_000),
    op('mode', { ids: ['s2'], mode: 'cloud' }, T0 + 5_000),
    op('delete', { ids: ['d3'] }, T0 + 6_000),
  ]
  const now = T0 + 60_000
  const plan = planEviction(operations, { limit: 4, now })
  assert.equal(plan.limit, 4)
  assert.equal(plan.keep.length, 4)
  assert.equal(plan.dropped.length, 2)
  assert.deepEqual(plan.info, {
    count: 2,
    kinds: { delete: 2 },
    at: new Date(now).toISOString(),
  })
  const droppedIds = plan.dropped.map((entry) => entry.payload.ids[0]).sort()
  assert.deepEqual(droppedIds, ['d1', 'd2'], 'вытеснены самые старые delete')
  assert.ok(plan.keep.some((entry) => entry.type === 'push'), 'push ждёт до последнего')
  // Вытеснение push невозможно скрыть: warning прямо перечисляет kind.
  assert.match(describeOutboxDropped(plan.info), /вытеснено 2/)
  assert.match(describeOutboxDropped(plan.info), /delete: 2/)
})

test('A8: если незащищённых не хватает, push вытесняется — и это явно логируется', () => {
  const operations = [
    op('push', { action: 'push' }, T0 + 1_000),
    op('push', { action: 'sync' }, T0 + 2_000),
    op('push', { action: 'push', secondary: true }, T0 + 3_000),
    op('delete', { ids: ['d1'] }, T0 + 4_000),
  ]
  const plan = planEviction(operations, { limit: 2, now: T0 + 10_000 })
  assert.equal(plan.keep.length, 2)
  assert.deepEqual(plan.info.kinds, { delete: 1, push: 1 })
  assert.ok(plan.keep.filter((entry) => entry.type === 'push').length === 2, 'два самых свежих push остались')
  const warning = describeOutboxDropped(plan.info)
  assert.match(warning, /среди них 1 отправок push/, 'потеря push названа прямо')
  assert.match(warning, /не попасть в зеркало/)
})

test('A8: mergeOutbox сохраняет порядок «старые раньше» и отбрасывает мусор', () => {
  const merged = mergeOutbox([
    op('mode', { ids: ['s2'], mode: 'cloud' }, T0 + 2_000),
    { type: 'неизвестный', payload: {} },
    null,
    op('mode', { ids: ['s1'], mode: 'local' }, T0 + 1_000),
  ])
  assert.deepEqual(merged.map((entry) => entry.payload.ids[0]), ['s1', 's2'])
})

// --- 2. атомарная запись -----------------------------------------------------

test('A8: запись атомарна — temp не остаётся, повторная запись не теряет', async () => {
  const { root, home } = await makeHome()
  try {
    await enqueueOutbox(home, { type: 'delete', payload: { ids: ['session-a'] }, error: 'офлайн' })
    const names = await listSyncDir(home)
    assert.equal(names.includes(OUTBOX_FILE), true)
    assert.equal(names.some((name) => name.endsWith('.tmp')), false, 'temp-файл не остался')
    const first = await readOutboxText(home)
    assert.equal(first.operations.length, 1)

    // Повторная запись того же содержимого не теряет и не дублирует операции.
    await writeOutbox(home, first)
    await writeOutbox(home, await readOutbox(home))
    const again = await readOutboxText(home)
    assert.equal(again.operations.length, 1)
    assert.equal(again.operations[0].payload.ids[0], 'session-a')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: ошибка rename (занятый файл) оставляет исходный файл целым', async () => {
  const { root, home } = await makeHome()
  try {
    const file = join(home, 'dsh-sync', OUTBOX_FILE)
    await mkdir(join(home, 'dsh-sync'), { recursive: true })
    await writeFile(file, 'старое содержимое', 'utf8')
    await assert.rejects(
      writeFileAtomic(file, 'новое содержимое', {
        hooks: {
          rename: async () => {
            throw Object.assign(new Error('файл занят'), { code: 'EPERM' })
          },
        },
      }),
      /файл занят/,
    )
    assert.equal(await readFile(file, 'utf8'), 'старое содержимое', 'исходный файл не тронут')
    const names = await listSyncDir(home)
    assert.equal(names.some((name) => name.endsWith('.tmp')), false, 'temp убран после сбоя')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: kill-эмуляция — temp с недописанным содержимым не портит очередь', async () => {
  const { root, home } = await makeHome()
  try {
    await enqueueOutbox(home, { type: 'push', payload: { action: 'push' }, error: 'офлайн' })
    const before = await readFile(outboxPath(home), 'utf8')

    // 1) Обрыв до rename: temp лежит рядом, целевой файл прежний.
    const file = outboxPath(home)
    await assert.rejects(
      writeFileAtomic(file, JSON.stringify({ version: 1, operations: [] }), {
        hooks: {
          open: async (path, flags) => {
            const real = await open(path, flags)
            return {
              writeFile: async (text) => {
                // Половина JSON записана — «процесс убили» до fsync/rename.
                await real.writeFile(text.slice(0, 5), 'utf8')
                throw new Error('процесс убит')
              },
              sync: async () => {},
              close: async () => real.close(),
            }
          },
        },
      }),
      /процесс убит/,
    )
    assert.equal(await readFile(file, 'utf8'), before, 'целевой файл остался прежним')
    assert.equal((await readdir(join(home, 'dsh-sync'))).some((name) => name.endsWith('.tmp')), false)

    // 2) Старый temp (как после падения в прошлом) не влияет на чтение и
    //    подчищается следующей успешной записью.
    const staleTemp = join(join(home, 'dsh-sync'), `.${OUTBOX_FILE}.999.deadbeef.tmp`)
    await writeFile(staleTemp, '{"version":1,"operations":[{"type":"pus', 'utf8')
    const old = new Date(Date.now() - OUTBOX_TEMP_MAX_AGE_MS - 60_000)
    await utimes(staleTemp, old, old)
    const queue = await readOutbox(home)
    assert.equal(queue.operations.length, 1, 'чтение не замечает мусорный temp')
    assert.equal(queue.warning, undefined)
    await writeOutbox(home, queue)
    assert.equal(existsSync(staleTemp), false, 'старый temp подчищен при записи')
    assert.equal((await readOutbox(home)).operations.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- 3. битый файл → карантин ----------------------------------------------

test('A8: битый JSON → карантин bad-outbox-<ts>.json, пустая очередь, warning', async () => {
  const { root, home } = await makeHome()
  try {
    await mkdir(join(home, 'dsh-sync'), { recursive: true })
    await writeFile(outboxPath(home), '{это не json', 'utf8')

    const first = await readOutbox(home)
    assert.deepEqual(first.operations, [], 'битый файл не роняет чтение')
    assert.equal(first.warning?.code, 'outbox-corrupt')
    assert.match(first.warning.message, /карантин/)
    assert.equal(existsSync(outboxPath(home)), false, 'битый файл убран с места')

    const bad = await badOutboxFiles(home)
    assert.equal(bad.length, 1, 'карантинный файл bad-outbox-<ts>.json создан')
    assert.match(bad[0], /^bad-outbox-[\dTZ-]+\.json$/)
    assert.equal(await readFile(join(home, 'dsh-sync', bad[0]), 'utf8'), '{это не json', 'содержимое сохранено')

    const marker = await readOutboxQuarantine(home)
    assert.equal(typeof marker?.at, 'string')
    assert.match(marker?.file ?? '', /bad-outbox-/)

    const summary = await outboxSummary(home)
    assert.equal(summary.count, 0)
    assert.equal(summary.quarantine?.at, marker.at, 'карантин виден в статусе очереди')
    // Повторное чтение уже не предупреждает: битого файла нет.
    assert.equal((await readOutbox(home)).warning, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: обрезанный JSON → карантин, очередь снова работает', async () => {
  const { root, home } = await makeHome()
  try {
    await mkdir(join(home, 'dsh-sync'), { recursive: true })
    // Обрыв записи посреди JSON — типичный torn write без атомарной записи.
    await writeFile(outboxPath(home), '{"version":1,"operations":[{"type":"push","payload":{"action":"pu', 'utf8')
    const recovered = await readOutbox(home)
    assert.equal(recovered.operations.length, 0)
    assert.equal(recovered.warning?.reason, 'invalid-json')
    const enqueued = await enqueueOutbox(home, { type: 'push', payload: { action: 'push' }, error: 'офлайн' })
    assert.equal(enqueued.count, 1, 'после карантина очередь снова принимает операции')
    const stored = await readOutboxText(home)
    assert.equal(stored.operations.length, 1)
    assert.equal((await badOutboxFiles(home)).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: parseOutbox сохраняет прежний формат результата (совместимость)', () => {
  assert.deepEqual(parseOutbox('{oops'), { version: 1, operations: [] })
  assert.deepEqual(parseOutbox(''), { version: 1, operations: [] })
  assert.deepEqual(parseOutbox('null'), { version: 1, operations: [] })
})

// --- 4. лимит, dropped, размер ---------------------------------------------

test('A8: повторная постановка не размножает операцию (регрессия дедупа)', async () => {
  const { root, home } = await makeHome()
  try {
    const first = await enqueueOutbox(home, { type: 'push', payload: { action: 'push' }, error: 'нет сети' })
    const again = await enqueueOutbox(home, { type: 'push', payload: { action: 'push' }, error: 'снова нет сети' })
    assert.equal(first.added, true)
    assert.equal(again.added, false)
    assert.equal(again.count, 1)
    assert.equal((await outboxSummary(home)).lastError, 'снова нет сети')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: лимит через enqueue — файл не растёт, вытеснение пишется в outboxDropped', async () => {
  const { root, home } = await makeHome()
  try {
    const limit = 3
    for (let index = 0; index < 7; index += 1) {
      await enqueueOutbox(home, {
        type: 'delete',
        payload: { ids: [`session-${index}`] },
        error: 'офлайн',
        limit,
      })
    }
    const stored = await readOutboxText(home)
    assert.equal(stored.operations.length, limit, 'в очереди ровно лимит')
    assert.equal((await outboxSummary(home)).count, limit)
    assert.equal(stored.operations.some((entry) => entry.type !== 'delete'), false)

    const dropped = await readOutboxDropped(home)
    assert.equal(dropped.count, 1, 'count — размер последнего вытеснения')
    assert.deepEqual(dropped.kinds, { delete: 1 })
    assert.equal(typeof dropped.at, 'string')
    assert.equal(Number.isNaN(Date.parse(dropped.at)), false)
    assert.equal(dropped.total, 4, 'накопительно вытеснено 7 − 3')
    // Поле для last-run — ровно {count, kinds, at}, без вложенной истории.
    const stale = (await outboxSummary(home)).dropped
    assert.deepEqual(Object.keys(stale).sort(), ['at', 'count', 'kinds', 'total'].sort())
    // В статусе нет total: формат last-run остаётся узким.
    assert.equal(typeof describeOutboxDropped({ count: 1, kinds: { delete: 1 }, at: stale.at }), 'string')
    // Вытесненные операции не сохранены — это не «молчание»: событие записано.
    assert.equal(existsSync(join(home, 'dsh-sync', OUTBOX_DROPPED_FILE)), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: история вытеснений ограничена, total накопительный', async () => {
  const { root, home } = await makeHome()
  try {
    await clearOutboxDropped(home)
    const limit = 2
    for (let index = 0; index < 12; index += 1) {
      await enqueueOutbox(home, {
        type: 'mode',
        payload: { ids: [`session-${index}`], mode: 'local' },
        error: 'офлайн',
        limit,
      })
    }
    const dropped = await readOutboxDropped(home)
    assert.equal(dropped.total, 10, 'ни одна вытесненная операция не потеряна из счёта')
    const raw = JSON.parse(await readFile(join(home, 'dsh-sync', OUTBOX_DROPPED_FILE), 'utf8'))
    assert.equal(Array.isArray(raw.entries), true)
    assert.ok(raw.entries.length <= OUTBOX_DROPPED_HISTORY_LIMIT)
    assert.ok(raw.entries.length > 0)
    for (const entry of raw.entries) {
      assert.equal(typeof entry.at, 'string')
      assert.equal(Number.isFinite(Number(entry.count)), true)
      assert.equal(typeof entry.kinds, 'object')
    }
    assert.equal((await outboxSummary(home)).count, limit)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('A8: размер файла очереди и истории не растёт бесконечно', async () => {
  const { root, home } = await makeHome()
  try {
    const limit = 10
    for (let index = 0; index < 120; index += 1) {
      await enqueueOutbox(home, {
        type: 'delete',
        payload: { ids: [`session-${index}`] },
        error: 'офлайн',
        limit,
      })
    }
    const stored = await readOutboxText(home)
    assert.equal(stored.operations.length, limit)
    const queueSize = (await stat(outboxPath(home))).size
    assert.ok(queueSize < 64 * 1024, `outbox.json ограничен размером (${queueSize} байт)`)
    const droppedRaw = JSON.parse(await readFile(join(home, 'dsh-sync', OUTBOX_DROPPED_FILE), 'utf8'))
    assert.ok(droppedRaw.entries.length <= OUTBOX_DROPPED_HISTORY_LIMIT)
    const droppedSize = (await stat(join(home, 'dsh-sync', OUTBOX_DROPPED_FILE))).size
    assert.ok(droppedSize < 64 * 1024, `история вытеснений ограничена (${droppedSize} байт)`)
    // Очередь читается и после сотни перезаписей, temp не копится.
    const names = await listSyncDir(home)
    assert.equal(names.some((name) => name.endsWith('.tmp')), false)
    assert.equal((await readOutbox(home)).operations.length, limit)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- 5. два процесса --------------------------------------------------------

test('A8: два процесса пишут в один outbox — файл не перемешивается, операции не теряются', async () => {
  const { root, home } = await makeHome('dsh-sync-outbox-proc-')
  try {
    const moduleUrl = new URL('../lib/outbox.mjs', import.meta.url).href
    const script = join(root, 'child.mjs')
    await writeFile(script, [
      `import { enqueueOutbox } from ${JSON.stringify(moduleUrl)}`,
      'const [home, prefix, rawCount] = process.argv.slice(2)',
      'const count = Number(rawCount) || 0',
      'for (let index = 0; index < count; index += 1) {',
      "  await enqueueOutbox(home, { type: 'delete', payload: { ids: [prefix + '-' + index] }, error: 'офлайн', limit: 10 })",
      '}',
      '',
    ].join('\n'), 'utf8')

    const limit = 10
    const perProcess = 25
    const children = ['a', 'b'].map((prefix) => spawn(process.execPath, [script, home, prefix, String(perProcess)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }))
    const stderr = new Map(children.map((child) => [child, '']))
    for (const child of children) child.stderr.on('data', (chunk) => stderr.set(child, stderr.get(child) + chunk))

    let torn = 0
    let samples = 0
    let stop = false
    const monitor = (async () => {
      while (!stop) {
        // Штатный читатель (панель) читает под локом очереди — так же, как
        // readOutbox в host-части: это исключает окно «читатель открыл файл».
        try {
          const data = await readOutbox(home)
          if (data.warning !== undefined) torn += 1
          samples += 1
        } catch {
          torn += 1
        }
        await wait(10)
      }
    })()
    const exits = await Promise.all(children.map((child) => new Promise((resolve) => {
      child.on('exit', (code) => resolve(code))
    })))
    stop = true
    await monitor
    assert.deepEqual(exits, [0, 0], `оба процесса завершились без ошибок: ${[...stderr.values()].join(' ')}`)
    assert.ok(samples > 0, 'родитель читал файл во время записей')
    assert.equal(torn, 0, 'ни одно чтение не увидело половинчатый JSON (атомарный rename)')

    const stored = await readOutboxText(home)
    assert.equal(stored.operations.length, limit, 'в файле ровно лимит операций')
    const ids = new Set()
    for (const operation of stored.operations) {
      assert.equal(operation.type, 'delete')
      assert.equal(operation.payload.ids.length, 1)
      const id = operation.payload.ids[0]
      assert.match(id, /^[ab]-\d+$/, 'в файле только операции одного из процессов, без смеси')
      assert.equal(ids.has(id), false, 'без дублей')
      ids.add(id)
    }
    // Межпроцессная блокировка не даёт потерять чужие операции: 50 поставлено,
    // 10 осталось, 40 честно вытеснено и посчитано.
    const dropped = await readOutboxDropped(home)
    assert.equal(dropped.total, perProcess * 2 - limit, 'каждая вытесненная операция учтена')
    const names = await listSyncDir(home)
    assert.equal(names.some((name) => name.endsWith('.tmp')), false, 'temp не остался')
    assert.equal(names.includes(OUTBOX_LOCK_FILE), false, 'межпроцессная блокировка снята')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- 6. интеграция с host-частью --------------------------------------------

async function bootPlugin({ home, ctx = {} }) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply, invalidateSessionStates } = await import('../index.js')
  invalidateSessionStates()
  const routes = new Map()
  const cleanups = []
  const effective = {
    ...ctx,
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: ctx.get ?? (() => undefined),
  }
  apply(effective)
  return {
    routes,
    call: async (path, payload = {}) => {
      const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }))
      return { status: response.status, body: await response.json() }
    },
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // таймеры уже сняты
        }
      }
    },
    restoreHome: () => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

test('A8: вытеснение видно в статусе, last-run и уведомлении, формат /state прежний', async () => {
  const { root, home } = await makeHome('dsh-sync-outbox-status-')
  let boot
  try {
    const projectPath = join(root, 'project')
    await mkdir(projectPath, { recursive: true })
    const config = {
      ...defaultConfig(home),
      backend: 'folder',
      deviceId: 'device-outbox-dropped',
      repoDir: join(root, 'mirror'),
      profile: { enabled: false },
      workspace: { enabled: false },
    }
    config.projects = { alpha: { path: projectPath, title: 'alpha' } }
    config.autoSync = { enabled: false, version: 2 }
    config.outbox = { limit: 3 }
    await saveConfig(home, config)

    for (let index = 0; index < 5; index += 1) {
      await enqueueOutbox(home, { type: 'delete', payload: { ids: [`session-${index}`] }, error: 'офлайн', limit: 3 })
    }
    const dropped = await readOutboxDropped(home)
    assert.ok(dropped.total >= 2)

    // last-run.json получает outboxDropped при записи результата запуска.
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const { updateLastRun } = await import('../index.js')
    await updateLastRun({ ok: true, action: 'sync', message: 'запуск после вытеснения' })
    const lastRun = JSON.parse(await readFile(join(home, 'dsh-sync', 'last-run.json'), 'utf8'))
    assert.equal(lastRun.message, 'запуск после вытеснения')
    assert.deepEqual(Object.keys(lastRun.outboxDropped).sort(), ['at', 'count', 'kinds'])
    assert.equal(lastRun.outboxDropped.count, dropped.count)
    assert.deepEqual(lastRun.outboxDropped.kinds, dropped.kinds)
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome

    boot = await bootPlugin({ home, ctx: { get: () => undefined } })
    const state = await boot.call('/api/dsh-sync/state', {})
    assert.equal(state.status, 200)
    assert.equal(state.body.outboxCount, 3, 'строка «в очереди: N» осталась')
    assert.equal(state.body.outbox.count, 3)
    assert.deepEqual(
      Object.keys(state.body.outbox.dropped).sort(),
      ['at', 'count', 'kinds', 'total'],
      'вытеснение в статусе: count/kinds/at (+накопительный total)',
    )
    assert.equal(state.body.outbox.limit, 3, 'настраиваемый лимит из конфига')
    assert.ok(state.body.lastRun?.outboxDropped, 'last-run из статуса тоже знает о вытеснении')
    assert.equal(state.body.lastRun.outboxDropped.count, dropped.count)

    // Warning в UI: уведомление для тоста.
    const notes = await boot.call('/api/dsh-sync/notifications', { since: 0 })
    assert.equal(notes.status, 200)
    assert.ok(
      notes.body.items.some((item) => /вытеснено/.test(item.text)),
      'предупреждение о вытеснении уходит в UI-уведомления',
    )

    // Полное удаление операций не оставляет «висящего» dropped: поле остаётся,
    // но очередь пуста — так и должно быть (событие историческое).
    for (const operation of (await readOutbox(home)).operations) {
      await removeOutbox(home, operation.id)
    }
    assert.equal((await outboxSummary(home)).count, 0)
  } finally {
    boot?.dispose()
    boot?.restoreHome()
    await rm(root, { recursive: true, force: true })
  }
})
