/**
 * HTTP-хелперы host-маршрутов (fetch, без React).
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 *
 * У каждого запроса есть таймаут и AbortSignal: панель не должна навсегда
 * зависнуть на «Выполняется…», если host-часть не ответила. Ручные действия
 * (run/plan) ждут долго — хост ограничивает child 600 с; лёгкие чтения
 * (/state, /sessions) отвечают за секунды и не должны держать UI.
 */
export const TIMEOUT_DEFAULT_MS = 30_000
/** Лёгкие чтения состояния: короткий таймаут, чтобы панель не висела. */
export const TIMEOUT_STATE_MS = 15_000
/** Ручной обмен: хост ждёт child до 600 с, столько же ждёт клиент. */
export const TIMEOUT_RUN_MS = 600_000

/** Ошибка отмены/таймаута с кодом: UI различает их и не зовёт это «сбоем». */
function requestAborted(message, code) {
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = code
  return error
}

/**
 * Объединить внешний AbortSignal (кнопка «Отменить») с таймаутом.
 * @returns {{ signal, cleanUp, timedOut }} — timedOut() после abort говорит,
 *          что причина — таймаут, а не пользователь.
 */
function abortScope(timeoutMs, external) {
  const controller = new AbortController()
  let timedOut = false
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    : undefined
  const forward = () => controller.abort()
  if (external !== undefined && external !== null) {
    if (external.aborted === true) controller.abort()
    else if (typeof external.addEventListener === 'function') external.addEventListener('abort', forward, { once: true })
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanUp: () => {
      if (timer !== undefined) clearTimeout(timer)
      if (external !== undefined && external !== null && typeof external.removeEventListener === 'function') {
        external.removeEventListener('abort', forward)
      }
    },
  }
}

const statusText = (path) => String(path ?? '')

function httpError(path, response, text) {
  const error = new Error(`${response.status} ${path}${text ? `: ${text.slice(0, 200)}` : ''}`)
  error.status = response.status
  return error
}

function parseJson(path, response, text) {
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error(`ответ без JSON: ${text.slice(0, 200)}`)
    error.status = response.status
    throw error
  }
}

/** Общий запрос: таймаут, внешняя отмена, разбор ошибок и JSON. */
async function request(path, init, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : TIMEOUT_DEFAULT_MS
  const scope = abortScope(timeoutMs, options.signal)
  try {
    if (scope.signal.aborted) {
      throw requestAborted(`ожидание остановлено: ${statusText(path)}`, 'request/cancelled')
    }
    let response
    try {
      response = await fetch(path, { ...init, signal: scope.signal })
    } catch (error) {
      if (scope.timedOut()) {
        throw requestAborted(`сервер не ответил за ${Math.round(timeoutMs / 1000)} с: ${statusText(path)}`, 'request/timeout')
      }
      if (error?.name === 'AbortError' || error?.code === 'request/cancelled') {
        throw requestAborted(`ожидание остановлено: ${statusText(path)}`, 'request/cancelled')
      }
      throw error
    }
    const text = await response.text().catch(() => '')
    if (!response.ok) throw httpError(path, response, text)
    return parseJson(path, response, text)
  } finally {
    scope.cleanUp()
  }
}

/**
 * POST-маршрут.
 * @param {string} path
 * @param {object} payload
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 */
export async function post(path, payload, options = {}) {
  return request(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  }, options)
}

/** GET-маршрут (онбординг): только чтение, без тела запроса. */
export async function get(path, options = {}) {
  return request(path, { method: 'GET', credentials: 'same-origin' }, options)
}

export function explain(error) {
  const message = String(error?.message ?? error)
  if (error?.status === 404) {
    return `${message}. Host-часть плагина не загрузилась — полностью закройте DSH (включая значок в трее) и запустите снова, обновления страницы недостаточно.`
  }
  if (error?.code === 'request/timeout') {
    return `${message}. Действие могло завершиться на сервере — обновите состояние панели, прежде чем повторять.`
  }
  if (error?.code === 'request/cancelled') {
    return message
  }
  return message
}
