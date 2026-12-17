/**
 * Новый UI безвозвратного удаления dsh-sessions:
 * - pure-функции deletion-result (done/partial/failed, layers, jobId, alreadyDeleted);
 * - «Опасная зона»: предупреждение, четыре карточки удаления, подтверждения,
 *   маршруты plan/duplicates/blank/gc, partial и «Повторить»;
 * - диалог встроенного плагина удаления: role=alertdialog, autofocus/Escape,
 *   нет localOnly/радио «Где удалять», deleteFiles — явный opt-in «без копии»,
 *   partial-результат со слоями и «Повторить».
 *
 * Запуск: node --import ./test/setup.mjs --test test/deletion-ui.test.mjs
 */
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLabels } from '../lib/labels.mjs'
import {
  LAYER_LABELS,
  LAYER_ORDER,
  layerLabel,
  layerStatusOf,
  layerStatusLabel,
  layerTone,
  normalizeDeletionResult,
  deletionOutcomeTitle,
} from '../src/client/deletion-result.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

// --- 1. Pure-функции разбора результата удаления ---------------------------

test('deletion-result: normalizeDeletionResult — done/partial/failed, слои, jobId, alreadyDeleted', () => {
  assert.deepEqual(LAYER_ORDER, ['local', 'mirror', 'primary', 'secondary', 'attachments', 'history', 'ledger'])
  assert.equal(LAYER_LABELS.local, 'Локальные сессии')
  assert.equal(layerLabel('unknown-layer'), 'unknown-layer', 'неизвестный слой показывается как есть')
  assert.equal(layerLabel('local', 'Свой ярлык'), 'Свой ярлык', 'подпись из ответа важнее встроенной')
  assert.equal(layerLabel(''), 'Слой')
  assert.equal(layerStatusLabel('done'), 'готово')
  assert.equal(layerStatusLabel('future-status'), 'future-status')
  assert.equal(layerTone('done'), 'ok')
  assert.equal(layerTone('failed'), 'error')
  assert.equal(layerTone('skipped'), 'muted')
  assert.equal(layerTone('pending'), 'warn')
  assert.equal(layerStatusOf({ ok: false, error: 'x' }), 'failed')
  assert.equal(layerStatusOf({ pending: ['a'] }), 'pending')
  assert.equal(layerStatusOf({ skipped: true }), 'skipped')
  assert.equal(layerStatusOf({}), 'done')

  // done: порядок слоёв по LAYER_ORDER, счётчики/ошибки/pending нормализованы.
  const done = normalizeDeletionResult({
    ok: true,
    overall: 'done',
    jobId: 'job-1',
    layers: {
      ledger: { status: 'done', count: 1 },
      mirror: { status: 'done', deleted: 2 },
      local: { status: 'done', removed: 3, count: 9 },
      history: { status: 'skipped' },
    },
  })
  assert.equal(done.overall, 'done')
  assert.equal(done.done, true)
  assert.equal(done.partial, false)
  assert.equal(done.failed, false)
  assert.equal(done.alreadyDeleted, false)
  assert.equal(done.jobId, 'job-1')
  assert.deepEqual(done.layers.map((layer) => layer.key), ['local', 'mirror', 'history', 'ledger'])
  assert.equal(done.layers[0].count, 9, 'count важнее removed/deleted')
  assert.equal(done.layers[0].label, 'Локальные сессии')
  assert.equal(done.layers[1].count, 2)
  assert.equal(done.layers[2].status, 'skipped')
  assert.equal(done.layers[2].tone, 'muted')
  assert.equal(deletionOutcomeTitle(done), 'Удалено навсегда')

  // partial: противоречивый overall=done не скрывает провал/pending слоёв.
  const partial = normalizeDeletionResult({
    ok: true,
    overall: 'done',
    jobId: 'job-2',
    many: { ignored: true },
    layers: {
      mirror: { ok: false, error: { code: 'EBUSY' }, count: 1, pending: ['s2', '', 42] },
      local: { status: 'done', count: 2 },
      zebra: { status: 'pending', label: 'Особый слой' },
    },
  })
  assert.equal(partial.overall, 'partial')
  assert.equal(partial.partial, true)
  assert.equal(partial.done, false)
  assert.equal(partial.failed, false)
  assert.equal(deletionOutcomeTitle(partial), 'Удаление не завершено')
  assert.deepEqual(partial.layers.map((layer) => layer.key), ['local', 'mirror', 'zebra'], 'неизвестные слои после известных, по алфавиту')
  const mirror = partial.layers.find((layer) => layer.key === 'mirror')
  assert.equal(mirror.status, 'failed')
  assert.equal(mirror.statusLabel, 'ошибка')
  assert.equal(mirror.tone, 'error')
  assert.equal(mirror.error, '[object Object]')
  assert.deepEqual(mirror.pending, ['s2'], 'pending: только непустые строки')
  const zebra = partial.layers.find((layer) => layer.key === 'zebra')
  assert.equal(zebra.label, 'Особый слой')
  assert.equal(zebra.statusLabel, 'не завершено')
  assert.equal(zebra.tone, 'warn')

  // failed: ok=false или все слои failed.
  const failed = normalizeDeletionResult({ ok: false, message: 'нет доступа', layers: { local: { status: 'done' }, mirror: { status: 'failed' } } })
  assert.equal(failed.overall, 'failed')
  assert.equal(failed.failed, true)
  assert.equal(failed.done, false)
  assert.equal(deletionOutcomeTitle(failed), 'Удалить не удалось')
  assert.equal(failed.message, 'нет доступа')
  assert.equal(normalizeDeletionResult({ overall: 'done', layers: { local: { status: 'failed' }, mirror: { status: 'failed' } } }).overall, 'failed', 'все слои failed — failed, а не partial')
  assert.equal(normalizeDeletionResult({ partial: true, layers: {} }).overall, 'partial', 'старый флаг partial поддержан')
  assert.equal(normalizeDeletionResult({ ok: true }).overall, 'done', 'старый ответ без layers не ломает разбор')
  assert.equal(normalizeDeletionResult(null).overall, 'done')

  // alreadyDeleted: отдельный заголовок и флаг.
  const already = normalizeDeletionResult({ ok: true, alreadyDeleted: true, jobId: 'job-3', layers: { local: { status: 'done' } } })
  assert.equal(already.alreadyDeleted, true)
  assert.equal(already.done, true)
  assert.equal(already.jobId, 'job-3')
  assert.equal(deletionOutcomeTitle(already), 'Уже удалено')
})

