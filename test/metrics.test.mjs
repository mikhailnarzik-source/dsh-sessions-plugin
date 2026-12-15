/**
 * P2: метрики и алерты синхронизации (dsh-sessions 1.1.20).
 *
 * Что проверяем:
 * - lib/metrics.mjs: агрегация history.jsonl + last-run.json за 24 ч/7 д
 *   (ok/ошибки/success rate/среднее/p95/суммы/ошибки по errorKind/последние
 *   ошибки), устойчивость к битым строкам и отсутствию файлов, склейка
 *   last-run без дублей, строка для панели;
 * - алерты: серия ошибок подряд и низкий success rate пишут alerts.json,
 *   повтор в течение 6 ч не дублируется, alerts.enabled=false выключает запись;
 * - host-часть: GET /api/dsh-sync/metrics (только чтение), компактные метрики
 *   в /state и в тексте инструмента sync_status;
 * - панель: build-client не ломается (см. client-build.test.mjs), поля
 *   metrics аддитивны (см. state-cache.test.mjs).
 *
 * Запуск: node --import ./test/setup.mjs --test test/metrics.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import {
  ALERT_ACTIVE_MS,
  ALERT_COOLDOWN_MS,
  alertSettings,
  alertTrigger,
  compactMetrics,
  evaluateAlerts,
  failureStreak,
  isAlertActive,
  metricsLine,
  readAlert,
  readMetrics,
  readRunRows,
} from '../lib/metrics.mjs'

const NOW = Date.now()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** ISO-время относительно NOW: at(-2 * HOUR) — два часа назад. */
function at(offsetMs) {
  return new Date(NOW + offsetMs).toISOString()
}

/** Временный DSH_HOME с пустым dsh-sync. */
async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-metrics-test-'))
  const home = join(root, 'home')
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  return { root, home, cleanup: () => rm(root, { recursive: true, force: true }) }
}

/** Записать history.jsonl: объекты сериализуются, строки — как есть (битые). */
async function writeHistory(home, rows) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const text = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n')
  await writeFile(join(home, 'dsh-sync', 'history.jsonl'), `${text}\n`, 'utf8')
}

async function writeLastRun(home, record) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  await writeFile(join(home, 'dsh-sync', 'last-run.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

async function writeConfig(home, patch) {
  const config = { ...defaultConfig(home), ...patch }
  await saveConfig(home, config)
}

async function readAlertFile(home) {
  const path = join(home, 'dsh-sync', 'alerts.json')
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Запись запуска с одинаковым набором полей по умолчанию. */
function record({ action = 'push', ok = true, offset = -HOUR, durationMs = 1000, ...rest } = {}) {
  return { ok, action, mode: 'child', at: at(offset), durationMs, message: ok ? 'готово' : 'ошибка', ...rest }
}

// --- 1. агрегация -----------------------------------------------------------

test('метрики: окна 24 ч/7 д, суммы, среднее, p95 и последние ошибки', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ action: 'push', offset: -1 * HOUR, durationMs: 1000, conflicts: 2, pushed: 3, ownerAssigned: 1 }),
      record({ action: 'push', offset: -2 * HOUR, durationMs: 3000, pushed: 1 }),
      record({ action: 'pull', ok: false, offset: -3 * HOUR, durationMs: 2000, errorKind: 'network', message: 'fetch failed', conflicts: 1, pull: { imported: 2, updated: 4 } }),
      record({ action: 'sync', offset: -4 * HOUR, durationMs: 5000, push: { pushed: 2 }, pull: { imported: 1 } }),
      record({ action: 'secondary', offset: -1 * HOUR, durationMs: 5000, uploaded: 2 }),
      record({ action: 'push', offset: -30 * HOUR, durationMs: 10000, pushed: 1 }),
      record({ action: 'push', offset: -8 * DAY, durationMs: 7000 }),
    ])
    const metrics = await readMetrics(env.home, { now: NOW })

    const day = metrics.windows['24h']
    assert.equal(day.total, 5, 'в 24 ч: push×2 + pull + sync + secondary')
    assert.equal(day.ok, 4)
    assert.equal(day.errors, 1)
    assert.equal(day.successRate, 80, '4 из 5 = 80 %')
    assert.equal(day.conflicts, 3, 'конфликты суммируются (2 + 1)')
    assert.equal(day.imported, 3, 'imported из pull.* (2 + 1)')
    assert.equal(day.pushed, 6, 'pushed из push.* (3 + 1 + 2)')
    assert.equal(day.updated, 4)
    assert.equal(day.uploaded, 2, 'secondary.uploaded тоже учитывается')
    assert.equal(day.ownerAssigned, 1)
    assert.equal(day.avgDurationMs, 3200, '(1000+3000+2000+5000+5000)/5')
    assert.equal(day.p95DurationMs, 5000, 'p95 ближайшим рангом')
    assert.equal(day.actions.push.total, 2)
    assert.equal(day.actions.pull.errors, 1)
    assert.deepEqual(day.errorKinds, { network: 1 })
    assert.equal(day.lastErrors.length, 1)
    assert.equal(day.lastErrors[0].errorKind, 'network')
    assert.match(day.lastErrors[0].hint, /интернет/)

    const week = metrics.windows['7d']
    assert.equal(week.total, 6, '30 часов назад попадает в 7 д, 8 дней — нет')
    assert.equal(week.ok, 5)
    assert.equal(week.successRate, 83.3)
    assert.equal(week.pushed, 7)
    assert.equal(week.actions.push.total, 3)
    assert.equal(metrics.line, metricsLine(day), 'строка панели — по окну 24 ч')
    assert.match(metrics.line, /^за 24 ч: ok 4, ошибок 1, среднее 3,2 с, конфликтов 3, последняя ошибка/)
  } finally {
    await env.cleanup()
  }
})

