/**
 * Машина состояний автоматической синхронизации и экспоненциальный backoff.
 *
 * Проверяем:
 * - лестницу пауз 60 с → 2 → 5 → 15 мин, кап 15 мин и jitter ±10 %
 *   (детерминированно — `random` подменяется);
 * - сброс лестницы успехом: после ошибки следующая ошибка снова 60 с;
 * - busy lock не считается ошибкой: счётчик и пауза не меняются;
 * - снимок для /state: retryInMs, nextAt, lastError;
 * - /state отдаёт automation.state: paused при выключенной автосинхронизации,
 *   idle без ошибок, и не ломает формат остальных полей.
 *
 * Запуск: node --import ./test/setup.mjs --test test/backoff.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import {
  BACKOFF_CAP_MS,
  BACKOFF_STEPS_MS,
  backoffDelay,
  backoffSnapshot,
  emptyBackoff,
  registerBackoffBusy,
  registerBackoffFailure,
  registerBackoffSuccess,
} from '../lib/backoff.mjs'

// `random`, при котором jitter не меняет базовую паузу.
const mid = () => 0.5

test('backoff: лестница 60 с → 2 → 5 → 15 мин и кап на 15 мин', () => {
  assert.deepEqual([...BACKOFF_STEPS_MS], [60_000, 120_000, 300_000, 900_000])
  assert.equal(backoffDelay(1, mid), 60_000)
  assert.equal(backoffDelay(2, mid), 120_000)
  assert.equal(backoffDelay(3, mid), 300_000)
  assert.equal(backoffDelay(4, mid), 900_000)
  // Дальше — только кап, без роста.
  for (const attempt of [5, 6, 10, 100]) {
    assert.equal(backoffDelay(attempt, mid), BACKOFF_CAP_MS, `попытка ${attempt} не выше капа`)
  }
  assert.equal(BACKOFF_CAP_MS, 900_000)
})

test('backoff: jitter ±10 % и пауза не превышает кап', () => {
  assert.equal(backoffDelay(1, () => 0), 54_000, 'минимум jitter — 54 с')
  assert.equal(backoffDelay(1, () => 1), 66_000, 'максимум jitter — 66 с')
  assert.ok(backoffDelay(1, () => 0.25) >= 54_000 && backoffDelay(1, () => 0.25) <= 66_000)
  // На последней ступени кап сильнее jitter: 900 000 * 1.1 ограничено 900 000.
  assert.equal(backoffDelay(9, () => 1), BACKOFF_CAP_MS)
  assert.ok(backoffDelay(9, () => 0) < BACKOFF_CAP_MS)
})

test('backoff: ошибка планирует повтор и копит счётчик', () => {
  const now = 1_000_000
  const first = registerBackoffFailure(emptyBackoff(), { message: 'fetch failed', now, random: mid })
  assert.equal(first.attempts, 1)
  assert.equal(first.delayMs, 60_000)
  assert.equal(first.nextAt, now + 60_000)
  assert.equal(first.lastError, 'fetch failed')
  assert.equal(first.since, now)

  const second = registerBackoffFailure(first, { message: 'fetch failed', now: now + 60_000, random: mid })
  assert.equal(second.attempts, 2)
  assert.equal(second.delayMs, 120_000, 'вторая ошибка — 2 мин')
  assert.equal(second.since, now, 'начало серии ошибок сохраняется')

  const fifth = registerBackoffFailure(second, { now: now + 180_000, random: mid })
  assert.equal(fifth.delayMs, 300_000)
  const sixth = registerBackoffFailure(fifth, { now: now + 480_000, random: mid })
  assert.equal(sixth.delayMs, BACKOFF_CAP_MS, 'четвёртая ступень — кап')
})

test('backoff: успех сбрасывает лестницу, следующая ошибка снова 60 с', () => {
  let state = emptyBackoff()
  for (let index = 0; index < 4; index += 1) {
    state = registerBackoffFailure(state, { message: 'network', now: 1000 + index, random: mid })
  }
  assert.equal(state.delayMs, BACKOFF_CAP_MS)
  state = registerBackoffSuccess()
  assert.deepEqual(state, emptyBackoff(), 'успех полностью сбрасывает паузу')
  const afterReset = registerBackoffFailure(state, { message: 'again', now: 5000, random: mid })
  assert.equal(afterReset.attempts, 1)
  assert.equal(afterReset.delayMs, 60_000, 'после успеха пауза снова минимальная')
})

test('busy lock не ошибка: пауза и счётчик не растут', () => {
  const scheduled = registerBackoffFailure(emptyBackoff(), { message: 'network', now: 10_000, random: mid })
  const busy = registerBackoffBusy(scheduled, { now: 20_000 })
  assert.equal(busy.attempts, scheduled.attempts, 'счётчик ошибок не изменился')
  assert.equal(busy.delayMs, scheduled.delayMs, 'пауза не изменилась')
  assert.equal(busy.nextAt, scheduled.nextAt, 'время повтора не сдвинулось')
  assert.equal(busy.lastBusyAt, 20_000, 'время пропущенного такта запомнено')
  // Свежее состояние без ошибок: busy его не «портит».
  const idle = registerBackoffBusy(emptyBackoff(), { now: 30_000 })
  assert.equal(idle.attempts, 0)
  assert.equal(idle.nextAt, 0)
})

test('снимок backoff для /state: остаток паузы и nextAt', () => {
  const failed = registerBackoffFailure(emptyBackoff(), { message: 'timeout', now: 100_000, random: mid })
  const snapshot = backoffSnapshot(failed, { now: 130_000 })
  assert.equal(snapshot.attempts, 1)
  assert.equal(snapshot.delayMs, 60_000)
  assert.equal(snapshot.nextAt, 160_000)
  assert.equal(snapshot.retryInMs, 30_000, 'осталось 30 с')
  assert.equal(snapshot.lastError, 'timeout')
  // Время повтора прошло — ждать нечего.
  assert.equal(backoffSnapshot(failed, { now: 200_000 }).retryInMs, 0)
  // Пустое состояние: nextAt null, остаток 0.
  const empty = backoffSnapshot(emptyBackoff(), { now: 1 })
  assert.equal(empty.nextAt, null)
  assert.equal(empty.retryInMs, 0)
  assert.equal(empty.attempts, 0)
})

// --- /state: состояние автоматизации видно панели --------------------------

/** Временный DSH_HOME с настройками; плагин загружается в текущем процессе. */
async function bootState({ autoSync }) {
  const { apply } = await import('../index.js')
  const root = await mkdtemp(join(tmpdir(), 'dsh-backoff-state-'))
  const home = join(root, 'home')
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    repoDir: join(root, 'mirror'),
    deviceId: 'device-backoff',
    profile: { enabled: false },
    workspace: { enabled: false },
    autoSync,
  }
  config.projects = { alpha: { path: join(root, 'alpha'), title: 'alpha' } }
  await mkdir(join(root, 'alpha'), { recursive: true })
  await saveConfig(home, config)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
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
  const call = async (path, payload) => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    home,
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
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('/state: automation.state = paused при выключенной автосинхронизации', async () => {
  const boot = await bootState({ autoSync: { enabled: false, version: 2 } })
  try {
    const state = await boot.call('/api/dsh-sync/state')
    assert.equal(state.status, 200)
    assert.equal(state.body.automation.state, 'paused', 'выключенная автосинхронизация — paused')
    assert.equal(typeof state.body.automation.backoff, 'object', 'снимок backoff пришёл')
    assert.equal(state.body.automation.backoff.nextAt, null, 'повтора нет')
  } finally {
    await boot.dispose()
  }
})