test('client.js: нет «Удалённые»/карантина/restore-маршрутов/setTombstones', () => {
  for (const marker of ['Удалённые', 'карантин', '/api/dsh-sync/restore', '/api/dsh-sync/tombstones', 'setTombstones', 'quarantineLabel']) {
    assert.equal(source.includes(marker), false, `в client.js нет строки «${marker}»`)
  }
  assert.equal(source.includes('deletion-result') || source.includes('normalizeDeletionResult'), true, 'код разбора результата удаления попал в сборку')
})

// --- 2. Headless-стенд со stateful React ------------------------------------

function makeReact({ runEffects = false } = {}) {
  const state = { hooks: [], cursor: 0, pending: [] }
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
    useState(initial) {
      const i = state.cursor++
      if (!(i in state.hooks)) state.hooks[i] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        state.hooks[i] = typeof next === 'function' ? next(state.hooks[i]) : next
      }
      return [state.hooks[i], set]
    },
    useReducer(reducer, initial) {
      const i = state.cursor++
      if (!(i in state.hooks)) state.hooks[i] = initial
      const dispatch = (action) => {
        state.hooks[i] = reducer(state.hooks[i], action)
      }
      return [state.hooks[i], dispatch]
    },
    useRef(initial) {
      const i = state.cursor++
      if (!(i in state.hooks)) state.hooks[i] = { current: initial ?? null }
      return state.hooks[i]
    },
    useEffect(fn, deps) {
      const i = state.cursor++
      if (!runEffects) return undefined
      const prev = state.hooks[i]
      const changed = prev === undefined
        || deps === undefined
        || prev.deps === undefined
        || deps.length !== prev.deps.length
        || deps.some((value, index) => !Object.is(value, prev.deps[index]))
      if (!changed) return undefined
      if (typeof prev?.cleanup === 'function') {
        try { prev.cleanup() } catch { /* не критично */ }
      }
      const record = { deps, cleanup: undefined, fn }
      state.hooks[i] = record
      state.pending.push(record)
      return undefined
    },
  }
  const flush = () => {
    const queue = state.pending.splice(0)
    for (const record of queue) {
      try { record.cleanup = record.fn() } catch { /* не критично */ }
    }
  }
  return { React, reset: () => { state.cursor = 0 }, flush, state }
}

const hostState = (patch = {}) => ({
  ok: true,
  ready: true,
  mode: 'builtin',
  labels: buildLabels(),
  version: '1.2.3',
  config: {
    backend: 'git',
    branch: 'main',
    remote: 'https://github.com/user/dsh-sessions.git',
    projectPath: 'C:\\work\\project',
    projectId: 'harness',
    pullOnly: false,
    attachments: true,
    attachmentsRetentionDays: 30,
    blankQuarantineHours: 24,
    autoUpdate: true,
    useExternal: true,
    gc: { enabled: true, backupDays: 30, quarantineDays: 30 },
    secondary: { backend: 'none' },
  },
  secondary: { enabled: false, backend: 'none' },
  secondaryBackend: 'none',
  checks: [],
  status: { local: 3, mirror: 3, onlyLocal: 0, onlyMirror: 0 },
  external: { found: false },
  lastRun: null,
  history: [],
  backup: null,
  pending: false,
  ...patch,
})

const planFixture = () => ({
  ok: true,
  readOnly: true,
  action: 'plan',
  at: '2026-11-22T10:05:00.000Z',
  message: 'Проверка выполнена: удалений 2 ждёт подтверждения; ничего не изменено.',
  counts: { onlyLocal: 0, onlyCloud: 0, same: 1, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
  sizes: {},
  buckets: {},
  deletions: [
    { id: 'session-drop-1', title: 'Старый диалог', humanReason: 'удалено локально', reason: 'prune', size: 512 },
    { id: 'session-drop-2', title: '', humanReason: 'удалено вместе с родителем', reason: 'children', size: 256, parent: 'session-drop-1' },
  ],
  deletionCount: 2,
  requireConfirmation: { removed: 2, subagents: 1, maxCount: 5, maxRatio: 0.2, overCount: false },
  localSkipped: 0,
  warnings: [],
})

const duplicatesFixture = () => ({
  ok: true,
  action: 'duplicates',
  count: 1,
  duplicates: 1,
  groups: [{
    projectId: 'harness',
    canonicalId: 'session-canonical-1',
    children: 1,
    match: 'contentHash',
    supersededIds: ['session-loser-1'],
    sessions: [
      { id: 'session-canonical-1', side: 'both', canonical: true },
      { id: 'session-loser-1', side: 'mirror', canonical: false },
    ],
  }],
  message: 'Найдено дублей: 1 (групп: 1).',
})

const walk = (node, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children ?? []) walk(child, out)
  return out
}

const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node === null || node === undefined || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join(' ')
}

const classNameOf = (node) => String(node?.props?.className ?? '')

