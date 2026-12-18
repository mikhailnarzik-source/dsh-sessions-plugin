/**
 * UI центра конфликтов и строки состояния/backoff в панели синхронизации.
 *
 * Клиент собирается в client.js esbuild'ом и грузится в поддельное окно (как
 * client-render.test.mjs). Проверяем то, что видит пользователь:
 * - блок «Конфликты» скрыт при 0 и появляется при открытых конфликтах;
 * - у каждого конфликта видны проект, причина, дата, пометка pullOnly и три
 *   кнопки «Оставить моё» / «Взять из зеркала» / «Создать копию» с обработчиками;
 * - «Взять из зеркала» требует подтверждения (чистая функция решения);
 * - чип «конфликты: N» в шапке панели;
 * - строка автоматизации показывает «повтор через X» при backoff и «выключена»
 *   при paused;
 * - подписи неизвестных кодов не теряются.
 *
 * Запуск: node --import ./test/setup.mjs --test test/conflicts-ui.test.mjs
 */
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLabels } from '../lib/labels.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

let loaded
globalThis.window = { __ModuleLoader__: { load: (entry) => { loaded = entry } } }
globalThis.document = {
  documentElement: { style: {}, dataset: {} },
  body: {},
  createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
  head: { appendChild: () => {} },
}

// eslint-disable-next-line no-new-func
new Function(source)()
assert.equal(loaded?.id, 'dsh-sessions', 'client.js — плагин dsh-sessions')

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

const dictionaries = {}
const registrations = []
const ctx = {
  effect: (fn) => { fn() },
  locale: {
    bind: (ns) => (key) => dictionaries[ns]?.ru?.[key] ?? key,
    subscribe: () => () => {},
    register: (ns, localeOrDict, maybeDict) => { dictionaries[ns] = maybeDict ?? localeOrDict },
  },
  slots: {
    inject: (name, register) => { register() },
    register: (options, component) => { registrations.push({ options, component }) },
  },
}

const exported = loaded.factory((id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`неожиданный require: ${id}`)
})
exported.apply(ctx)
const testApi = exported.__test
assert.ok(testApi, 'тестовые крючки клиента доступны')

const main = registrations.find(entry => entry.options.name === 'main' && entry.options.key === 'dsh-sessions')
assert.ok(main, 'страница панели зарегистрирована')

// --- раскрытие дерева без настоящего React ---------------------------------

const resolveNode = (node) => {
  let current = node
  for (let step = 0; step < 40; step += 1) {
    if (current === null || current === undefined || typeof current !== 'object') return current
    if (typeof current.type !== 'function') break
    const children = current.children ?? []
    const props = {
      ...current.props,
      children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
    }
    current = current.type.prototype && typeof current.type.prototype.render === 'function'
      ? new current.type(props).render()
      : current.type(props)
  }
  if (current === null || current === undefined || typeof current !== 'object') return current
  const flat = []
  const push = (child) => {
    if (Array.isArray(child)) child.forEach(push)
    else flat.push(child)
  }
  ;(current.children ?? []).forEach(push)
  return { type: current.type, props: current.props ?? {}, children: flat.map(resolveNode) }
}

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

/** Базовое /state: конфликтов нет. */
const baseState = {
  ok: true,
  ready: true,
  labels: buildLabels(),
  config: {
    backend: 'folder',
    remote: '',
    repoDir: 'C:\\mirror',
    projectPath: 'C:\\work\\alpha',
    projectId: 'alpha',
    pullOnly: false,
    projects: [
      { id: 'alpha', path: 'C:\\work\\alpha', title: 'alpha', pullOnly: false },
      { id: 'harness', path: 'J:\\Harness', title: 'harness', pullOnly: true },
    ],
  },
  status: { local: 2, mirror: 2, onlyLocal: 0, onlyMirror: 0 },
  checks: [],
  external: { found: false },
  metrics: null,
  history: [],
  lastRun: { at: new Date().toISOString(), ok: true, message: 'ok' },
  automation: {
    enabled: true,
    running: false,
    state: 'idle',
    backoff: { attempts: 0, delayMs: 0, nextAt: null, retryInMs: 0, lastError: '' },
    settings: { pullIntervalMinutes: 15, pushMinIntervalMinutes: 5 },
  },
  conflicts: { open: 0, resolved: 0, total: 0, badgeIds: [], items: [] },
}

const conflictView = (items, extra = {}) => ({
  open: items.length,
  resolved: 0,
  total: items.length,
  badgeIds: items.filter(item => item.pullOnly !== true).map(item => item.id),
  items,
  ...extra,
})

const openConflict = {
  id: 'session-abcdef123456',
  title: 'Плагин Задача',
  projectId: 'alpha',
  kind: 'divergence',
  message: 'хвосты разошлись: обе стороны дописали разное',
  localTail: 5120,
  remoteTail: 4096,
  ownerDevice: '',
  pullOnly: false,
  at: '2026-12-03T18:20:00.000Z',
}