test('метрики: битые строки и отсутствие файлов не роняют чтение', async () => {
  const env = await makeHome()
  try {
    const empty = await readMetrics(env.home, { now: NOW })
    assert.equal(empty.history.exists, false)
    assert.equal(empty.history.rows, 0)
    assert.equal(empty.windows['24h'].total, 0)
    assert.equal(empty.windows['24h'].successRate, null)
    assert.equal(empty.line, 'за 24 ч: запусков не было')
    assert.equal(await readAlert(env.home), null)

    await writeHistory(env.home, [
      '{"ok":true,"action":"push","at":"' + at(-HOUR) + '","durationMs":1000}',
      '{битая строка',
      '',
      'null',
      '["массив"]',
      '{"ok":false,"action":"pull","at":"не дата","errorKind":"auth","message":"401"}',
    ])
    const rows = await readRunRows(env.home)
    assert.equal(rows.badLines, 3, 'битый JSON, null и массив считаются битыми строками')
    assert.equal(rows.rows.length, 2, 'валидные объекты читаются, даже с плохим at')
    const metrics = await readMetrics(env.home, { now: NOW })
    assert.equal(metrics.windows['24h'].total, 1, 'запись без корректного at в окно не попадает')
    assert.equal(metrics.history.badLines, 3)
    assert.equal(metrics.ok, true)
  } finally {
    await env.cleanup()
  }
})

test('метрики: last-run склеивается с журналом, дубль того же запуска не считается', async () => {
  const env = await makeHome()
  try {
    const old = record({ action: 'push', offset: -2 * HOUR, runId: 'run-old' })
    await writeHistory(env.home, [old])
    const last = record({ action: 'pull', ok: false, offset: -5 * MINUTE, runId: 'run-new', errorKind: 'auth', message: '401 токен', ownerAssigned: 1 })
    await writeLastRun(env.home, last)
    const merged = await readMetrics(env.home, { now: NOW })
    assert.equal(merged.windows['24h'].total, 2, 'last-run добавлен к журналу')
    assert.equal(merged.windows['24h'].errors, 1)
    assert.equal(merged.windows['24h'].ownerAssigned, 1, 'ownerAssigned из last-run учитывается')
    assert.equal(merged.lastRun.action, 'pull')
    assert.equal(merged.lastRun.ok, false)
    assert.equal(merged.streak.count, 1)

    // Тот же запуск уже есть в журнале — второй раз не считаем, но поля
    // last-run, которых нет в журнале (ownerAssigned), переносятся.
    await writeHistory(env.home, [old, { ...last, ownerAssigned: undefined }])
    const deduped = await readMetrics(env.home, { now: NOW })
    assert.equal(deduped.windows['24h'].total, 2, 'дубль runId не увеличивает total')
    assert.equal(deduped.windows['24h'].ownerAssigned, 1, 'ownerAssigned добирается из last-run')
  } finally {
    await env.cleanup()
  }
})