/** Поддельный DOM-узел для ref: поиск, focus, querySelector(All). */
function makeFakeElement(tree) {
  const matchesOne = (node, selector) => {
    if (node === null || typeof node !== 'object') return false
    if (selector === '[data-modal-autofocus]') return node.props?.['data-modal-autofocus'] !== undefined
    if (selector === 'button:not(:disabled)') return node.type === 'button' && node.props?.disabled !== true
    if (selector === 'input:not(:disabled)') return node.type === 'input' && node.props?.disabled !== true
    if (selector === 'textarea:not(:disabled)') return node.type === 'textarea' && node.props?.disabled !== true
    if (selector === 'select:not(:disabled)') return node.type === 'select' && node.props?.disabled !== true
    if (selector === 'a[href]') return node.type === 'a' && node.props?.href !== undefined
    if (selector === '[tabindex="0"]') return node.props?.tabIndex === 0
    return false
  }
  const wrap = (node) => ({
    node,
    type: node.type,
    props: node.props ?? {},
    isConnected: true,
    focus() { globalThis.document.activeElement = this },
    closest() { return null },
  })
  const self = {
    node: tree,
    isConnected: true,
    focus() { globalThis.document.activeElement = self },
    closest() { return null },
  }
  const matches = (node, selector) => selector.split(',').some((part) => matchesOne(node, part.trim()))
  const all = (selector) => walk(tree).filter((node) => matches(node, selector)).map(wrap)
  return Object.assign(self, {
    querySelector: (selector) => all(selector)[0] ?? null,
    querySelectorAll: (selector) => all(selector),
  })
}

const resolveNode = (node) => {
  let current = node
  for (let step = 0; step < 80; step += 1) {
    if (current === null || current === undefined || typeof current !== 'object') return current
    const type = current.type
    if (typeof type !== 'function') break
    const children = current.children ?? []
    const props = {
      ...current.props,
      children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
    }
    current = type.prototype && typeof type.prototype.render === 'function'
      ? new type(props).render()
      : type(props)
  }
  if (current === null || current === undefined || typeof current !== 'object') return current
  const flat = []
  const push = (child) => {
    if (Array.isArray(child)) child.forEach(push)
    else if (child !== null && child !== undefined) flat.push(child)
  }
  ;(current.children ?? []).forEach(push)
  const result = { type: current.type, props: current.props ?? {}, children: flat.map((child) => resolveNode(child)) }
  const ref = current.props?.ref
  if (ref !== null && typeof ref === 'object') ref.current = makeFakeElement(result)
  return result
}

function createClient({ initialState = hostState(), runEffects = false, respond } = {}) {
  let entry
  const styles = []
  const calls = []
  const listeners = new Map()
  globalThis.window = { __ModuleLoader__: { load: (value) => { entry = value } }, innerWidth: 900, innerHeight: 700, addEventListener: () => {}, removeEventListener: () => {} }
  globalThis.document = {
    documentElement: { style: {}, dataset: {} },
    body: {},
    activeElement: null,
    createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
    head: { appendChild: (node) => { styles.push(node.textContent) } },
    getElementById: () => null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => { listeners.get(type)?.delete(fn) },
  }
  if (typeof globalThis.HTMLElement === 'undefined') globalThis.HTMLElement = class HTMLElement {}
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? 'GET', body: init.body }
    calls.push(call)
    let payload
    if (typeof respond === 'function') payload = await respond(call, initialState)
    if (payload === undefined) {
      payload = call.url === '/api/dsh-sync/state' || call.url === '/api/dsh-sync/config' ? initialState : { ok: true }
    }
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) }
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.equal(entry?.id, 'dsh-sessions')
  const react = makeReact({ runEffects })
  const dictionaries = {}
  const registrations = []
  const ctx = {
    effect: (fn) => { fn() },
    get: (name) => (name === 'sessions' ? { refresh: async () => {} } : undefined),
    locale: {
      bind: (ns) => (key, params) => {
        const raw = dictionaries[ns]?.ru?.[key] ?? key
        if (params === undefined) return raw
        return String(raw).replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
      },
      subscribe: () => () => {},
      register: (ns, localeOrDict, maybeDict) => {
        if (maybeDict !== undefined) dictionaries[ns] = { ...(dictionaries[ns] ?? {}), [localeOrDict]: maybeDict }
        else dictionaries[ns] = localeOrDict
      },
    },
    slots: {
      inject: (name, register) => { register() },
      register: (options, component) => { registrations.push({ options, component }) },
    },
  }
  const exported = entry.factory((id) => {
    if (id === 'react') return react.React
    if (id === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`неожиданный require: ${id}`)
  })
  exported.apply(ctx)
  const main = registrations.find((item) => item.options.name === 'main' && item.options.key === 'dsh-sessions')
  assert.ok(main, 'страница синхронизации зарегистрирована')
  exported.__test.setHostState(initialState)
  const component = (fn, props = {}) => {
    react.reset()
    const tree = resolveNode(fn(props))
    react.flush()
    return tree
  }
  const renderMain = () => {
    react.reset()
    const tree = resolveNode(main.component({}))
    react.flush()
    return tree
  }
  const dispatchKey = (key, extra = {}) => {
    let prevented = false
    const event = { key, shiftKey: false, preventDefault: () => { prevented = true }, ...extra }
    for (const fn of [...(listeners.get('keydown') ?? [])]) fn(event)
    return prevented
  }
  return { entry, exported, main, registrations, styles, calls, component, renderMain, react, dispatchKey }
}

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 25))
const buttonByAction = (tree, action) => walk(tree).find((node) => node.type === 'button' && node.props?.['data-action'] === action)
const postCalls = (client, path) => client.calls.filter((call) => call.method === 'POST' && call.url === path)