const renderPanel = async (state) => {
  testApi.setHostState(state)
  await new Promise(resolve => setTimeout(resolve, 30))
  return walk(resolveNode(main.component({})))
}

// --- 1. блок скрыт при 0 ----------------------------------------------------

test('центр конфликтов скрыт, пока открытых конфликтов нет', async () => {
  const nodes = await renderPanel(baseState)
  const block = nodes.find(node => node.props?.className === 'dshs-conflicts')
  assert.equal(block, undefined, 'при 0 блок не рисуется')
  const text = nodes.map(textOf).join('\n')
  assert.equal(text.includes('Конфликты'), false, 'и заголовка «Конфликты» нет')
})

// --- 2. блок с конфликтом и кнопками ---------------------------------------

test('центр конфликтов: число, проект, причина, дата и три действия', async () => {
  const nodes = await renderPanel({
    ...baseState,
    conflicts: conflictView([openConflict]),
  })
  const block = nodes.find(node => node.props?.className === 'dshs-conflicts')
  assert.ok(block, 'блок «Конфликты» появился')
  assert.equal(block.type, 'section', 'блок — отдельная секция карточки')
  const blockText = textOf(block)
  assert.match(blockText, /Конфликты/)
  assert.match(blockText, /Плагин Задача/, 'человеческое название вместо голого id')
  assert.doesNotMatch(blockText, /abcdef123456/, 'технический id не показывается в заголовке')
  assert.match(blockText, /1/, 'число открытых конфликтов')
  assert.match(blockText, /alpha/, 'проект конфликта')
  assert.match(blockText, /расхождение версий/, 'человеческая причина')
  assert.match(blockText, /03\.12/, 'дата конфликта')
  assert.match(blockText, /хвосты разошлись/, 'сообщение приёма')
  const row = walk(block).find(node => node.props?.className === 'dshs-conflict-row')
  assert.ok(row, 'строка конфликта')
  assert.equal(
    walk(block).find(node => node.props?.className === 'dshs-conflict-details'),
    undefined,
    'старая запись без полей деталей рисуется как раньше',
  )
  const buttons = walk(row).filter(node => node.type === 'button')
  assert.deepEqual(
    buttons.map(button => textOf(button).trim()),
    ['Оставить моё', 'Взять из зеркала', 'Создать копию'],
    'три кнопки разрешения в ожидаемом порядке',
  )
  for (const button of buttons) assert.equal(typeof button.props.onClick, 'function', 'у кнопки есть обработчик')
  // Первый клик по «Взять из зеркала» не должен сразу перезаписывать данные.
  const decision = testApi.conflictActionNeedsConfirm('', openConflict, 'remote')
  assert.equal(decision.perform, false, 'remote сначала просит подтверждение')
  assert.equal(decision.confirmKey, testApi.conflictKeyOf(openConflict))
  const confirmed = testApi.conflictActionNeedsConfirm(decision.confirmKey, openConflict, 'remote')
  assert.equal(confirmed.perform, true, 'второй клик выполняет')
  assert.equal(testApi.conflictActionNeedsConfirm('', openConflict, 'local').perform, true, 'local без подтверждения')
  assert.equal(testApi.conflictActionNeedsConfirm('', openConflict, 'fork').perform, true, 'fork без подтверждения')
})

test('центр конфликтов: карточка показывает счётчики веток, последние события и последствия действий', async () => {
  const detailed = {
    ...openConflict,
    localTail: 1024,
    remoteTail: 2048,
    baseEvents: 806,
    localEvents: 808,
    remoteEvents: 809,
    localAdded: 2,
    remoteAdded: 3,
    originDevice: 'device-laptop',
    originAt: '2026-12-18T08:51:30.000Z',
    lastLocal: { type: 'user/message', at: '2026-12-18T08:55:00.000Z', preview: 'Продолжи' },
    lastRemote: { type: 'tool/call', at: '2026-12-18T08:51:00.000Z', preview: 'bash ls' },
  }
  const nodes = await renderPanel({ ...baseState, conflicts: conflictView([detailed]) })
  const block = nodes.find(node => node.props?.className === 'dshs-conflicts')
  assert.ok(block, 'блок конфликта показан')
  const text = textOf(block)
  assert.match(text, /Общих событий: 806\. Локально добавлено: 2 \(всего 808\)\. В зеркале добавлено: 3 \(всего 809\)\./)
  assert.match(text, /Локально последнее: сообщение пользователя/)
  assert.match(text, /«Продолжи»/)
  assert.match(text, /В зеркале последнее: вызов инструмента/)
  assert.match(text, /«bash ls»/)
  assert.match(text, /Зеркало отправлено с устройства device-laptop/)
  assert.match(text, /«Оставить моё» — локальная версия останется, зеркало не изменится\./)
  assert.match(text, /«Взять из зеркала» — сначала бэкап, затем замена локальной\./)
  assert.match(text, /«Создать копию» — версия из зеркала станет отдельной сессией\./)
  const details = walk(block).find(node => node.props?.className === 'dshs-conflict-details')
  assert.ok(details, 'блок деталей расхождения есть')
})