test('/state: automation.state = idle без ошибок и формат backoff для панели', async () => {
  const boot = await bootState({ autoSync: { enabled: true, version: 2 } })
  try {
    const state = await boot.call('/api/dsh-sync/state')
    assert.equal(state.status, 200)
    assert.equal(state.body.automation.state, 'idle', 'ошибок нет — idle')
    for (const key of ['attempts', 'delayMs', 'nextAt', 'retryInMs', 'lastError']) {
      assert.ok(key in state.body.automation.backoff, `в снимке backoff есть ${key}`)
    }
    assert.equal(state.body.automation.backoff.attempts, 0)
  } finally {
    await boot.dispose()
  }
})

test('снимок /state не меняет остальные поля automation (совместимость)', async () => {
  const boot = await bootState({ autoSync: { enabled: true, version: 2 } })
  try {
    const state = await boot.call('/api/dsh-sync/state')
    for (const key of ['enabled', 'running', 'lastPullAt', 'lastPushAt', 'lastError', 'settings']) {
      assert.ok(key in state.body.automation, `поле automation.${key} осталось`)
    }
    // У выключенного режима поле enabled по-прежнему означает «host-часть
    // запущена», а не настройку: настройка — state paused.
    assert.equal(typeof state.body.automation.enabled, 'boolean')
  } finally {
    await boot.dispose()
  }
})