// --- 3. «Опасная зона»: карточки, подтверждение, partial и «Повторить» ------

test('«Опасная зона»: предупреждение, четыре карточки, подтверждение по плану, partial и «Повторить»', async () => {
  let pruneCalls = 0
  const client = createClient({
    initialState: hostState(),
    respond: (call, initial) => {
      if (call.url === '/api/dsh-sync/prune') {
        pruneCalls += 1
        if (pruneCalls === 1) {
          return {
            ok: true,
            overall: 'partial',
            jobId: 'job-777',
            layers: {
              local: { status: 'done', count: 2 },
              mirror: { status: 'failed', count: 1, error: 'зеркало занято' },
              attachments: { status: 'pending', pending: ['a1', 'a2'] },
            },
          }
        }
        return {
          ok: true,
          overall: 'done',
          jobId: 'job-777',
          layers: { local: { status: 'done', count: 2 }, mirror: { status: 'done', count: 1 }, attachments: { status: 'done', count: 2 } },
        }
      }
      if (call.url === '/api/dsh-sync/plan') return { ok: true, readOnly: true, action: 'plan', at: '2026-11-22T10:10:00.000Z', counts: {}, deletions: [], deletionCount: 0, buckets: {} }
      if (call.url === '/api/dsh-sync/state') return initial
      return { ok: true }
    },
  })
  client.exported.__test.setPlan(planFixture())
  client.exported.__test.setDuplicates(duplicatesFixture())
  let tree = client.renderMain()
  let text = textOf(tree)

  // Предупреждение о необратимости и Git-истории + четыре карточки.
  const warning = walk(tree).find((node) => classNameOf(node) === 'dshs-danger-warning')
  assert.ok(warning, 'предупреждение в «Опасной зоне» есть')
  assert.equal(warning.props.role, 'note')
  assert.match(textOf(warning), /Удаление безвозвратное/)
  assert.match(textOf(warning), /Отменить удаление или восстановить сессии нельзя/)
  assert.match(textOf(warning), /В истории Git могут остаться старые коммиты/)
  const danger = walk(tree).find((node) => node.props?.id === 'dshs-panel-danger')
  assert.ok(danger, 'панель «Опасная зона» есть')
  const dangerTitles = walk(danger).filter((node) => node.type === 'h2').map((node) => textOf(node).trim())
  for (const title of ['Удаление безвозвратное', 'Удалить сессии по плану', 'Удалить дубли', 'Удалить пустые сессии', 'Убрать старые бэкапы и кэши']) {
    assert.ok(dangerTitles.includes(title), `карточка «${title}» в «Опасной зоне»`)
  }
  assert.match(textOf(danger), /Было бы удалено из зеркала: 2/)
  assert.match(textOf(danger), /Вместе с родителем будут удалены субагенты: 1\. Восстановить их будет нельзя\./)
  assert.match(textOf(danger), /Удаления 2 2 · безвозвратно/)
  assert.match(textOf(danger), /Удалить дубли навсегда \(1\)/)
  assert.ok(buttonByAction(danger, 'prune'), 'кнопка «Применить удаления (2)»')
  const pruneButton = buttonByAction(danger, 'prune')
  assert.equal(textOf(pruneButton).trim(), 'Применить удаления (2)')

  // Первый клик — только подтверждение, без запроса.
  pruneButton.props.onClick()
  tree = client.renderMain()
  assert.equal(postCalls(client, '/api/dsh-sync/prune').length, 0, 'до подтверждения ничего не отправляется')
  const confirm = walk(tree).find((node) => node.props?.role === 'alertdialog' && node.props['aria-label'] === 'Подтверждение безвозвратного удаления')
  assert.ok(confirm, 'подтверждение удаления по плану — role=alertdialog')
  assert.equal(confirm.props['aria-modal'], 'true')
  const confirmText = textOf(confirm)
  assert.match(confirmText, /Удалить 2 сессий навсегда\?/)
  assert.match(confirmText, /Восстановить их будет нельзя/)
  assert.match(confirmText, /В истории Git могут остаться старые коммиты/)
  const confirmButton = buttonByAction(confirm, 'prune-confirm')
  assert.ok(confirmButton, 'кнопка «Удалить навсегда (2)»')
  assert.match(textOf(confirmButton), /Удалить навсегда \(2\)/)

  // Подтверждение: POST /prune с confirm и ids; partial показывает слои и «Повторить».
  confirmButton.props.onClick()
  await flushAsync()
  let prune = postCalls(client, '/api/dsh-sync/prune')
  assert.equal(prune.length, 1, 'один POST /prune после подтверждения')
  let body = JSON.parse(prune[0].body)
  assert.equal(body.confirm, true)
  assert.deepEqual(body.ids, ['session-drop-1', 'session-drop-2'])
  assert.equal(body.jobId, undefined, 'первый вызов без jobId')

  tree = client.renderMain()
  const result = walk(tree).find((node) => classNameOf(node) === 'dshs-deletion-result')
  assert.ok(result, 'блок результата удаления отрисован')
  assert.equal(result.props['data-overall'], 'partial')
  assert.equal(result.props.role, 'status')
  assert.equal(result.props['aria-live'], 'polite')
  assert.match(textOf(result), /Удаление не завершено/)
  assert.match(textOf(result), /Удаление не завершено на всех слоях\. Нажмите «Повторить»/)
  assert.match(textOf(result), /Задание: job-777/)
  const layers = walk(result).filter((node) => classNameOf(node) === 'dshs-deletion-layer')
  assert.deepEqual(layers.map((layer) => [layer.props['data-layer'], layer.props['data-status']]), [
    ['local', 'done'], ['mirror', 'failed'], ['attachments', 'pending'],
  ])
  assert.match(textOf(layers[1]), /Git-зеркало.*ошибка.*зеркало занято/)
  assert.match(textOf(layers[2]), /Вложения.*не завершено.*ещё 2/)
  const retry = walk(result).find((node) => node.type === 'button' && textOf(node).trim() === 'Повторить')
  assert.ok(retry, 'кнопка «Повторить» при partial есть')

  // Повтор тем же вызовом: те же ids и jobId; после done — «Удалено навсегда».
  retry.props.onClick()
  await flushAsync()
  prune = postCalls(client, '/api/dsh-sync/prune')
  assert.equal(prune.length, 2, 'повтор отправил второй POST /prune')
  body = JSON.parse(prune[1].body)
  assert.equal(body.confirm, true)
  assert.deepEqual(body.ids, ['session-drop-1', 'session-drop-2'], 'повтор с теми же ids')
  assert.equal(body.jobId, 'job-777', 'повтор с тем же jobId')
  tree = client.renderMain()
  const doneResult = walk(tree).find((node) => classNameOf(node) === 'dshs-deletion-result')
  assert.ok(doneResult, 'результат повтора виден')
  assert.equal(doneResult.props['data-overall'], 'done')
  assert.match(textOf(doneResult), /Удалено навсегда/)
  assert.equal(walk(doneResult).some((node) => node.type === 'button' && textOf(node).trim() === 'Повторить'), false, 'после done «Повторить» не нужен')
})