test('центр конфликтов: чип в шапке панели', async () => {
  const nodes = await renderPanel({ ...baseState, conflicts: conflictView([openConflict]) })
  const header = nodes.find(node => node.type === 'header')
  assert.ok(header, 'шапка панели есть')
  const chip = walk(header).find(node => String(node.props?.className ?? '').includes('dshs-conflicts-chip'))
  assert.ok(chip, 'чип конфликтов в шапке')
  assert.match(textOf(chip), /конфликты: 1/)
  // При 0 чипа нет.
  const cleared = await renderPanel(baseState)
  const clearedHeader = cleared.find(node => node.type === 'header')
  assert.equal(
    walk(clearedHeader).find(node => String(node.props?.className ?? '').includes('dshs-conflicts-chip')),
    undefined,
  )
})

test('центр конфликтов: pullOnly-конфликт помечен и не красит сессию', async () => {
  const nodes = await renderPanel({
    ...baseState,
    conflicts: conflictView([{ ...openConflict, projectId: 'harness', pullOnly: true }]),
  })
  const block = nodes.find(node => node.props?.className === 'dshs-conflicts')
  const blockText = textOf(block)
  assert.match(blockText, /только приём/, 'пометка проекта «только приём»')
  const row = walk(block).find(node => node.props?.className === 'dshs-conflict-row')
  assert.ok(row, 'строка pullOnly-конфликта показана')
  assert.equal(nodes.some(node => node.props?.className === 'dshs-conflict-pullonly'), true)
  const state = testApi.readHostState()
  assert.deepEqual(state.conflicts.badgeIds, [], 'pullOnly не попадает в badgeIds')
})

// --- 3. строка состояния автоматизации и backoff ---------------------------

test('панель: строка automation показывает backoff «повтор через X»', async () => {
  const nodes = await renderPanel({
    ...baseState,
    automation: {
      ...baseState.automation,
      state: 'backoff',
      lastError: 'fetch failed',
      backoff: { attempts: 2, delayMs: 120_000, nextAt: Date.now() + 115_000, retryInMs: 115_000, lastError: 'fetch failed' },
    },
  })
  const text = nodes.map(textOf).join('\n')
  assert.match(text, /повтор через 2 мин/, 'панель говорит, когда будет повтор')
  assert.match(text, /ошибок подряд: 2/)
  assert.match(text, /ошибка: fetch failed/)
  const pure = testApi.automationStateLine({
    enabled: true,
    state: 'backoff',
    lastError: 'fetch failed',
    backoff: { attempts: 1, delayMs: 60_000, nextAt: 0, retryInMs: 45_000, lastError: 'fetch failed' },
    settings: { pullIntervalMinutes: 15, pushMinIntervalMinutes: 5 },
  })
  assert.match(pure, /повтор через 45 с/, 'меньше минуты — в секундах')
})

test('панель: automation states paused/error/running/idle', () => {
  const base = {
    enabled: true,
    state: 'idle',
    backoff: { attempts: 0, delayMs: 0, nextAt: null, retryInMs: 0, lastError: '' },
    settings: { pullIntervalMinutes: 15, pushMinIntervalMinutes: 5 },
  }
  assert.match(testApi.automationStateLine({ ...base, state: 'paused' }), /выключена/)
  assert.match(testApi.automationStateLine({ ...base, enabled: false }), /выключена/)
  assert.match(testApi.automationStateLine({ ...base, state: 'running' }), /выполняется/)
  assert.match(testApi.automationStateLine({ ...base, state: 'error', lastError: 'boom' }), /ошибка — повтор не запланирован/)
  assert.match(testApi.automationStateLine({ ...base, state: 'error', lastError: 'boom' }), /ошибка: boom/)
  assert.equal(testApi.formatRetryDelay(0), 'сейчас')
  assert.equal(testApi.formatRetryDelay(30_000), '30 с')
  assert.equal(testApi.formatRetryDelay(125_000), '3 мин')
  assert.equal(testApi.automationStateLine(null), '')
})

// --- 4. подписи кодов -------------------------------------------------------

test('подписи конфликтов: известные коды и fallback на неизвестный', () => {
  assert.equal(testApi.conflictKindLabel('rule-owner'), 'правило владельца')
  assert.equal(testApi.conflictKindLabel('forbid-fork'), 'запрет развилки')
  assert.equal(testApi.conflictKindLabel('divergence'), 'расхождение версий')
  assert.equal(testApi.conflictKindLabel('integrity'), 'повреждённая копия')
  assert.equal(testApi.conflictKindLabel('mystery'), 'mystery', 'неизвестный код показывается как есть')
  assert.equal(testApi.conflictKindLabel(''), 'расхождение')
  assert.equal(testApi.conflictResolutionLabel('remote'), 'принята версия из зеркала')
})
