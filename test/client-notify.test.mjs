/**
 * A4: уведомления об ошибках синхронизации через dsh-notify (клиент).
 *
 * Загружаем client.js в поддельном окне, подменяем fetch маршрутизатором:
 * `/api/dsh-sync/state` отдаёт снимок состояния, `/api/dsh-notify/push`
 * записывает вызовы и отвечает заданным статусом. Проверяем:
 * - записанный алерт → ровно один POST с dedupeKey по `at`;
 * - повторный опрос с тем же `at` → без нового POST; новый `at` → новый POST;
 * - notify=false и alerts.enabled=false → POST нет;
 * - dsh-notify ответил 500 → следующий опрос повторяет, успех запоминается;
 * - pendingAlert (условие ещё не записано) → POST нет.
 *
 * Запуск: node --test test/client-notify.test.mjs
 */
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

let loaded
globalThis.window = { __ModuleLoader__: { load: (entry) => { loaded = entry } } }
// DOM-заглушка: фабрика клиента трогает document только в try/catch, но
// минимальные объекты нужны, чтобы не полагаться на исключения.
globalThis.document = {
  documentElement: { style: {}, dataset: {} },
  body: {},
  createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
  head: { appendChild: () => {} },
}
// eslint-disable-next-line no-new-func
new Function(source)()
assert.equal(loaded?.id, 'dsh-sessions')

// Мини-React: фабрика берёт React через loader-require, компоненты нам не нужны.
const React = {
  Component: class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(next) {
      this.state = { ...this.state, ...next }
    }
  },
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useReducer: (reducer, initial) => [initial, () => {}],
}
const requireStub = (id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`неожиданный require: ${id}`)
}

const exported = loaded.factory(requireStub)
const api = exported.__test
assert.ok(api, 'клиент отдаёт __test-крючки')

// ---- маршрутизатор fetch ---------------------------------------------------

const STATE_ROUTE = '/api/dsh-sync/state'
const PUSH_ROUTE = '/api/dsh-notify/push'
const ALERT_AT = '2026-12-02T18:00:00.000Z'

const pushCalls = []
let pushStatus = 200
let hostState = null

const reply = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body ?? {}),
})

globalThis.fetch = async (url, options = {}) => {
  if (url === PUSH_ROUTE) {
    let body = null
    try {
      body = JSON.parse(options.body ?? '{}')
    } catch {
      body = { unparsed: options.body }
    }
    pushCalls.push({ url, method: options.method, headers: options.headers, body })
    return reply(pushStatus === 200 ? { ok: true, accepted: true } : { ok: false, error: 'boom' }, pushStatus)
  }
  if (url === STATE_ROUTE) return reply(hostState)
  // Прочие маршруты клиента в этом файле не используются.
  return reply({ ok: true })
}

/** Снимок /state: настройки синхронизации, метрики и (опционально) алерт. */
function stateWith({ alert = null, pendingAlert = null, notify = undefined, enabled = undefined } = {}) {
  const config = {
    backend: 'git',
    remote: 'https://github.com/user/dsh-sessions.git',
    projectId: 'harness',
    projectPath: 'C:\\work\\project',
    projects: [{ id: 'harness', path: 'C:\\work\\project', title: 'harness', pullOnly: false }],
  }
  if (notify !== undefined || enabled !== undefined) {
    config.alerts = {}
    if (enabled !== undefined) config.alerts.enabled = enabled
    if (notify !== undefined) config.alerts.notify = notify
  }
  return {
    ok: true,
    ready: true,
    config,
    metrics: { window: '24h', total: 3, errors: 2, successRate: 33.3, alert, pendingAlert, line: 'за 24 ч: ok 1, ошибок 2' },
    lastRun: { at: '2026-12-02T17:00:00.000Z', ok: false, message: 'network error' },
    history: [],
  }
}

/** Записанный алерт из dsh-sync/alerts.json (как его отдаёт metrics.alert). */
function recordedAlert(at = ALERT_AT) {
  return {
    at,
    reason: 'errorStreak',
    errorKind: 'network',
    message: 'ошибок подряд: 2 — fetch failed',
    hint: 'Проверьте интернет и доступность хранилища, затем повторите синхронизацию.',
    streak: 2,
    successRate: null,
    runs: 3,
  }
}

/** Дождаться асинхронного результата: опрос не ждёт push. */
async function waitFor(predicate, attempts = 100) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return true
    await new Promise((resolve) => setImmediate(resolve))
  }
  return predicate()
}

/** Сброс между тестами: память отправленных алертов, вызовы и статус канала. */
function reset() {
  api.resetAlertPushMemory()
  pushCalls.length = 0
  pushStatus = 200
  hostState = stateWith()
}

