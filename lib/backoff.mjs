/**
 * Отложенные повторы автоматической синхронизации: экспоненциальный backoff.
 *
 * Ошибка pull/push не должна «долбить» недоступное зеркало каждую минуту:
 * пауза растёт 60 с → 2 мин → 5 мин → 15 мин и дальше остаётся на 15 минутах.
 * К каждой паузе добавляется jitter ±10 %, чтобы несколько устройств не
 * повторяли попытку строго одновременно (и не создавали общий всплеск).
 *
 * Busy lock — не ошибка: другой процесс просто пишет в зеркало, такт
 * пропускается, счётчик ошибок и пауза не меняются.
 *
 * Модуль чистый (без файлов и таймеров): тесты проверяют рост, кап, сброс и
 * jitter детерминированно — `random` подменяется.
 */

/** Базовая лестница пауз: 60 с → 2 мин → 5 мин → 15 мин. */
export const BACKOFF_STEPS_MS = Object.freeze([60_000, 120_000, 300_000, 900_000])

/** Потолок паузы: 15 минут. */
export const BACKOFF_CAP_MS = 900_000

/** Пустое состояние: ошибок нет, повторов нет. */
export function emptyBackoff() {
  return { attempts: 0, delayMs: 0, nextAt: 0, lastError: '', since: 0 }
}

/**
 * Задержка следующего повтора для 1-based номера попытки.
 *
 * `random` возвращает [0, 1); 0.5 — ровно базовая пауза. Итог ограничен
 * `BACKOFF_CAP_MS`, поэтому кап не превышается даже с jitter.
 *
 * @param {number} attempt номер неудачной попытки (1 — первая ошибка)
 * @param {() => number} [random]
 * @returns {number} пауза в миллисекундах
 */
export function backoffDelay(attempt, random = Math.random) {
  const step = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1
  const index = Math.min(step - 1, BACKOFF_STEPS_MS.length - 1)
  const base = BACKOFF_STEPS_MS[index]
  const randomValue = typeof random === 'function' ? Number(random()) : 0.5
  // jitter ±10 %: при random=0.5 пауза равна базовой.
  const jittered = base * (0.9 + Math.min(1, Math.max(0, randomValue)) * 0.2)
  return Math.min(BACKOFF_CAP_MS, Math.round(jittered))
}

/**
 * Зарегистрировать ошибку: увеличить счётчик и запланировать повтор.
 *
 * @param {{attempts:number,delayMs:number,nextAt:number,lastError:string,since:number}} state
 * @param {{message?:string, now?:number, random?:() => number}} [options]
 * @returns новое состояние (вход не мутируется)
 */
export function registerBackoffFailure(state, options = {}) {
  const previous = state ?? emptyBackoff()
  const attempts = Math.max(0, Number(previous.attempts ?? 0) || 0) + 1
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const delayMs = backoffDelay(attempts, options.random)
  const message = typeof options.message === 'string' ? options.message : String(options.message ?? '')
  return {
    attempts,
    delayMs,
    nextAt: now + delayMs,
    lastError: message.slice(0, 500),
    since: Number(previous.since ?? 0) > 0 ? previous.since : now,
  }
}

/** Успешный запуск сбрасывает лестницу: следующая ошибка снова 60 с. */
export function registerBackoffSuccess() {
  return emptyBackoff()
}

/**
 * Busy lock — не ошибка. Пауза и счётчик не меняются, запоминаем только время
 * пропущенного такта (для панели).
 */
export function registerBackoffBusy(state, { now } = {}) {
  const previous = state ?? emptyBackoff()
  return { ...previous, lastBusyAt: typeof now === 'number' ? now : Date.now() }
}

/** Снимок для /state и панели: пауза, время повтора и остаток. */
export function backoffSnapshot(state, { now } = {}) {
  const current = state ?? emptyBackoff()
  const timestamp = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const nextAt = Number(current.nextAt ?? 0) || 0
  return {
    attempts: Math.max(0, Number(current.attempts ?? 0) || 0),
    delayMs: Math.max(0, Number(current.delayMs ?? 0) || 0),
    nextAt: nextAt > 0 ? nextAt : null,
    retryInMs: nextAt > 0 ? Math.max(0, nextAt - timestamp) : 0,
    lastError: typeof current.lastError === 'string' ? current.lastError : '',
    lastBusyAt: Number(current.lastBusyAt ?? 0) || null,
  }
}
