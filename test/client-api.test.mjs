/**
 * Клиентские запросы к host-части: таймауты и отмена (P1 аудита).
 *
 * Проверяем чистый HTTP-слой src/client/api.mjs (тот же код попадает в
 * client.js): запрос не висит вечно, таймаут и отмена различаются по коду,
 * обычные ответы и HTTP-ошибки работают как раньше.
 *
 * Запуск: node --import ./test/setup.mjs --test test/client-api.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { explain, get, post, TIMEOUT_RUN_MS, TIMEOUT_STATE_MS } from '../src/client/api.mjs'

/** Ответ fetch с JSON-телом. */
function responseLike({ status = 200, body = '{}' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }
}

test('api: таймауты — короткий для /state, долгий для ручного обмена', () => {
  assert.equal(TIMEOUT_STATE_MS, 15_000)
  assert.equal(TIMEOUT_RUN_MS, 600_000)
  assert.ok(TIMEOUT_STATE_MS < TIMEOUT_RUN_MS)
})

test('api: POST отдаёт JSON и передаёт метод/заголовки', async () => {
  const previous = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return responseLike({ body: JSON.stringify({ ok: true, answer: 42 }) })
  }
  try {
    const result = await post('/api/dsh-sync/state', { a: 1 })
    assert.deepEqual(result, { ok: true, answer: 42 })
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers['content-type'], 'application/json')
    assert.equal(calls[0].init.body, JSON.stringify({ a: 1 }))
    assert.ok(calls[0].init.signal instanceof AbortSignal, 'у запроса есть AbortSignal')
  } finally {
    globalThis.fetch = previous
  }
})

test('api: GET не отправляет тело', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async (_url, init = {}) => {
    assert.equal(init.method, 'GET')
    assert.equal(init.body, undefined)
    return responseLike({ body: JSON.stringify({ ok: true }) })
  }
  try {
    assert.deepEqual(await get('/api/dsh-sync/onboarding'), { ok: true })
  } finally {
    globalThis.fetch = previous
  }
})

test('api: HTTP-ошибка сохраняет статус и текст ответа', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async () => responseLike({ status: 500, body: 'boom' })
  try {
    await assert.rejects(() => post('/api/dsh-sync/run', {}), (error) => {
      assert.equal(error.status, 500)
      assert.match(error.message, /500 .*boom/)
      return true
    })
  } finally {
    globalThis.fetch = previous
  }
})

test('api: таймаут — понятная ошибка request/timeout, а не вечное ожидание', async () => {
  const previous = globalThis.fetch
  let aborted = false
  globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  try {
    const started = Date.now()
    await assert.rejects(() => post('/api/dsh-sync/plan', {}, { timeoutMs: 25 }), (error) => {
      assert.equal(error.code, 'request/timeout')
      assert.match(error.message, /не ответил за 0 с/)
      assert.match(explain(error), /могло завершиться на сервере/)
      return true
    })
    assert.equal(aborted, true, 'по таймауту запрос прерван AbortController')
    assert.ok(Date.now() - started < 2_000, 'таймаут сработал быстро')
  } finally {
    globalThis.fetch = previous
  }
})

test('api: внешний AbortSignal — отмена ожидания с кодом request/cancelled', async () => {
  const previous = globalThis.fetch
  let aborted = false
  globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  try {
    const controller = new AbortController()
    const pending = post('/api/dsh-sync/run', { action: 'push' }, { signal: controller.signal })
    controller.abort()
    await assert.rejects(() => pending, (error) => {
      assert.equal(error.code, 'request/cancelled')
      assert.match(explain(error), /ожидание остановлено/)
      return true
    })
    assert.equal(aborted, true)
  } finally {
    globalThis.fetch = previous
  }
})

test('api: уже отменённый signal не запускает запрос «в пустоту»', async () => {
  const previous = globalThis.fetch
  let called = false
  globalThis.fetch = async () => {
    called = true
    return responseLike()
  }
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(() => post('/api/dsh-sync/state', {}, { signal: controller.signal, timeoutMs: 50 }), (error) => {
      assert.equal(error.code, 'request/cancelled')
      return true
    })
    assert.equal(called, false, 'fetch не вызывался с уже отменённым signal')
  } finally {
    globalThis.fetch = previous
  }
})