test('один записанный алерт — ровно один POST в dsh-notify с dedupeKey по at', async () => {
  reset()
  hostState = stateWith({ alert: recordedAlert() })
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 1), 'после опроса ушёл один POST')
  const [call] = pushCalls
  assert.equal(call.url, PUSH_ROUTE)
  assert.equal(call.method, 'POST')
  assert.deepEqual(call.headers, { 'content-type': 'application/json' })
  assert.equal(call.body.source, 'dsh-sessions')
  assert.equal(call.body.tone, 'error')
  assert.equal(call.body.title, 'DSH: ошибка синхронизации')
  assert.equal(call.body.dedupeKey, `dsh-sync-alert:${ALERT_AT}`)
  // message: вид ошибки, что случилось и что сделать.
  assert.match(call.body.message, /^network: /)
  assert.match(call.body.message, /fetch failed/)
  assert.match(call.body.message, /Проверьте интернет/)
  // dsh-notify принимает actions только с type:'reload'.
  assert.deepEqual(call.body.actions, [{ type: 'reload', label: 'Перезагрузить' }])
  // Повторный опрос с тем же at — без нового POST.
  await api.refreshState()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushCalls.length, 1, 'тот же алерт повторно не отправляется')
})

test('новый at алерта — новое уведомление', async () => {
  reset()
  hostState = stateWith({ alert: recordedAlert() })
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 1))
  const second = recordedAlert('2026-12-02T19:30:00.000Z')
  hostState = stateWith({ alert: second })
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 2), 'новый алерт — второй POST')
  assert.equal(pushCalls[1].body.dedupeKey, `dsh-sync-alert:${second.at}`)
})

test('notify=false выключает уведомления, включение снова — отправляет', async () => {
  reset()
  hostState = stateWith({ alert: recordedAlert(), notify: false })
  await api.refreshState()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushCalls.length, 0, 'alerts.notify=false — POST нет')
  // Тот же алерт, notify не задан (default true): память не должна считать его отправленным.
  hostState = stateWith({ alert: recordedAlert() })
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 1), 'после включения уведомление уходит')
})

test('dsh-notify ответил 500 — следующий опрос повторяет, после успеха не дублирует', async () => {
  reset()
  pushStatus = 500
  hostState = stateWith({ alert: recordedAlert() })
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 1), 'первая попытка была')
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 2), 'ошибка канала — повторная попытка')
  pushStatus = 200
  await api.refreshState()
  assert.ok(await waitFor(() => pushCalls.length === 3), 'успешная попытка')
  await api.refreshState()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushCalls.length, 3, 'после успеха повторно не отправляется')
})

test('pendingAlert (условие ещё не записано) не отправляется', async () => {
  reset()
  hostState = stateWith({
    alert: null,
    pendingAlert: { reason: 'errorStreak', at: '2026-12-02T18:00:00.000Z', errorKind: 'network', message: 'ошибок подряд: 2', hint: 'Проверьте интернет.' },
  })
  await api.refreshState()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushCalls.length, 0, 'pendingAlert — только панель, не уведомление')
})

test('alerts.enabled=false и выключенные алерты не отправляются', async () => {
  reset()
  hostState = stateWith({ alert: recordedAlert(), enabled: false })
  await api.refreshState()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushCalls.length, 0, 'alerts.enabled=false — POST нет')
  // Нет метрик вовсе — тоже молчание.
  hostState = { ok: true, config: {} }
  await api.refreshState()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushCalls.length, 0)
})

test('pushSyncAlert: причины отказа и недоступный канал', async () => {
  reset()
  assert.deepEqual(await api.pushSyncAlert(null), { sent: false, reason: 'no-state' })
  assert.deepEqual(await api.pushSyncAlert({ ok: false }), { sent: false, reason: 'state-error' })
  assert.deepEqual(
    await api.pushSyncAlert(stateWith({ alert: recordedAlert(), notify: false })),
    { sent: false, reason: 'notify-disabled' },
  )
  assert.deepEqual(
    await api.pushSyncAlert(stateWith({ alert: recordedAlert(), enabled: false })),
    { sent: false, reason: 'alerts-disabled' },
  )
  assert.deepEqual(await api.pushSyncAlert(stateWith()), { sent: false, reason: 'no-alert' })
  // Алерт без at не дедуплицируется — не отправляем.
  assert.deepEqual(
    await api.pushSyncAlert(stateWith({ alert: { ...recordedAlert(), at: '' } })),
    { sent: false, reason: 'no-at' },
  )
  // Недоступный dsh-notify (fetch бросил) — тихо, попытка не запоминается.
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  try {
    assert.deepEqual(
      await api.pushSyncAlert(stateWith({ alert: recordedAlert() })),
      { sent: false, reason: 'unavailable' },
    )
  } finally {
    globalThis.fetch = realFetch
  }
  // Следующий опрос повторяет и запоминает удачную отправку.
  pushCalls.length = 0
  assert.equal((await api.pushSyncAlert(stateWith({ alert: recordedAlert() }))).sent, true)
  assert.deepEqual(
    await api.pushSyncAlert(stateWith({ alert: recordedAlert() })),
    { sent: false, reason: 'duplicate' },
  )
})

test('alertPushPayload: обрезает длинные поля, без at — null', () => {
  assert.equal(api.alertPushPayload(null), null)
  assert.equal(api.alertPushPayload({ message: 'без at' }), null)
  const long = api.alertPushPayload({
    at: ALERT_AT,
    errorKind: 'auth',
    message: 'x'.repeat(1000),
    hint: 'y'.repeat(1000),
  })
  assert.ok(long.message.length <= 600, 'message не длиннее предела dsh-notify')
  assert.match(long.message, /^auth: /)
  assert.equal(api.NOTIFY_PUSH_ROUTE, '/api/dsh-notify/push')
})