test('«Опасная зона»: подтверждения дублей, пустых и GC отправляют свои маршруты', async () => {
  // --- дубли ---
  let client = createClient({ initialState: hostState() })
  client.exported.__test.setDuplicates(duplicatesFixture())
  let tree = client.renderMain()
  assert.match(textOf(tree), /Удалить дубли навсегда \(1\)/)
  buttonByAction(tree, 'duplicates').props.onClick()
  tree = client.renderMain()
  assert.equal(postCalls(client, '/api/dsh-sync/duplicates/quarantine').length, 0, 'дубли: до подтверждения запроса нет')
  let confirm = walk(tree).find((node) => node.props?.role === 'alertdialog' && node.props['aria-label'] === 'Подтверждение удаления дублей')
  assert.ok(confirm, 'подтверждение удаления дублей — alertdialog')
  assert.match(textOf(confirm), /Удалить 1 лишних копий навсегда\? Основные копии останутся\. Восстановить лишние копии будет нельзя\./)
  buttonByAction(confirm, 'duplicates-confirm').props.onClick()
  await flushAsync()
  let calls = postCalls(client, '/api/dsh-sync/duplicates/quarantine')
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].body), { confirm: true, ids: ['session-loser-1'] })

  // --- пустые сессии ---
  client = createClient({ initialState: hostState({ status: { local: 3, mirror: 3, onlyLocal: 0, onlyMirror: 0, blank: { count: 3, ids: ['a', 'b', 'c'], hours: 24 } } }) })
  tree = client.renderMain()
  assert.match(textOf(tree), /Пустых сессий: 3; автоудаление через 24 ч/)
  buttonByAction(tree, 'blank-quarantine').props.onClick()
  tree = client.renderMain()
  assert.equal(postCalls(client, '/api/dsh-sync/blank-quarantine').length, 0, 'пустые: до подтверждения запроса нет')
  confirm = walk(tree).find((node) => node.props?.role === 'alertdialog' && node.props['aria-label'] === 'Подтверждение удаления пустых сессий')
  assert.ok(confirm, 'подтверждение удаления пустых — alertdialog')
  assert.match(textOf(confirm), /Удалить 3 пустых сессий навсегда\? Восстановить их будет нельзя\./)
  buttonByAction(confirm, 'blank-quarantine-confirm').props.onClick()
  await flushAsync()
  calls = postCalls(client, '/api/dsh-sync/blank-quarantine')
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].body), { confirm: true, manual: true })

  // --- старые бэкапы и кэши (GC) ---
  client = createClient({
    initialState: hostState({
      gc: {
        enabled: true,
        backupDays: 30,
        quarantineDays: 30,
        candidates: 2,
        files: 4,
        bytes: 2048,
        groups: { backups: { candidates: 1, files: 2, bytes: 1024, days: 30, off: false }, deleted: { candidates: 1, files: 2, bytes: 1024, days: 30, off: false } },
      },
    }),
  })
  tree = client.renderMain()
  assert.match(textOf(tree), /К уборке: 2 каталог\(ов\)/)
  buttonByAction(tree, 'gc').props.onClick()
  tree = client.renderMain()
  assert.equal(postCalls(client, '/api/dsh-sync/gc').length, 0, 'GC: до подтверждения запроса нет')
  confirm = walk(tree).find((node) => node.props?.role === 'alertdialog' && node.props['aria-label'] === 'Подтверждение уборки старых бэкапов')
  assert.ok(confirm, 'подтверждение GC — alertdialog')
  assert.match(textOf(confirm), /Убрать 2 каталог\(ов\) старых бэкапов и кэшей\? Сессии и зеркало не пострадают\./)
  buttonByAction(confirm, 'gc-confirm').props.onClick()
  await flushAsync()
  calls = postCalls(client, '/api/dsh-sync/gc')
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].body), { confirm: true })
})