test('метрики: серия ошибок подряд обрывается успехом', async () => {
  const rows = [
    record({ ok: false, offset: -3 * HOUR }),
    record({ ok: false, offset: -2 * HOUR }),
    record({ ok: true, offset: -1 * HOUR }),
    record({ ok: false, offset: -30 * MINUTE }),
  ]
  const streak = failureStreak(rows)
  assert.equal(streak.count, 1, 'последняя запись — ошибка, до неё успех')
  assert.equal(streak.at, rows[3].at)
  const two = failureStreak(rows.slice(0, 2))
  assert.equal(two.count, 2, 'две ошибки в конце — серия 2')
  assert.equal(failureStreak([record({ ok: false, offset: -HOUR }), record({ ok: false, offset: -2 * HOUR })]).count, 2)
  assert.equal(failureStreak([record({ ok: true, offset: -HOUR })]), null)
})

// --- 2. алерты --------------------------------------------------------------

test('алерты: две ошибки подряд пишут alerts.json с errorKind, message и hint', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ action: 'push', ok: false, offset: -2 * HOUR, errorKind: 'network', message: 'fetch failed' }),
      record({ action: 'pull', ok: false, offset: -HOUR, errorKind: 'auth', message: 'HTTP 401' }),
    ])
    const result = await evaluateAlerts(env.home, { now: NOW })
    assert.equal(result.written, true)
    assert.equal(result.trigger.reason, 'errorStreak')
    assert.equal(result.alert.errorKind, 'auth', 'вид последней ошибки')
    assert.match(result.alert.message, /ошибок подряд: 2/)
    assert.match(result.alert.hint, /логин/)
    const saved = await readAlertFile(env.home)
    assert.ok(saved, 'alerts.json записан')
    assert.equal(saved.at, new Date(NOW).toISOString())
    assert.equal(saved.reason, 'errorStreak')
    assert.equal(saved.errorKind, 'auth')
    assert.match(saved.message, /ошибок подряд: 2/)
    assert.equal(typeof saved.hint, 'string')
    assert.equal(saved.version, 1)
    assert.equal((await readAlert(env.home)).errorKind, 'auth')
  } finally {
    await env.cleanup()
  }
})

test('алерты: повтор в течение 6 ч не дублируется, после cooldown — перезапись', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ ok: false, offset: -2 * HOUR, errorKind: 'network', message: 'таймаут' }),
      record({ ok: false, offset: -HOUR, errorKind: 'network', message: 'таймаут' }),
    ])
    const first = await evaluateAlerts(env.home, { now: NOW })
    assert.equal(first.written, true)
    const firstText = await readFile(join(env.home, 'dsh-sync', 'alerts.json'), 'utf8')

    const second = await evaluateAlerts(env.home, { now: NOW + 1 * MINUTE })
    assert.equal(second.written, false, 'в течение 6 ч повторно не пишем')
    assert.equal(second.throttled, true)
    const secondText = await readFile(join(env.home, 'dsh-sync', 'alerts.json'), 'utf8')
    assert.equal(secondText, firstText, 'файл не изменился')
    assert.equal(second.alert.at, new Date(NOW).toISOString())

    const later = await evaluateAlerts(env.home, { now: NOW + ALERT_COOLDOWN_MS + MINUTE })
    assert.equal(later.written, true, 'после 6 ч алерт обновляется (условие держится)')
    const saved = await readAlertFile(env.home)
    assert.equal(saved.at, new Date(NOW + ALERT_COOLDOWN_MS + MINUTE).toISOString())
  } finally {
    await env.cleanup()
  }
})

test('алерты: alerts.enabled=false не пишет alerts.json', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ ok: false, offset: -2 * HOUR, errorKind: 'network' }),
      record({ ok: false, offset: -HOUR, errorKind: 'network' }),
    ])
    const config = { ...defaultConfig(env.home), alerts: { enabled: false, errorStreak: 2 } }
    const result = await evaluateAlerts(env.home, { now: NOW, config })
    assert.equal(result.written, false)
    assert.equal(result.disabled, true)
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'alerts.json')), false)
    assert.equal(alertSettings(config).enabled, false)
    assert.equal(alertSettings({}).enabled, true, 'старый конфиг без alerts — включено')
    assert.equal(alertSettings({ alerts: { errorStreak: 5 } }).errorStreak, 5)
  } finally {
    await env.cleanup()
  }
})

