/**
 * H10: одна запись запуска — один такт/действие.
 *
 * Проверяем на temp DSH (`DSH_HOME`) и folder-зеркале:
 * - (а) один push — ровно одна строка `history.jsonl`, а `last-run.json`
 *   указывает на неё (тот же runId/at/action);
 * - (б) гонка такта: host проверил лок, а child встретил занятое зеркало —
 *   пропущенный запуск не пишет ни журнал, ни last-run (иначе один такт
 *   autoTick + ручной push дают две строки, а панель теряет последний итог);
 * - (в) приём + «Применить профиль» — profile apply не является запуском и не
 *   дописывает журнал, last-run остаётся от приёма;
 * - (г) два разных действия в одном такте (pull → push) — по строке на каждое,
 *   без дублей;
 * - (д) повторная запись того же запуска (runId либо одинаковые `at`+`action`)
 *   идемпотентна: обновляет last-run, не добавляет строку; повторный запуск
 *   через минуты (другой `at`) не теряется;
 * - журнал переживает «догоняющую» запись host после другого запуска: строка
 *   одного runId не появляется дважды.
 *
 * Запуск: node --import ./test/setup.mjs --test test/h10-records.test.mjs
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
import { acquireLock } from '../lib/lock.mjs'
import { localSessionDir } from '../lib/store.mjs'
import { readHistory, readLastRun, recordRun } from '../lib/history.mjs'

const PATCH = `# личный патч
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: light
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
}

/** Temp DSH с одним локальным проектом и folder-зеркалом. */
async function makeEnv(prefix, { profile = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), `dsh-h10-${prefix}-`))
  const home = join(root, 'home')
  const projectPath = join(root, 'work', 'alpha')
  const repoDir = join(root, 'mirror')
  await mkdir(home, { recursive: true })
  await mkdir(projectPath, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir,
    deviceId: `device-h10-${prefix}`,
    workspace: { enabled: false },
    autoSync: { ...defaultConfig(home).autoSync, enabled: false },
  }
  config.profile = { enabled: profile, autoApply: false }
  config.projects = { alpha: { path: projectPath, title: 'alpha' } }
  if (profile) {
    const profileDir = join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'cordis.patch.yml'), PATCH, 'utf8')
    await writeFile(join(profileDir, 'package.json'), `${JSON.stringify({ name: 'profile', dsh: { profile: { bundles: [] } } }, null, 2)}\n`, 'utf8')
  }
  await saveConfig(home, config)
  return { root, home, projectPath, repoDir, config }
}

/** Одна локальная сессия: push-путь делает реальную работу, а не пустой такт. */
async function writeSession(home, projectPath) {
  const id = `session-${randomUUID()}`
  const dir = localSessionDir(home, projectPath, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame({ type: 'session', version: 4, id, createdAt: Date.now(), cwd: projectPath, isSeeded: false, delegationDepth: 0 }),
    frame({ type: 'user/message', data: { content: [{ type: 'text', text: 'сессия для H10' }] } }),
  ]))
  return id
}

/** host-часть плагина поверх фейкового ctx (как в M3/M9-тестах). */
async function bootPlugin(home) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { apply } = await import('../index.js')
  const routes = new Map()
  const cleanups = []
  apply({
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => (name === 'sessionPersistence' ? { list: async () => [] } : undefined),
  })
  const call = async (path, payload) => {
    const route = routes.get(path)
    assert.notEqual(route, undefined, `маршрут ${path} зарегистрирован`)
    const response = await route.fetch(new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    call,
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // таймеры уже сняты
        }
      }
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