test('«Опасная зона»: Escape отменяет подтверждение удаления по плану', async () => {
  const client = createClient({ initialState: hostState(), runEffects: true })
  client.exported.__test.setPlan(planFixture())
  let tree = client.renderMain()
  buttonByAction(tree, 'prune').props.onClick()
  tree = client.renderMain()
  const confirm = walk(tree).find((node) => node.props?.role === 'alertdialog' && node.props['aria-label'] === 'Подтверждение безвозвратного удаления')
  assert.ok(confirm, 'подтверждение открыто')
  assert.equal(globalThis.document.activeElement?.props?.['data-action'], 'prune-confirm', 'фокус вошёл в подтверждение (первая кнопка)')
  const prevented = client.dispatchKey('Escape')
  assert.equal(prevented, true, 'Escape обработан')
  tree = client.renderMain()
  assert.equal(walk(tree).some((node) => node.props?.role === 'alertdialog' && node.props['aria-label'] === 'Подтверждение безвозвратного удаления'), false, 'Escape закрыл подтверждение')
  assert.equal(postCalls(client, '/api/dsh-sync/prune').length, 0, 'после отмены ничего не удалено')
})

// --- 4. Диалог встроенного плагина удаления --------------------------------

function dialogClient(respond) {
  const client = createClient({ initialState: hostState(), runEffects: true, respond })
  const reg = client.registrations.find((entry) => entry.options.name === 'shell.overlay' && entry.options.id === 'session-delete.dialog')
  assert.ok(reg, 'диалог удаления зарегистрирован в shell.overlay')
  const render = () => client.component(reg.component, {})
  return { client, render, dialog: client.exported.__test.deleteDialog }
}

const dialogInfo = () => ({
  ok: true,
  session: { sessionId: 'session-x', title: 'Рабочая сессия' },
  related: [],
  files: [{ path: 'C:\\work\\project\\a.txt' }, { path: 'C:\\work\\project\\b.txt' }],
  protectedFiles: ['C:\\work\\project\\keep.js'],
  live: false,
  running: false,
})

test('диалог удаления: role=alertdialog, autofocus, Escape, без localOnly/«Где удалять»', () => {
  const { client, render, dialog } = dialogClient()
  dialog.setState({
    open: true,
    target: { sessionId: 'session-x', displayTitle: 'Рабочая сессия' },
    step: 'word',
    draft: '',
    info: dialogInfo(),
    error: null,
    busy: false,
  })
  let tree = render()
  const modal = walk(tree).find((node) => node.props?.role === 'alertdialog')
  assert.ok(modal, 'диалог имеет role=alertdialog')
  assert.equal(modal.props['aria-modal'], 'true')
  assert.equal(modal.props['aria-label'], 'Подтверждение удаления')
  assert.equal(modal.props.tabIndex, -1)
  const text = textOf(tree)
  assert.match(text, /Удаление необратимо: сессия исчезнет с этого устройства, из общего репозитория и из резервных копий/)
  assert.match(text, /В истории Git могут остаться старые коммиты/)
  assert.match(text, /Введите слово delete в поле ниже и нажмите «Да»/)
  assert.equal(text.includes('Где удалять'), false, 'радио «Где удалять» отсутствует')
  assert.equal(text.includes('localOnly'), false, 'localOnly в UI отсутствует')
  assert.equal(walk(tree).some((node) => node.type === 'input' && node.props?.type === 'radio'), false, 'радиокнопок выбора места удаления нет')
  // Фокус вошёл в поле подтверждения (data-modal-autofocus).
  assert.equal(globalThis.document.activeElement?.type, 'input', 'фокус на поле ввода слова')
  assert.equal(globalThis.document.activeElement?.props?.['data-modal-autofocus'], true)
  assert.equal(globalThis.document.activeElement?.props?.autoFocus, true)

  // Escape закрывает диалог, ничего не удаляя.
  assert.equal(client.dispatchKey('Escape'), true, 'Escape обработан модалкой')
  tree = render()
  assert.equal(walk(tree).some((node) => node.props?.role === 'alertdialog'), false, 'Escape закрыл диалог')
  assert.equal(dialog.getState().open, false)
  assert.equal(client.calls.some((call) => call.url === '/api/session-delete/delete'), false, 'запрос удаления не отправлялся')
})