test('алерты: низкий success rate без серии ошибок тоже срабатывает', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ ok: false, offset: -3 * HOUR, errorKind: 'network', message: 'сеть' }),
      record({ ok: false, offset: -2 * HOUR, errorKind: 'guard', message: 'guarded' }),
      record({ ok: false, offset: -HOUR, errorKind: 'network', message: 'сеть' }),
      record({ ok: true, offset: -30 * MINUTE }),
    ])
    const metrics = await readMetrics(env.home, { now: NOW })
    assert.equal(metrics.streak, null, 'серии в конце нет — последний запуск успешный')
    const trigger = alertTrigger(metrics, alertSettings({}))
    assert.equal(trigger.triggered, true)
    assert.equal(trigger.reason, 'successRate')
    assert.equal(trigger.successRate, 25)
    const result = await evaluateAlerts(env.home, { now: NOW })
    assert.equal(result.written, true)
    assert.equal(result.alert.reason, 'successRate')
    assert.match(result.alert.message, /success rate за 24 ч: 25%/)
  } finally {
    await env.cleanup()
  }
})

test('алерты: один сбой из малого числа запусков не поднимает success rate-алерт', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [record({ ok: true, offset: -2 * HOUR }), record({ ok: false, offset: -HOUR })])
    const metrics = await readMetrics(env.home, { now: NOW })
    assert.equal(metrics.streak.count, 1)
    const trigger = alertTrigger(metrics, { enabled: true, errorStreak: 2 })
    assert.equal(trigger.triggered, false, '2 запуска — мало для правила success rate')
  } finally {
    await env.cleanup()
  }
})

test('алерты: успешный прогон снимает устаревший алерт об ошибках', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ ok: false, offset: -2 * HOUR, errorKind: 'network', message: 'fetch failed' }),
      record({ ok: false, offset: -HOUR, errorKind: 'network', message: 'fetch failed' }),
    ])
    const raised = await evaluateAlerts(env.home, { now: NOW })
    assert.equal(raised.written, true)
    assert.ok(await readAlertFile(env.home), 'алерт записан после серии ошибок')

    await writeHistory(env.home, [
      record({ ok: false, offset: -2 * HOUR, errorKind: 'network', message: 'fetch failed' }),
      record({ ok: false, offset: -HOUR, errorKind: 'network', message: 'fetch failed' }),
      ...Array.from({ length: 10 }, (_, index) => record({ ok: true, offset: -(index + 1) * MINUTE })),
    ])
    const recovered = await evaluateAlerts(env.home, { now: NOW })
    assert.equal(recovered.written, false)
    assert.equal(recovered.cleared, true, 'прежний алерт снят после успеха')
    assert.equal(recovered.alert, null)
    assert.equal(await readAlertFile(env.home), undefined, 'alerts.json удалён')

    const metrics = await readMetrics(env.home, { now: NOW })
    const compact = compactMetrics(metrics, { now: NOW, alert: await readAlert(env.home), config: {} })
    assert.equal(compact.alert, null, 'панель больше не показывает старую ошибку')
    assert.equal(compact.pendingAlert, null, 'серия ошибок оборвана успехом')
  } finally {
    await env.cleanup()
  }
})

test('алерты: старый алерт не считается актуальным для предупреждения', () => {
  const fresh = { at: new Date(NOW - HOUR).toISOString(), message: 'ошибка' }
  const old = { at: new Date(NOW - ALERT_ACTIVE_MS - MINUTE).toISOString(), message: 'ошибка' }
  assert.equal(isAlertActive(fresh, NOW), true)
  assert.equal(isAlertActive(old, NOW), false)
  assert.equal(isAlertActive(null, NOW), false)
})

// --- 3. компактная строка для панели ---------------------------------------