/** Строки журнала как объекты (без падения на отсутствующем файле). */
async function historyRows(home) {
  try {
    const text = await readFile(join(home, 'dsh-sync', 'history.jsonl'), 'utf8')
    return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

// --- (б) гонка такта -------------------------------------------------------
// Идёт первым: у модуля ещё не закеширован путь к Node с zstd, поэтому окно
// между проверкой лока в host и взятием лока в child достаточно широкое.
test('(б) H10: child встретил занятое зеркало — пропущенный такт не пишет журнал и last-run', async () => {
  const delays = [40, 65, 90]
  let diagnostic = ''
  // Короткое ожидание лока в child: тест должен закончиться за секунды.
  const previousWait = process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
  process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = '1500'
  try {
    for (const delay of delays) {
      const env = await makeEnv('race')
      const boot = await bootPlugin(env.home)
      let lock
      try {
        await writeSession(env.home, env.projectPath)
        const pending = boot.call('/api/dsh-sync/run', { action: 'push' })
        // Захватываем лок ПОСЛЕ быстрой проверки host и ДО взятия лока child.
        await sleep(delay)
        lock = await acquireLock(join(env.home, 'dsh-sync'), 'test:autoTick-holder')
        assert.notEqual(lock, undefined, 'тестовый лок взят')
        const result = await pending
        diagnostic = JSON.stringify({
          mode: result.body?.mode,
          ok: result.body?.ok,
          busy: result.body?.busy,
          message: String(result.body?.message ?? '').slice(0, 120),
        })
        if (result.body?.busy !== true || result.body?.mode !== 'child') {
          // Не попали в окно гонки (host успел увидеть лок до нас) — пробуем снова.
          continue
        }
        // Гонка воспроизведена: child вернул busy, host не должен записать запуск.
        assert.equal((await historyRows(env.home)).length, 0, 'пропущенный такт не добавляет строку в history.jsonl')
        assert.equal(existsSync(join(env.home, 'dsh-sync', 'last-run.json')), false, 'last-run не перезаписан пропуском')
        return
      } finally {
        await lock?.release?.().catch(() => {})
        boot.dispose()
        await rm(env.root, { recursive: true, force: true })
      }
    }
    assert.fail(`гонку «host проверил — child занят» не удалось воспроизвести: ${diagnostic}`)
  } finally {
    if (previousWait === undefined) delete process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS
    else process.env.DSH_SYNC_MIRROR_LOCK_WAIT_MS = previousWait
  }
})

// --- (а) один запуск — одна строка -----------------------------------------
test('(а) H10: один push — ровно одна строка журнала, last-run указывает на неё', async () => {
  const env = await makeEnv('single')
  const boot = await bootPlugin(env.home)
  try {
    await writeSession(env.home, env.projectPath)
    const result = await boot.call('/api/dsh-sync/run', { action: 'push' })
    assert.equal(result.body?.ok, true, `push прошёл: ${result.body?.message}`)

    const rows = await historyRows(env.home)
    assert.equal(rows.length, 1, 'один запуск — одна строка журнала')
    assert.equal(rows[0].action, 'push')
    assert.equal(typeof rows[0].runId, 'string', 'у запуска есть runId')
    assert.equal(rows[0].failures, 0)

    const last = await readLastRun(env.home)
    assert.notEqual(last, undefined, 'last-run записан')
    assert.equal(last.runId, rows[0].runId, 'last-run — тот же запуск, что в журнале')
    assert.equal(last.action, rows[0].action)
    assert.equal(last.at, rows[0].at, 'время запуска совпадает с последней строкой журнала')
    assert.equal(last.failures, 0)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- (г) два разных действия в одном такте ---------------------------------
test('(г) H10: pull и push в одном такте — по строке на действие, без дублей', async () => {
  const env = await makeEnv('tick')
  const boot = await bootPlugin(env.home)
  try {
    await writeSession(env.home, env.projectPath)
    const pull = await boot.call('/api/dsh-sync/run', { action: 'pull' })
    assert.equal(pull.body?.ok, true, `pull прошёл: ${pull.body?.message}`)
    const push = await boot.call('/api/dsh-sync/run', { action: 'push' })
    assert.equal(push.body?.ok, true, `push прошёл: ${push.body?.message}`)

    const rows = await historyRows(env.home)
    assert.equal(rows.length, 2, 'два действия — две строки (разные запуски, не дубль)')
    assert.deepEqual(rows.map((row) => row.action), ['pull', 'push'])
    assert.notEqual(rows[0].runId, rows[1].runId, 'у запусков разные runId')

    const last = await readLastRun(env.home)
    assert.equal(last.action, 'push', 'last-run — последнее действие такта')
    assert.equal(last.runId, rows[1].runId, 'last-run соответствует последней строке журнала')
    assert.equal(last.at, rows[1].at)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- (в) приём + применение профиля ----------------------------------------
test('(в) H10: profile apply не является запуском — журнал и last-run не меняются', async () => {
  const env = await makeEnv('profile', { profile: true })
  const boot = await bootPlugin(env.home)
  try {
    await writeSession(env.home, env.projectPath)
    // 1. Отправка создаёт профильный слой в зеркале.
    const push = await boot.call('/api/dsh-sync/run', { action: 'push' })
    assert.equal(push.body?.ok, true, `push прошёл: ${push.body?.message}`)
    // 2. Локальный профиль изменился — приём построит план «ждёт применения».
    await writeFile(join(env.home, 'profiles', 'desktop', 'cordis.patch.yml'), PATCH.replace('light', 'dark'), 'utf8')
    const pull = await boot.call('/api/dsh-sync/run', { action: 'pull' })
    assert.equal(pull.body?.ok, true, `pull прошёл: ${pull.body?.message}`)
    const before = await historyRows(env.home)
    assert.equal(before.length, 2, 'push и pull — две строки')
    const lastBefore = await readLastRun(env.home)

    // 3. Применяем отложенный профиль: это не запуск синхронизации.
    const applied = await boot.call('/api/dsh-sync/profile/apply', { action: 'apply' })
    assert.equal(applied.body?.ok, true, `профиль применён: ${applied.body?.message} ${JSON.stringify(applied.body?.skipped ?? [])}`)
    assert.ok((applied.body?.applied ?? 0) > 0, 'профиль действительно применён')

    assert.equal((await historyRows(env.home)).length, before.length, 'profile apply не добавил строку журнала')
    const lastAfter = await readLastRun(env.home)
    assert.equal(lastAfter.runId, lastBefore.runId, 'last-run остался от приёма')
    assert.equal(lastAfter.at, lastBefore.at)
  } finally {
    boot.dispose()
    await rm(env.root, { recursive: true, force: true })
  }
})

// --- (д) идемпотентность единой записи -------------------------------------
test('(д) H10: повторная запись того же запуска (runId) обновляет last-run без новой строки', async () => {
  const env = await makeEnv('idem-runid')
  try {
    const home = env.home
    await recordRun(home, { ok: true, action: 'push', mode: 'child', runId: 'run-1', at: '2026-12-02T18:00:00.000Z', message: 'дочерний итог' })
    await recordRun(home, { ok: true, action: 'push', mode: 'child', runId: 'run-1', at: '2026-12-02T18:00:00.040Z', message: 'дочерний итог; привязано' })
    const rows = await historyRows(home)
    assert.equal(rows.length, 1, 'один запуск — одна строка, даже если host дописал результат')
    const last = await readLastRun(home)
    assert.equal(last.message, 'дочерний итог; привязано', 'last-run обновлён')
    assert.equal(last.runId, 'run-1')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('(д) H10: повторная запись с теми же `at`+`action` идемпотентна, разные `at` — новый запуск', async () => {
  const env = await makeEnv('idem-at')
  try {
    const home = env.home
    const at = '2026-12-02T18:10:00.000Z'
    await recordRun(home, { ok: true, action: 'restore', mode: 'host', at, message: 'восстановлено: 1' })
    await recordRun(home, { ok: true, action: 'restore', mode: 'host', at, message: 'восстановлено: 1 (повтор записи)' })
    let rows = await historyRows(home)
    assert.equal(rows.length, 1, 'тот же запуск не дублируется в журнале')
    assert.equal((await readLastRun(home)).message, 'восстановлено: 1 (повтор записи)', 'last-run получает уточнение')

    // Легитимный повторный запуск через минуты — не дубль, а новая строка.
    await recordRun(home, { ok: true, action: 'restore', mode: 'host', at: '2026-12-02T18:12:30.000Z', message: 'восстановлено: 1' })
    rows = await historyRows(home)
    assert.equal(rows.length, 2, 'повторный запуск через минуты сохраняется')
    assert.equal((await readLastRun(home)).at, '2026-12-02T18:12:30.000Z', 'last-run — последний запуск')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('(д) H10: дубль не увеличивает счётчик failures', async () => {
  const env = await makeEnv('idem-failures')
  try {
    const home = env.home
    const at = '2026-12-02T18:20:00.000Z'
    await recordRun(home, { ok: false, action: 'push', mode: 'host', at, message: 'ECONNRESET' })
    assert.equal((await readLastRun(home)).failures, 1, 'первая ошибка — failures 1')
    await recordRun(home, { ok: false, action: 'push', mode: 'host', at, message: 'ECONNRESET (повтор записи)' })
    assert.equal((await readLastRun(home)).failures, 1, 'повторная запись того же запуска не увеличивает счётчик')
    assert.equal((await historyRows(home)).length, 1, 'и не добавляет строку')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('(д) H10: догоняющая запись host после другого запуска не дублирует строку и не откатывает last-run', async () => {
  const env = await makeEnv('idem-race')
  try {
    const home = env.home
    // Запуск A записан child-процессом, затем B (между ними host A ещё не отчитался),
    // затем host дописывает результат A с тем же runId — дубля быть не должно,
    // а last-run должен остаться на более свежем запуске B.
    await recordRun(home, { ok: true, action: 'push', mode: 'child', runId: 'run-a', at: '2026-12-02T18:30:00.000Z', message: 'A' })
    await recordRun(home, { ok: true, action: 'push', mode: 'child', runId: 'run-b', at: '2026-12-02T18:30:05.000Z', message: 'B' })
    await recordRun(home, { ok: true, action: 'push', mode: 'child', runId: 'run-a', at: '2026-12-02T18:30:00.040Z', message: 'A (host)' })
    const rows = await historyRows(home)
    assert.equal(rows.length, 2, 'два запуска — две строки, догоняющая запись не создаёт третью')
    assert.deepEqual(rows.map((row) => row.runId), ['run-a', 'run-b'])
    const last = await readLastRun(home)
    assert.equal(last.runId, 'run-b', 'last-run остаётся на более свежем запуске')
    assert.equal(last.message, 'B')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