test('диалог удаления: deleteFiles — opt-in «без копии», payload confirm/deleteFiles, partial и «Повторить»', async () => {
  let deleteCalls = 0
  const { client, render, dialog } = dialogClient(async (call) => {
    if (call.url === '/api/session-delete/delete') {
      deleteCalls += 1
      if (deleteCalls === 1) {
        return {
          ok: true,
          overall: 'partial',
          jobId: 'job-del-9',
          layers: {
            local: { status: 'done', count: 1 },
            mirror: { status: 'failed', count: 1, error: 'занято' },
            attachments: { status: 'pending', pending: ['f1'] },
          },
        }
      }
      return { ok: true, overall: 'done', jobId: 'job-del-9', layers: { local: { status: 'done', count: 1 }, mirror: { status: 'done', count: 1 } } }
    }
    return undefined
  })
  dialog.setState({
    open: true,
    target: { sessionId: 'session-x', displayTitle: 'Рабочая сессия' },
    step: 'word',
    draft: '',
    info: dialogInfo(),
    error: null,
    busy: false,
  })
  let tree = render()
  let text = textOf(tree)
  // Явный opt-in: по умолчанию галка снята, текста риска нет.
  assert.match(text, /Также удалить файлы, созданные этой сессией, без копии \(2\)/)
  assert.match(text, /Изменённые существующие файлы \(1\) не удаляются — это исходники проекта\./)
  assert.equal(text.includes('Созданные файлы будут удалены с диска без копии'), false, 'пока галка снята, риска нет')
  const fileCheckbox = () => walk(tree).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(fileCheckbox().props.checked, false, 'deleteFiles по умолчанию выключен')
  assert.equal(fileCheckbox().props.disabled, false)
  // «Да» недоступна, пока не введено слово.
  let buttons = walk(tree).filter((node) => node.type === 'button').map((node) => textOf(node).trim())
  assert.ok(buttons.includes('Нет'))
  const yesButton = () => walk(tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Да')
  assert.equal(yesButton().props.disabled, true, 'без слова delete подтверждение недоступно')

  // Включаем opt-in «без копии»: появляется предупреждение о риске.
  fileCheckbox().props.onChange({ target: { checked: true } })
  tree = render()
  assert.equal(fileCheckbox().props.checked, true)
  assert.match(textOf(tree), /Созданные файлы будут удалены с диска без копии — восстановить их будет нельзя\./)
  // Вводим слово delete и подтверждаем.
  const field = walk(tree).find((node) => node.type === 'input' && node.props?.['data-modal-autofocus'] !== undefined)
  field.props.onChange({ target: { value: 'delete' } })
  tree = render()
  assert.equal(yesButton().props.disabled, false, 'со словом delete подтверждение доступно')
  yesButton().props.onClick()
  await flushAsync()
  let calls = postCalls(client, '/api/session-delete/delete')
  assert.equal(calls.length, 1, 'первый POST удаления отправлен')
  let body = JSON.parse(calls[0].body)
  assert.equal(body.sessionId, 'session-x')
  assert.equal(body.confirm, 'delete')
  assert.equal(body.deleteFiles, true, 'deleteFiles ушёл только после opt-in')
  assert.equal('localOnly' in body, false, 'localOnly в payload отсутствует')

  // Partial: слои, jobId, «Повторить»; повтор — тем же payload.
  tree = render()
  text = textOf(tree)
  assert.match(text, /Удаление не завершено/)
  assert.match(text, /Удаление выполнено не везде\. Проверьте слои ниже и нажмите «Повторить»/)
  assert.match(text, /Задание: job-del-9/)
  const layers = walk(tree).filter((node) => classNameOf(node) === 'dshsd-layer')
  assert.deepEqual(layers.map((layer) => [layer.props['data-layer'], layer.props['data-status']]), [
    ['local', 'done'], ['mirror', 'failed'], ['attachments', 'pending'],
  ])
  assert.match(textOf(layers[1]), /Git-зеркало.*ошибка.*занято/)
  const retry = walk(tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Повторить')
  assert.ok(retry, 'кнопка «Повторить» в partial-диалоге')
  retry.props.onClick()
  await flushAsync()
  calls = postCalls(client, '/api/session-delete/delete')
  assert.equal(calls.length, 2, 'повтор отправил второй POST')
  body = JSON.parse(calls[1].body)
  assert.equal(body.sessionId, 'session-x')
  assert.equal(body.confirm, 'delete')
  assert.equal(body.deleteFiles, true, 'повтор сохраняет выбранный opt-in')
  tree = render()
  assert.equal(walk(tree).some((node) => node.props?.role === 'alertdialog'), false, 'после done диалог закрылся')
  assert.equal(dialog.getState().open, false)

  // Отдельный сценарий по умолчанию: без галки deleteFiles:false.
  deleteCalls = 0
  dialog.setState({
    open: true,
    target: { sessionId: 'session-y', displayTitle: 'Вторая' },
    step: 'word',
    draft: 'delete',
    info: dialogInfo(),
    error: null,
    busy: false,
  })
  tree = render()
  assert.equal(fileCheckbox().props.checked, false, 'новая сессия — галка снова снята')
  yesButton().props.onClick()
  await flushAsync()
  calls = postCalls(client, '/api/session-delete/delete')
  body = JSON.parse(calls[calls.length - 1].body)
  assert.equal(body.sessionId, 'session-y')
  assert.equal(body.deleteFiles, false, 'без opt-in файлы не удаляются')
})

test('диалог удаления: HTTP 200 с ok:false/overall:partial показывает слои, message и «Повторить»', async () => {
  let deleteCalls = 0
  const { client, render, dialog } = dialogClient(async (call) => {
    if (call.url === '/api/session-delete/delete') {
      deleteCalls += 1
      if (deleteCalls === 1) {
        // Так host отвечает, когда локально/зеркало/primary удалены, а резерв недоступен.
        return {
          ok: false,
          overall: 'partial',
          code: 'delete/partial',
          jobId: 'job-del-10',
          message: 'удаление не завершено: Резервный канал: не заданы логин и пароль приложения Яндекс.Диска',
          layers: {
            ledger: { status: 'done', count: 1 },
            local: { status: 'skipped', reason: 'skipLocal' },
            mirror: { status: 'done', count: 1 },
            primary: { status: 'done' },
            secondary: { status: 'failed', error: 'не заданы логин и пароль приложения Яндекс.Диска' },
            attachments: { status: 'done', count: 0 },
            history: { status: 'skipped' },
          },
        }
      }
      return {
        ok: true,
        overall: 'partial',
        alreadyDeleted: true,
        code: 'delete/partial',
        jobId: 'job-del-10',
        message: 'сессия уже удалена — очистка резерва не подтверждена',
        layers: {
          local: { status: 'skipped' },
          mirror: { status: 'done' },
          primary: { status: 'done' },
          secondary: { status: 'failed', error: 'нет связи' },
        },
      }
    }
    return undefined
  })
  dialog.setState({
    open: true,
    target: { sessionId: 'session-x', displayTitle: 'Приветствие' },
    step: 'word',
    draft: 'delete',
    info: dialogInfo(),
    error: null,
    busy: false,
  })
  let tree = render()
  const yesButton = () => walk(tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Да')
  yesButton().props.onClick()
  await flushAsync()
  tree = render()
  const text = textOf(tree)
  assert.match(text, /Удаление не завершено/, 'не голый HTTP 409, а экран результата')
  assert.match(text, /Резервный канал.*ошибка.*логин и пароль/)
  assert.match(text, /удаление не завершено: Резервный канал/, 'понятное message показано пользователю')
  assert.equal(text.includes('HTTP 409'), false)
  const layers = walk(tree).filter((node) => classNameOf(node) === 'dshsd-layer')
  assert.deepEqual(layers.map((layer) => [layer.props['data-layer'], layer.props['data-status']]), [
    ['local', 'skipped'], ['mirror', 'done'], ['primary', 'done'], ['secondary', 'failed'], ['attachments', 'done'], ['history', 'skipped'], ['ledger', 'done'],
  ])
  const retry = walk(tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Повторить')
  assert.ok(retry, '«Повторить» есть и при ok:false в 200-ответе')
  retry.props.onClick()
  await flushAsync()
  tree = render()
  assert.equal(postCalls(client, '/api/session-delete/delete').length, 2, 'повтор отправил второй POST')
  assert.equal(deleteCalls, 2, 'повтор ушёл на host')
  assert.match(textOf(tree), /Уже удалено/, 'повтор узнан по alreadyDeleted')
  assert.match(textOf(tree), /нет связи/)
})

test('фоновое удаление: диалог закрывается сразу, виден индикатор, результат открывается сам', async () => {
  let jobId = ''
  let statusMode = 'running'
  const statusCalls = []
  const { client, render, dialog } = dialogClient(async (call) => {
    if (call.url === '/api/session-delete/delete') {
      const body = JSON.parse(call.body)
      jobId = body.jobId
      return { ok: true, background: true, jobId, status: 'running' }
    }
    if (call.url === '/api/session-delete/status') {
      const body = JSON.parse(call.body)
      statusCalls.push(body)
      if (statusMode === 'running') return { ok: true, jobId, status: 'running', stage: 'deleting' }
      return {
        ok: true,
        jobId,
        status: 'done',
        result: {
          ok: true,
          overall: 'done',
          jobId,
          title: 'Рабочая сессия',
          message: 'сессия удалена навсегда',
          secondaryQueued: true,
          layers: {
            ledger: { status: 'done', count: 1 },
            local: { status: 'skipped' },
            mirror: { status: 'done' },
            primary: { status: 'done' },
            secondary: { status: 'queued', count: 1 },
            attachments: { status: 'done' },
            history: { status: 'done' },
          },
        },
      }
    }
    return undefined
  })
  dialog.setState({
    open: true,
    target: { sessionId: 'session-x', displayTitle: 'Рабочая сессия' },
    step: 'word',
    draft: 'delete',
    info: dialogInfo(),
    error: null,
    busy: false,
  })
  let tree = render()
  walk(tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Да').props.onClick()
  await flushAsync()
  const deleteCalls = postCalls(client, '/api/session-delete/delete')
  assert.equal(deleteCalls.length, 1)
  const sent = JSON.parse(deleteCalls[0].body)
  assert.equal(sent.background, true, 'клиент просит фоновый режим')
  assert.match(sent.jobId, /^bg-/, 'клиент заранее задаёт jobId, чтобы пережить перезагрузку')
  assert.equal(jobId, sent.jobId)
  assert.equal(statusCalls.length >= 1, true, 'статус опрашивается сразу после запуска')
  assert.equal(statusCalls[0].jobId, jobId)
  assert.equal(dialog.getState().busy, false)

  // Диалог закрыт, работа не блокируется; внизу только неблокирующий индикатор.
  tree = render()
  assert.equal(walk(tree).some((node) => node.props?.role === 'alertdialog'), false, 'блокирующий диалог закрыт')
  const notice = walk(tree).find((node) => node.props?.['data-background-job'] !== undefined)
  assert.ok(notice, 'индикатор фонового удаления виден')
  assert.equal(notice.props.role, 'status')
  assert.equal(notice.props['data-background-job'], jobId)
  assert.match(textOf(notice), /Удаление «Рабочая сессия» идёт в фоне/)
  assert.match(textOf(notice), /результатом откроется автоматически/)
  assert.equal(client.calls.some((call) => call.url === '/api/session-delete/status'), true)

  // Host закончил: окно результата возвращается само, даже если пользователь
  // ничего не нажимал. Слой резерва честно помечен «в фоне».
  statusMode = 'done'
  await client.exported.__test.deleteDialog.pollBackground()
  tree = render()
  const modal = walk(tree).find((node) => node.props?.role === 'alertdialog')
  assert.ok(modal, 'окно результата открылось автоматически')
  const text = textOf(modal)
  assert.match(text, /Удалено навсегда/)
  assert.match(text, /Удаление завершено/)
  const layers = walk(modal).filter((node) => classNameOf(node) === 'dshsd-layer')
  assert.deepEqual(layers.map((layer) => [layer.props['data-layer'], layer.props['data-status']]), [
    ['local', 'skipped'], ['mirror', 'done'], ['primary', 'done'], ['secondary', 'queued'],
    ['attachments', 'done'], ['history', 'done'], ['ledger', 'done'],
  ])
  assert.match(textOf(layers[3]), /Резервный канал.*в фоне/)
  assert.equal(walk(modal).some((node) => node.type === 'button' && textOf(node).trim() === 'Повторить'), false, 'для done нет «Повторить»')
  const close = walk(modal).find((node) => node.type === 'button' && textOf(node).trim() === 'Закрыть')
  assert.ok(close, 'у успешного результата есть «Закрыть»')
  close.props.onClick()
  tree = render()
  assert.equal(walk(tree).some((node) => node.props?.role === 'alertdialog'), false)
  assert.equal(walk(tree).some((node) => node.props?.['data-background-job'] !== undefined), false)
  assert.equal(dialog.getState().background, null)
  client.exported.__test.deleteDialog.stopBackgroundPolling()
})