test('compactMetrics: строка, последняя ошибка и текущий алерт', async () => {
  const env = await makeHome()
  try {
    await writeHistory(env.home, [
      record({ action: 'push', offset: -2 * HOUR, durationMs: 2000, conflicts: 1, pushed: 2 }),
      record({ action: 'pull', ok: false, offset: -HOUR, durationMs: 1000, errorKind: 'auth', message: 'HTTP 403', conflicts: 1 }),
    ])
    const metrics = await readMetrics(env.home, { now: NOW })
    const compact = compactMetrics(metrics, { config: {}, alert: null })
    assert.equal(compact.window, '24h')
    assert.equal(compact.total, 2)
    assert.equal(compact.ok, 1)
    assert.equal(compact.errors, 1)
    assert.equal(compact.conflicts, 2)
    assert.equal(compact.lastError.errorKind, 'auth')
    assert.match(compact.line, /^за 24 ч:/)
    assert.equal(compact.alert, null)
    assert.equal(compact.pendingAlert, null, '2 запуска мало и для правила success rate')

    // 2 ошибки подряд: pendingAlert (файла ещё нет) виден панели.
    const env2 = await makeHome()
    try {
      await writeHistory(env2.home, [
        record({ ok: false, offset: -2 * HOUR, errorKind: 'network' }),
        record({ ok: false, offset: -HOUR, errorKind: 'network' }),
      ])
      const pending = compactMetrics(await readMetrics(env2.home, { now: NOW }), { config: {}, alert: null })
      assert.equal(pending.pendingAlert.reason, 'errorStreak')
      const evaluated = await evaluateAlerts(env2.home, { now: NOW })
      assert.equal(evaluated.written, true)
      const withAlert = compactMetrics(await readMetrics(env2.home, { now: NOW }), {
        config: {},
        alert: await readAlert(env2.home),
      })
      assert.equal(withAlert.pendingAlert, null, 'после записи pending не дублируется')
      assert.equal(withAlert.alert.errorKind, 'network')
      // Выключенные алерты скрывают предупреждение, но метрики остаются.
      const disabled = compactMetrics(await readMetrics(env2.home, { now: NOW }), {
        config: { alerts: { enabled: false } },
        alert: await readAlert(env2.home),
      })
      assert.equal(disabled.alert, null)
      assert.equal(disabled.pendingAlert, null)
      assert.match(disabled.line, /^за 24 ч:/)
    } finally {
      await env2.cleanup()
    }
  } finally {
    await env.cleanup()
  }
})

// --- 4. host-часть: маршрут, /state, sync_status ----------------------------

/** Ответ, как у fetch: обновление не должно ходить в сеть из тестов. */
function offlineFetch() {
  return async () => ({ ok: false, status: 404, text: async () => '', json: async () => ({}) })
}

/**
 * Поднять host-часть с временным DSH_HOME: маршруты, инструменты, ctx-effect.
 * Метрики-фикстура — две ошибки подряд, чтобы алерт был виден панели.
 */
async function bootHost({ home }) {
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = home
  globalThis.fetch = offlineFetch()
  const module = await import('../index.js')
  const routes = new Map()
  const tools = new Map()
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: (definition) => tools.set(definition.name, definition) },
    get: () => undefined,
  }
  module.apply(ctx)
  module.invalidateSessionStates()
  const call = async (path, { method = 'POST', payload } = {}) => {
    const route = routes.get(path)
    assert.ok(route, `маршрут ${path} зарегистрирован`)
    const init = { method, headers: { 'content-type': 'application/json' } }
    if (method !== 'GET') init.body = JSON.stringify(payload ?? {})
    const response = await route.fetch(new Request(`http://local${path}`, init))
    return { status: response.status, body: await response.json() }
  }
  return {
    module,
    routes,
    tools,
    call,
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
      globalThis.fetch = previousFetch
    },
  }
}

async function makeHostEnv() {
  const env = await makeHome()
  const config = defaultConfig(env.home)
  config.backend = 'folder'
  config.repoDir = join(env.root, 'mirror')
  config.projects = {}
  config.profile = { enabled: false }
  config.workspace = { enabled: false }
  config.autoSync = { enabled: false, version: 2 }
  await saveConfig(env.home, config)
  await writeHistory(env.home, [
    record({ action: 'push', offset: -3 * HOUR, durationMs: 2000, conflicts: 1, pushed: 2 }),
    record({ action: 'pull', ok: false, offset: -2 * HOUR, durationMs: 1000, errorKind: 'auth', message: 'HTTP 401' }),
    record({ action: 'push', ok: false, offset: -HOUR, durationMs: 1500, errorKind: 'auth', message: 'HTTP 401' }),
  ])
  return env
}

test('GET /api/dsh-sync/metrics: read-only ответ с окнами, строкой и алертом', async () => {
  const env = await makeHostEnv()
  const host = await bootHost({ home: env.home })
  try {
    // До записи алерта маршрут только читает: файл не создаётся.
    const before = await host.call('/api/dsh-sync/metrics', { method: 'GET' })
    assert.equal(before.status, 200)
    assert.equal(before.body.ok, true)
    assert.equal(before.body.windows['24h'].total, 3)
    assert.equal(before.body.windows['7d'].total, 3)
    assert.equal(before.body.windows['24h'].errors, 2)
    assert.match(before.body.line, /^за 24 ч:/)
    assert.equal(before.body.alert, null)
    assert.equal(existsSync(join(env.home, 'dsh-sync', 'alerts.json')), false, 'GET не пишет alerts.json')
    assert.equal(before.body.history.rows, 3)

    // Алерт записывает host после прогона (evaluateAlerts) — маршрут его видит.
    const alertWritten = await evaluateAlerts(env.home)
    assert.equal(alertWritten.written, true, '2 ошибки подряд — алерт записан')
    const after = await host.call('/api/dsh-sync/metrics', { method: 'GET' })
    assert.equal(after.body.alert.errorKind, 'auth')
    assert.match(after.body.compact.line, /^за 24 ч:/)
    assert.equal(after.body.compact.alert.errorKind, 'auth')
  } finally {
    host.dispose()
    await env.cleanup()
  }
})

test('/state: компактные метрики и предупреждение об алерте; sync_status их печатает', async () => {
  const env = await makeHostEnv()
  const host = await bootHost({ home: env.home })
  try {
    await evaluateAlerts(env.home, { config: { alerts: { enabled: true } } })
    // Снапшот /state собирается заново после записи alerts.json (подпись файла).
    const state = await host.call('/api/dsh-sync/state')
    assert.equal(state.status, 200)
    assert.ok(state.body.metrics, 'поле metrics в /state')
    assert.equal(state.body.metrics.window, '24h')
    assert.equal(state.body.metrics.total, 3)
    assert.equal(state.body.metrics.errors, 2)
    assert.equal(state.body.metrics.alert.errorKind, 'auth')
    assert.match(state.body.metrics.line, /^за 24 ч:/)
    assert.equal(state.body.metrics.lastError.errorKind, 'auth')

    const statusTool = host.tools.get('sync_status')
    assert.ok(statusTool, 'инструмент sync_status зарегистрирован')
    const text = await statusTool.execute()
    assert.match(text, /метрики: за 24 ч:/)
    assert.match(text, /ВНИМАНИЕ: .*ошибок подряд/)
  } finally {
    host.dispose()
    await env.cleanup()
  }
})

test('/state: компактные метрики и предупреждение об алерте; sync_status их печатает', async () => {
  const env = await makeHostEnv()
  const host = await bootHost({ home: env.home })
  try {
    await evaluateAlerts(env.home, { config: { alerts: { enabled: true } } })
    // Снапшот /state собирается заново после записи alerts.json (подпись файла).
    const state = await host.call('/api/dsh-sync/state')
    assert.equal(state.status, 200)
    assert.ok(state.body.metrics, 'поле metrics в /state')
    assert.equal(state.body.metrics.window, '24h')
    assert.equal(state.body.metrics.total, 3)
    assert.equal(state.body.metrics.errors, 2)
    assert.equal(state.body.metrics.alert.errorKind, 'auth')
    assert.match(state.body.metrics.line, /^за 24 ч:/)
    assert.equal(state.body.metrics.lastError.errorKind, 'auth')

    const statusTool = host.tools.get('sync_status')
    assert.ok(statusTool, 'инструмент sync_status зарегистрирован')
    const text = await statusTool.execute()
    assert.match(text, /метрики: за 24 ч:/)
    assert.match(text, /ВНИМАНИЕ: .*ошибок подряд/)
  } finally {
    host.dispose()
    await env.cleanup()
  }
})
