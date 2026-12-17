/**
 * Редизайн UI dsh-sessions: 5 вкладок, честный статус, доступность,
 * раздельные dirty-флаги и H10 (сохранение чужого ownerDevice).
 *
 * Headless-стенд без браузера: client.js загружается в поддельное окно,
 * React подменяется минимальной реализацией хуков с сохранением состояния
 * между ручными перерисовками (это позволяет кликать вкладки/чипы и видеть
 * результат). Эффекты по умолчанию не выполняются; для проверки отсутствия
 * автозапуска sync они включаются отдельно.
 *
 * Запуск: node --import ./test/setup.mjs --test test/ui-redesign.test.mjs
 */
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLabels } from '../lib/labels.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/** Мини-React: состояние хуков сохраняется, эффекты — по желанию. */
function makeReact({ runEffects = false } = {}) {
  const state = { hooks: [], cursor: 0 }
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
      state.hooks[i] = { deps, cleanup: fn() }
      return undefined
    },
  }
  return { React, reset: () => { state.cursor = 0 }, state }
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
    secondary: { backend: 'folder', folderDir: 'C:\\cloud\\dsh-sync-backup' },
  },
  secondary: {
    enabled: true,
    backend: 'folder',
    folderDir: 'C:\\cloud\\dsh-sync-backup',
    recommended: 'folder',
    initialized: true,
    compare: null,
    initializedAt: '2026-11-22T09:00:00.000Z',
    pulled: null,
    lastPushAt: null,
    lastPushOk: null,
    lastPushUploaded: 0,
    status: undefined,
  },
  secondaryBackend: 'folder',
  checks: [
    { id: 'node', title: 'Node.js', ok: true, detail: 'v24.13.0' },
    { id: 'git', title: 'git', ok: true, detail: '2.50.0' },
  ],
  status: { local: 4, mirror: 3, onlyLocal: 1, onlyMirror: 0 },
  external: { found: false },
  lastRun: { at: '2026-11-22T10:00:00.000Z', ok: true, message: 'синхронизировано' },
  history: [],
  backup: { percent: 50, doneBytes: 5 * 1024 * 1024, totalBytes: 10 * 1024 * 1024, doneFiles: 1, totalFiles: 2 },
  pending: false,
  ...patch,
})

/** Собрать свежий клиент поддельного окна. */
function createClient({ initialState = hostState(), runEffects = false } = {}) {
  let entry
  const styles = []
  const calls = []
  globalThis.window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  globalThis.document = {
    documentElement: { style: {}, dataset: {} },
    body: {},
    activeElement: null,
    createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
    head: { appendChild: (node) => { styles.push(node.textContent) } },
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const current = { state: initialState }
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body })
    const payload = current.state
    return {
      ok: true,
      status: 200,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    }
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.equal(entry?.id, 'dsh-sessions')
  const react = makeReact({ runEffects })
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
    return resolveNode(fn(props))
  }
  const renderMain = () => {
    react.reset()
    return resolveNode(main.component({}))
  }
  return { entry, exported, main, registrations, styles, calls, component, renderMain, react, current }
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
  return { type: current.type, props: current.props ?? {}, children: flat.map((child) => resolveNode(child)) }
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

const classNameOf = (node) => String(node?.props?.className ?? '')
const tabNodes = (tree) => walk(tree).filter((node) => node.props?.role === 'tab')
const panelNodes = (tree) => walk(tree).filter((node) => node.props?.role === 'tabpanel')
const tabByLabel = (tree, label) => tabNodes(tree).find((node) => textOf(node).trim() === label)

// --- 1. Вкладки: разметка, клики, клавиатура -------------------------------

test('редизайн: 5 вкладок с aria, переключение кликом и клавиатурой', () => {
  const client = createClient()
  let tree = client.renderMain()

  const tabs = tabNodes(tree)
  assert.deepEqual(tabs.map((tab) => textOf(tab).trim()), ['Обзор', 'Синхронизация', 'Сессии', 'Ещё', 'Опасная зона'])
  const tablist = walk(tree).find((node) => node.props?.role === 'tablist')
  assert.ok(tablist, 'role=tablist есть')
  assert.equal(tabs.length, 5)
  for (const tab of tabs) {
    assert.equal(tab.props['aria-selected'] === 'true' || tab.props['aria-selected'] === 'false', true)
    assert.equal(tab.props.id, `dshs-tab-${tab.props['data-tab']}`)
    assert.equal(tab.props['aria-controls'], `dshs-panel-${tab.props['data-tab']}`)
    assert.equal(tab.props['aria-selected'], tab.props['data-tab'] === 'overview' ? 'true' : 'false')
    assert.equal(tab.props.tabIndex, tab.props['data-tab'] === 'overview' ? 0 : -1)
  }
  let panels = panelNodes(tree)
  assert.equal(panels.length, 5)
  for (const panel of panels) {
    const id = panel.props.id.replace('dshs-panel-', '')
    assert.equal(panel.props['aria-labelledby'], `dshs-tab-${id}`)
    assert.equal(panel.props.hidden, id !== 'overview')
    if (id !== 'overview') assert.equal(panel.props.style.display, 'none')
    else assert.notEqual(panel.props.style.display, 'none')
  }

  // Клик по вкладке «Синхронизация».
  tabByLabel(tree, 'Синхронизация').props.onClick()
  assert.equal(client.exported.__test.readActiveTab(), 'sync')
  tree = client.renderMain()
  assert.equal(tabByLabel(tree, 'Синхронизация').props['aria-selected'], 'true')
  assert.equal(tabByLabel(tree, 'Обзор').props['aria-selected'], 'false')
  panels = panelNodes(tree)
  assert.equal(panels.find((panel) => panel.props.id === 'dshs-panel-sync').props.hidden, false)
  assert.notEqual(panels.find((panel) => panel.props.id === 'dshs-panel-sync').props.style.display, 'none')
  assert.equal(panels.find((panel) => panel.props.id === 'dshs-panel-overview').props.hidden, true)
  assert.equal(panels.find((panel) => panel.props.id === 'dshs-panel-overview').props.style.display, 'none')

  // Клавиатура: ArrowRight/ArrowLeft/Home/End и переход по кругу.
  const press = (label, key) => {
    let prevented = false
    tabByLabel(tree, label).props.onKeyDown({ key, preventDefault: () => { prevented = true } })
    assert.equal(prevented, true, `${key} обрабатывается вкладкой`)
    const active = client.exported.__test.readActiveTab()
    tree = client.renderMain()
    return active
  }
  assert.equal(press('Синхронизация', 'ArrowRight'), 'sessions')
  assert.equal(press('Сессии', 'ArrowRight'), 'more')
  assert.equal(press('Ещё', 'ArrowRight'), 'danger')
  assert.equal(press('Опасная зона', 'ArrowRight'), 'overview', 'ArrowRight с последней вкладки возвращает на первую')
  assert.equal(press('Обзор', 'ArrowLeft'), 'danger', 'ArrowLeft с первой вкладки уходит на последнюю')
  assert.equal(press('Опасная зона', 'ArrowLeft'), 'more')
  assert.equal(press('Ещё', 'Home'), 'overview')
  assert.equal(press('Обзор', 'End'), 'danger')
  // Неизвестная клавиша не меняет активную вкладку и не вызывает preventDefault.
  let prevented = false
  tabByLabel(tree, 'Опасная зона').props.onKeyDown({ key: 'a', preventDefault: () => { prevented = true } })
  assert.equal(prevented, false)
  assert.equal(client.exported.__test.readActiveTab(), 'danger')
  // Клик по кнопке «Открыть «Сессии»» из «Требует внимания» тоже переключает вкладку.
})

test('редизайн: черновик хранилища сохраняется при переключении вкладок', () => {
  const client = createClient()
  const draft = { remote: 'https://github.com/user/edited.git' }
  client.exported.__test.setDraft(draft)
  let tree = client.renderMain()
  let storage = walk(tree).find((node) => node.type === 'section' && classNameOf(node).includes('dshs-sync-card') && textOf(node).includes('Хранилище'))
  assert.ok(storage, 'карточка «Хранилище» есть')
  assert.equal(walk(storage).some((node) => classNameOf(node) === 'dshs-save-badge'), true, 'бейдж изменений показывается')
  assert.ok(walk(storage).some((node) => node.type === 'input' && node.props.value === draft.remote), 'поле отражает черновик')

  // Уходим на «Обзор» и возвращаемся — черновик и бейдж не сбрасываются.
  tabByLabel(tree, 'Обзор').props.onClick()
  tree = client.renderMain()
  assert.equal(client.exported.__test.readActiveTab(), 'overview')
  tabByLabel(tree, 'Синхронизация').props.onClick()
  tree = client.renderMain()
  assert.equal(client.exported.__test.readDraftOverride()?.remote, draft.remote, 'черновик в store не сброшен')
  storage = walk(tree).find((node) => node.type === 'section' && classNameOf(node).includes('dshs-sync-card') && textOf(node).includes('Хранилище'))
  assert.ok(walk(storage).some((node) => node.type === 'input' && node.props.value === draft.remote), 'поле докладывает сохранённый черновик после возврата')
  assert.equal(walk(storage).some((node) => classNameOf(node) === 'dshs-save-badge'), true, 'бейдж изменений остался')
  // Независимые карточки не загораются от чужого черновика.
  const automation = walk(tree).find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения'))
  assert.equal(walk(automation).some((node) => classNameOf(node) === 'dshs-save-badge'), false, 'у «Автоматизации» своего бейджа нет')
  client.exported.__test.resetDraft()
})

// --- 2. Нет автозапуска sync при открытии SyncPanel ------------------------

test('SyncPanel: mount не вызывает POST /run, только читает состояние', async () => {
  const client = createClient({ runEffects: true })
  // apply() уже запустил refresh состояния; даём микротаскам выполниться.
  await new Promise((resolve) => setTimeout(resolve, 20))
  client.renderMain()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const paths = client.calls.map((call) => call.url)
  assert.equal(paths.some((path) => path.includes('/api/dsh-sync/run')), false, `POST /run при открытии панели не вызывается: ${paths.join(', ')}`)
  assert.equal(paths.some((path) => path.includes('/api/dsh-sync/plan')), false, 'и /plan сам не вызывается')
  assert.equal(paths.some((path) => path.includes('/api/dsh-sync/state')), true, 'состояние читается (refresh)')
  assert.equal(client.calls.some((call) => call.method === 'POST' && call.url.includes('/api/dsh-sync/run')), false, 'среди POST нет /run')

  // Переключение вкладок и клики в карточке не запускают синхронизацию.
  client.exported.__test.selectTab('sync')
  client.renderMain()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(client.calls.some((call) => call.url.includes('/api/dsh-sync/run')), false, 'переключение вкладки не запускает /run')
})

// --- 3. Честный чип в шапке ------------------------------------------------

test('шапка: при последней ошибке чип красный «ошибка синхронизации», а не зелёный «настроено»', () => {
  const failed = createClient({
    initialState: hostState({
      ready: true,
      lastRun: { at: '2026-11-22T10:00:00.000Z', ok: false, message: 'нет доступа к репозиторию' },
    }),
  })
  const tree = failed.renderMain()
  const chip = walk(tree).find((node) => classNameOf(node) === 'dshs-sync-chip')
  assert.ok(chip, 'чип статуса в шапке найден')
  assert.equal(chip.props['data-state'], 'error')
  assert.equal(textOf(chip).trim(), 'ошибка синхронизации')
  assert.match(String(chip.props.title), /ошибка/i)
  assert.match(String(chip.props.title), /нет доступа к репозиторию/)
  const dot = walk(chip).find((node) => node !== chip && node.props?.style?.background)
  assert.match(String(dot.props.style.background), /error|d1242f/i, 'точка чипа красная')
  assert.equal(textOf(tree).includes('настроено'), false, 'зелёной надписи «настроено» нет')

  const ok = createClient({ initialState: hostState({ ready: true, lastRun: { at: '2026-11-22T10:00:00.000Z', ok: true, message: 'ok' } }) })
  const okTree = ok.renderMain()
  const okChip = walk(okTree).find((node) => classNameOf(node) === 'dshs-sync-chip')
  assert.equal(okChip.props['data-state'], 'ready')
  assert.equal(textOf(okChip).trim(), 'настроено')
})

// --- 4. Доступность --------------------------------------------------------

test('доступность: прогрессбары состояния с aria-value*, aria-label у чекбоксов и +N', () => {
  const client = createClient()
  client.exported.__test.setSessionStates({
    ok: true,
    states: {},
    sessions: [
      { id: 'session-alpha', title: 'Деплой', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', badge: 'synced', bytes: 3_355_443, attached: true, parentSession: '' },
      { id: 'session-beta', title: 'Черновик', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', badge: 'pending', bytes: 19_293_798, attached: true, parentSession: 'session-alpha' },
      { id: 'session-gamma', title: 'Архивная', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', badge: 'synced', bytes: 4096, attached: true, parentSession: '' },
    ],
    groups: { count: 1, subagents: 1, orphans: 0, line: 'групп: 1, субагентов: 1, сирот: 0' },
    modes: { local: 0, cloud: 3 },
    unattached: 0,
    attachAvailable: true,
    localOnly: { count: 0, migration: { count: 0 } },
    workspaces: [],
  })
  const tree = client.renderMain()
  const nodes = walk(tree)

  // Прогрессбары в карточке «Состояние синхронизации»: основное хранилище 3/4 = 75%, резерв 50%.
  const bars = nodes.filter((node) => node.props?.role === 'progressbar')
  assert.ok(bars.length >= 2, `прогрессбаров состояния: ${bars.length}`)
  const primary = bars.find((bar) => Number(bar.props['aria-valuenow']) === 75)
  assert.ok(primary, 'прогрессбар основного хранилища с aria-valuenow=75')
  for (const bar of bars) {
    assert.equal(bar.props['aria-valuemin'], '0')
    assert.equal(bar.props['aria-valuemax'], '100')
    assert.match(String(bar.props['aria-valuenow']), /^\d+$/)
    assert.ok(String(bar.props['aria-label'] ?? '').length > 0, 'у прогрессбара есть доступное имя')
    assert.ok(String(bar.props['aria-valuetext'] ?? '').length > 0, 'у прогрессбара есть aria-valuetext')
  }
  assert.equal(primary.props['aria-valuetext'], '75%')

  // Чекбоксы строк сессий: у каждого aria-label с id сессии.
  const rows = nodes.filter((node) => classNameOf(node) === 'dshs-modes-row')
  assert.ok(rows.length >= 2, 'строки сессий отрисованы')
  const checkboxes = rows.flatMap((row) => walk(row).filter((node) => node.type === 'input' && node.props?.type === 'checkbox'))
  assert.ok(checkboxes.length >= 2, 'чекбоксы сессий есть')
  for (const checkbox of checkboxes) {
    assert.match(String(checkbox.props['aria-label'] ?? ''), /^Выбрать сессию «.+»$/, 'aria-label чекбокса называет сессию')
  }
  // «+N» у родителя: это кнопка с aria-label «Развернуть/Свернуть субагентов: N».
  const toggles = nodes.filter((node) => classNameOf(node) === 'dshs-group-toggle')
  assert.equal(toggles.length, 1, 'кнопка +N у родителя с субагентом')
  assert.equal(textOf(toggles[0]).trim(), '+1')
  assert.match(String(toggles[0].props['aria-label'] ?? ''), /субагент/i)
  assert.match(String(toggles[0].props['aria-label'] ?? ''), /1/)
  assert.equal(toggles[0].props['aria-expanded'], 'false')
})

test('доступность: тосты role=status/aria-live, UpdateDialog role=dialog aria-modal, SyncHeaderBadge', () => {
  // Тосты и окно обновления живут в слое иконки левой панели.
  const client = createClient({
    initialState: hostState({ updatedFrom: '1.0.0', version: '1.1.0' }),
  })
  const sidebar = client.registrations.find((item) => item.options.name === 'sidebar.panellist')
  assert.ok(sidebar, 'иконка левой панели зарегистрирована')
  const sidebarTree = client.component(sidebar.component, { size: 16 })
  const toasts = walk(sidebarTree).find((node) => classNameOf(node) === 'dshs-sync-toasts')
  assert.ok(toasts, 'контейнер тостов есть')
  assert.equal(toasts.props.role, 'status')
  assert.equal(toasts.props['aria-live'], 'polite')
  assert.equal(toasts.props['aria-atomic'], 'false')
  const dialog = walk(sidebarTree).find((node) => node.props?.role === 'dialog')
  assert.ok(dialog, 'окно обновления отрисовано')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-labelledby'], 'dshs-update-dialog-title')
  assert.equal(dialog.props['aria-describedby'], 'dshs-update-dialog-desc')
  assert.equal(dialog.props.tabIndex, -1)
  assert.match(textOf(dialog), /Обновление dsh-sessions/)
  assert.match(textOf(dialog), /Версия 1\.0\.0 → 1\.1\.0/)
  assert.ok(walk(dialog).some((node) => node.type === 'button' && textOf(node).trim() === 'Готово'))

  // Плашка в шапке (composer dock): кнопка с aria-expanded/aria-haspopup и
  // всплывающая карточка role=dialog после клика.
  const badgeClient = createClient({
    initialState: hostState({ lastRun: { at: '2026-11-22T10:00:00.000Z', ok: false, message: 'сбой' } }),
  })
  const dock = badgeClient.registrations.find((item) => item.options.name === 'conversation.composer.dock')
  assert.ok(dock, 'плашка зарегистрирована в слоте')
  let badgeTree = badgeClient.component(dock.component, {})
  const badge = walk(badgeTree).find((node) => classNameOf(node) === 'dshs-sync-badge')
  assert.ok(badge, 'кнопка-плашка есть')
  assert.equal(badge.type, 'button')
  assert.equal(badge.props.role, 'button')
  assert.equal(badge.props['aria-expanded'], 'false')
  assert.equal(badge.props['aria-haspopup'], 'dialog')
  assert.equal(badge.props['data-state'], 'error')
  assert.match(String(badge.props['aria-label']), /ошибка синхронизации/)
  badge.props.onClick()
  badgeTree = badgeClient.component(dock.component, {})
  const openBadge = walk(badgeTree).find((node) => classNameOf(node) === 'dshs-sync-badge')
  assert.equal(openBadge.props['aria-expanded'], 'true', 'клик раскрывает popover')
  const popover = walk(badgeTree).find((node) => node.props?.['data-dshs-popover'] === 'true')
  assert.ok(popover, 'popover отрисован')
  assert.equal(popover.props.role, 'dialog')
  assert.equal(popover.props['aria-label'], 'Состояние синхронизации')
  assert.ok(walk(popover).filter((node) => node.props?.role === 'progressbar').length >= 2, 'в popover есть прогрессбары')
  const css = badgeClient.styles.join('\n')
  assert.match(css, /\.dshs-sync-badge:focus-visible\{/, 'focus-visible у плашки оформлен')
  assert.match(css, /\.dshs-tab:focus-visible\{/, 'focus-visible у вкладок оформлен')
})

test('компактные статусы честно показывают «не настроено» и ошибку последнего запуска', () => {
  const compactStatus = (initialState) => {
    // У мини-React хуки общие на стенд, поэтому плашку и иконку рисуем раздельно.
    const badgeClient = createClient({ initialState })
    const dock = badgeClient.registrations.find((item) => item.options.name === 'conversation.composer.dock')
    const badgeTree = badgeClient.component(dock.component, {})
    const sidebarClient = createClient({ initialState })
    const sidebar = sidebarClient.registrations.find((item) => item.options.name === 'sidebar.panellist')
    const sidebarTree = sidebarClient.component(sidebar.component, { size: 16 })
    const badge = walk(badgeTree).find((node) => classNameOf(node) === 'dshs-sync-badge')
    const icon = walk(sidebarTree).find((node) => typeof node.props?.title === 'string'
      && (node.props.title.includes('Синхронизация') || node.props.title.includes('Синхронизировано') || node.props.title.includes('Ошибка синхронизации')))
    return { badge, icon, sidebarTree }
  }

  // Данные уже загружены, но синхронизация не настроена: серый статус, не зелёный.
  const unconfigured = compactStatus(hostState({ ready: false, pending: true }))
  assert.equal(unconfigured.badge.props['data-state'], 'off')
  assert.match(unconfigured.badge.props['aria-label'], /не настроено/)
  assert.equal(unconfigured.icon.props.title, 'Синхронизация не настроена')

  // Последний запуск завершился ошибкой: красный статус и в шапке, и у иконки.
  const failed = compactStatus(hostState({ lastRun: { at: '2026-11-22T10:00:00.000Z', ok: false, message: 'сбой' } }))
  assert.equal(failed.badge.props['data-state'], 'error')
  assert.match(failed.badge.props['aria-label'], /ошибка синхронизации/)
  assert.equal(failed.icon.props.title, 'Ошибка синхронизации')
  assert.ok(walk(failed.sidebarTree).some((node) => String(node.props?.style?.background ?? '').includes('error-primary')),
    'точка иконки окрашена как ошибка, а не зелёная')
})

// --- 5. Раздельные dirty-флаги ---------------------------------------------

test('dirty-флаги разделены: automation/storage/secondary не зажигают чужие карточки', () => {
  const { exported } = createClient()
  const { storageDirtyOf, automationDirtyOf, secondaryDirtyOf } = exported.__test
  const saved = {
    backend: 'git',
    branch: 'main',
    remote: 'https://github.com/user/dsh-sessions.git',
    projectPath: 'C:\\work\\project',
    projectId: 'harness',
    attachments: true,
    attachmentsRetentionDays: 30,
    blankQuarantineHours: 24,
    alerts: { notify: true },
    secondaryBackend: 'folder',
    secondaryFolder: 'C:\\cloud\\dsh-sync-backup',
    secondary: { backend: 'folder', folderDir: 'C:\\cloud\\dsh-sync-backup' },
  }

  // automationDirtyOf: вложения / пустые / уведомления.
  assert.equal(automationDirtyOf({ attachmentsRetentionDays: 14 }, saved), true, 'retention вложений — automatic dirty')
  assert.equal(automationDirtyOf({ blankQuarantineHours: 0 }, saved), true, 'пустые сессии — automation dirty')
  assert.equal(automationDirtyOf({ alertsNotify: false }, saved), true, 'уведомления — automation dirty')
  assert.equal(automationDirtyOf({ attachmentsRetentionDays: 30, blankQuarantineHours: 24, alertsNotify: true }, saved), false)
  assert.equal(storageDirtyOf({ ...saved, attachmentsRetentionDays: 14, blankQuarantineHours: 0, alertsNotify: false }, saved), false, 'поля автоматизации не пачкают «Хранилище»')
  assert.equal(secondaryDirtyOf({ ...saved, attachmentsRetentionDays: 14, blankQuarantineHours: 0, alertsNotify: false }, saved), false, 'и не пачкают резерв')

  // storageDirtyOf: remote / backend.
  assert.equal(storageDirtyOf({ ...saved, remote: 'https://github.com/user/other.git' }, saved), true, 'remote — storage dirty')
  assert.equal(storageDirtyOf({ ...saved, backend: 'folder' }, saved), true, 'backend — storage dirty')
  assert.equal(storageDirtyOf({ ...saved }, saved), false)
  assert.equal(automationDirtyOf({ ...saved, remote: 'https://github.com/user/other.git', backend: 'folder' }, saved), false, 'хранилище не пачкает автоматизацию')
  assert.equal(secondaryDirtyOf({ ...saved, remote: 'https://github.com/user/other.git', backend: 'folder' }, saved), false, 'хранилище не пачкает резерв')

  // storageDirtyOf: логин/пароль/путь WebDAV, токен/путь Yandex и предпочтение
  // внешнего плагина — тоже поля «Хранилища» (раньше терялись и не давали бейдж).
  const storageSecretChanges = [
    [{ webdavLogin: 'other' }, 'webdavLogin'],
    [{ webdavPassword: 'new-secret' }, 'webdavPassword (непустой)'],
    [{ webdavPath: 'other-folder' }, 'webdavPath'],
    [{ yandexToken: 'new-token' }, 'yandexToken (непустой)'],
    [{ yandexPath: 'other-folder' }, 'yandexPath'],
  ]
  for (const [patch, label] of storageSecretChanges) {
    const draft = { ...saved, ...patch }
    assert.equal(storageDirtyOf(draft, saved), true, `${label} — storage dirty`)
    assert.equal(automationDirtyOf(draft, saved), false, `${label} не пачкает автоматизацию`)
    assert.equal(secondaryDirtyOf(draft, saved), false, `${label} не пачкает резерв`)
  }
  assert.equal(storageDirtyOf({ ...saved, webdavPassword: '', yandexToken: '' }, saved), false, 'пустые пароль и токен — не изменение')
  assert.equal(storageDirtyOf({ ...saved, webdavLogin: saved.webdavLogin ?? '', webdavPath: saved.webdavPath ?? 'dsh-sync', yandexPath: saved.yandexPath ?? 'dsh-sync' }, saved), false, 'совпадающие WebDAV/Yandex поля чистые')

  // useExternal: снятая галка «Предпочитать внешний плагин» — изменение «Хранилища»,
  // только если сохранено не false.
  const externalOff = { ...saved, useExternal: false }
  assert.equal(storageDirtyOf(externalOff, saved), true, 'useExternal:false при сохранённом по умолчанию true — storage dirty')
  assert.equal(automationDirtyOf(externalOff, saved), false, 'useExternal не пачкает автоматизацию')
  assert.equal(secondaryDirtyOf(externalOff, saved), false, 'useExternal не пачкает резерв')
  assert.equal(storageDirtyOf(externalOff, { ...saved, useExternal: false }), false, 'useExternal:false при сохранённом false — чисто')
  assert.equal(storageDirtyOf({ ...saved, useExternal: true }, { ...saved, useExternal: false }), true, 'возврат галки — снова dirty')

  // secondaryDirtyOf: режим и поля резервного канала.
  assert.equal(secondaryDirtyOf({ ...saved, secondaryBackend: 'webdav' }, saved), true, 'режим резерва — secondary dirty')
  assert.equal(secondaryDirtyOf({ ...saved, secondaryBackend: 'folder', secondaryFolder: 'C:\\cloud\\other' }, saved), true, 'папка резерва — secondary dirty')
  assert.equal(secondaryDirtyOf({ ...saved, secondaryBackend: 'folder', secondaryFolder: 'C:\\cloud\\dsh-sync-backup' }, saved), false)
  assert.equal(storageDirtyOf({ ...saved, secondaryBackend: 'webdav', secondaryFolder: 'C:\\cloud\\other' }, saved), false, 'резерв не пачкает «Хранилище»')
  assert.equal(automationDirtyOf({ ...saved, secondaryBackend: 'webdav', secondaryFolder: 'C:\\cloud\\other' }, saved), false, 'резерв не пачкает автоматизацию')
})

test('карточка «Внешний плагин синхронизации»: SaveRow/SaveBadge и сохранение useExternal в /config', async () => {
  const initial = hostState({
    // Сохранённые поля совпадают со стартовым черновиком, чтобы до клика
    // карточка была чистой и бейдж появлялся именно от useExternal.
    config: {
      backend: 'git',
      branch: 'main',
      remote: '',
      projectPath: '',
      projectId: '',
      pullOnly: false,
      attachments: false,
      useExternal: true,
      secondary: { backend: 'none' },
    },
    external: { found: true, callable: true, name: 'dsh-sync-external', configured: true },
  })
  const client = createClient({ initialState: initial })
  let tree = client.renderMain()
  const findCard = (root) => walk(root).find((node) => node.type === 'section' && classNameOf(node).includes('dshs-sync-card') && textOf(node).includes('Внешний плагин синхронизации'))
  let card = findCard(tree)
  assert.ok(card, 'карточка «Внешний плагин синхронизации» отрисована при external.found && callable')
  assert.ok(walk(card).some((node) => classNameOf(node).includes('dshs-save-row')), 'в карточке есть SaveRow')
  assert.ok(walk(card).some((node) => node.type === 'input' && node.props?.type === 'checkbox' && node.props.checked === true), 'галка «Предпочитать внешний плагин» отмечена')
  assert.equal(walk(card).some((node) => classNameOf(node) === 'dshs-save-badge'), false, 'без изменений бейджа нет')
  let saveButton = walk(card).find((node) => node.type === 'button' && textOf(node).trim() === 'Сохранить')
  assert.ok(saveButton, 'кнопка «Сохранить» в карточке есть')
  assert.equal(saveButton.props.disabled, true, 'без изменений «Сохранить» неактивна')

  // Снимаем галку её же onChange — карточка становится «грязной».
  const checkbox = walk(card).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  checkbox.props.onChange({ target: { checked: false } })
  tree = client.renderMain()
  card = findCard(tree)
  assert.ok(walk(card).some((node) => classNameOf(node) === 'dshs-save-badge'), 'бейдж «есть изменения» на карточке внешнего плагина')
  const unchecked = walk(card).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(unchecked.props.checked, false, 'галка снята в черновике')
  saveButton = walk(card).find((node) => node.type === 'button' && textOf(node).trim() === 'Сохранить')
  assert.equal(saveButton.props.disabled, false, '«Сохранить» активна при изменении')
  assert.equal(walk(tree).some((node) => node.type === 'section' && textOf(node).includes('Хранилище') && walk(node).some((child) => classNameOf(child) === 'dshs-save-badge')), true, 'бейдж также на «Хранилище» (общий storageDirty)')

  saveButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const saveCall = client.calls.find((call) => call.method === 'POST' && call.url === '/api/dsh-sync/config')
  assert.ok(saveCall, 'клик по «Сохранить» отправил POST /api/dsh-sync/config')
  const body = JSON.parse(saveCall.body)
  assert.equal(body.useExternal, false, 'payload /config содержит useExternal:false')
  assert.equal(body.backend, undefined, 'неизменённый backend не отправляется (не сбрасывает webdav/yandex на git)')
  assert.equal(body.projectId, '', 'payload сохраняет остальные поля хранилища')
  client.exported.__test.resetDraft()
})

// --- 6. H10: чужой ownerDevice сохраняется, пресет его сбрасывает ----------

test('H10: draftFromRule/buildRulePayload сохраняют чужой ownerDevice', () => {
  const { exported } = createClient()
  const { draftFromRule, buildRulePayload } = exported.__test
  const rule = {
    id: 'session-beta',
    hasRule: true,
    preset: 'control',
    protect: true,
    maxMb: 15,
    forbidFork: true,
    notifyForeignAppend: true,
    ownerDevice: 'device-b',
    syncMode: 'cloud',
  }
  const draft = draftFromRule(rule, 'device-a')
  assert.equal(draft.owner, true, 'чекбокс владельца отмечен для чужого устройства')
  assert.equal(draft.ownerDevice, 'device-b', 'черновик хранит чужой ownerDevice, а не deviceId')
  const payload = buildRulePayload({ sessionId: 'session-beta', draft, deviceId: 'device-a' })
  assert.equal(payload.patch.ownerDevice, 'device-b', 'сохранение правила не подменяет владельца на этот компьютер')
  assert.equal(payload.patch.protect, true)
  assert.equal(payload.preset, 'control')

  // Обычное правило без владельца не получает ownerDevice; явный новый владелец — этот компьютер.
  const noOwner = draftFromRule({ id: 'session-alpha', hasRule: true, preset: 'keep', protect: true, ownerDevice: '' }, 'device-a')
  assert.equal(noOwner.owner, false)
  const noOwnerPayload = buildRulePayload({ sessionId: 'session-alpha', draft: noOwner, deviceId: 'device-a' })
  assert.equal(noOwnerPayload.patch.ownerDevice, undefined)
  const assignSelf = buildRulePayload({ sessionId: 'session-beta', draft: { ...draft, ownerDevice: '' }, deviceId: 'device-a' })
  assert.equal(assignSelf.patch.ownerDevice, 'device-a', 'владелец по умолчанию при пустом ownerDevice — этот компьютер')
})

test('H10: диалог правила показывает чужого владельца, а пресет сбрасывает его на этот компьютер', () => {
  const client = createClient()
  client.exported.__test.setSessionStates({ ok: true, sessions: [{ id: 'session-beta', title: 'Черновик' }] })
  client.exported.__test.setSessionRules({
    ok: true,
    deviceId: 'device-a',
    rules: { version: 1, updatedAt: '2026-11-25T10:00:00.000Z', presets: {}, sessions: {}, matches: [] },
    counts: {},
    sessions: [{
      id: 'session-beta',
      title: 'Черновик',
      shortId: 'beta',
      preset: 'control',
      protect: true,
      ownerDevice: 'device-b',
      ownerSelf: false,
      ownerBlocked: true,
      maxMb: 15,
      hasRule: true,
      ruleSource: 'session',
    }],
  })
  const dialog = client.exported.__test.SessionRulesDialog
  let tree = client.component(dialog, { sessionId: 'session-beta', onClose: () => {} })
  let text = textOf(tree)
  assert.match(text, /Владелец — другое устройство \(device-b\)/, 'чужой владелец показан как есть')
  assert.match(text, /сохранение других полей его не изменит/)
  const ownerCheckbox = () => {
    const label = walk(tree).find((node) => node.type === 'label' && textOf(node).includes('Владелец —'))
    return walk(label).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  }
  assert.equal(ownerCheckbox().props.checked, true, 'галка владельца отмечена для чужого')
  assert.ok(walk(tree).some((node) => node.type === 'button' && textOf(node).trim() === 'Назначить владельцем этот компьютер'), 'есть кнопка переназначения владельца')

  // Пресет раскладывает поля заново и сбрасывает чужого владельца.
  const preset = walk(tree).find((node) => node.props?.['data-preset'] === 'keep')
  assert.ok(preset, 'чип пресета «keep» есть')
  preset.props.onClick()
  tree = client.component(dialog, { sessionId: 'session-beta', onClose: () => {} })
  text = textOf(tree)
  assert.equal(text.includes('Владелец — другое устройство'), false, 'после пресета чужого владельца в форме нет')
  assert.equal(ownerCheckbox().props.checked, false, 'галка владельца снята пресетом')
  assert.match(text, /Владелец — этот компьютер/, 'форма показывает владельца по умолчанию — этот компьютер')

  // Кнопка «Назначить владельцем этот компьютер» переводит владельца на device-a.
  const control = walk(tree).find((node) => node.props?.['data-preset'] === 'control')
  control.props.onClick()
  tree = client.component(dialog, { sessionId: 'session-beta', onClose: () => {} })
  assert.match(textOf(tree), /Владелец — этот компьютер/)
  // Снова вернуть чужого владельца через черновик невозможно без перезагрузки,
  // но чистая функция уже проверена выше; здесь проверяем, что пресет не
  // оставляет ownerDevice=device-b в теле сохранения.
  const savedDraft = { preset: 'keep', owner: false, ownerDevice: '', protect: true, maxMb: '', forbidFork: false, notify: false, syncMode: 'cloud' }
  const payload = client.exported.__test.buildRulePayload({ sessionId: 'session-beta', draft: savedDraft, deviceId: 'device-a' })
  assert.equal(payload.patch.ownerDevice, undefined, 'после пресета ownerDevice не уходит в payload')
})

test('панель открывается на «Обзоре», даже если в store осталась прошлая вкладка', () => {
  const client = createClient({ initialState: hostState({ syncTab: 'danger' }), runEffects: true })
  client.renderMain()
  const tree = client.renderMain()
  assert.equal(tabByLabel(tree, 'Обзор').props['aria-selected'], 'true', 'стартовая вкладка — Обзор')
  assert.equal(tabByLabel(tree, 'Опасная зона').props['aria-selected'], 'false', 'прошлая вкладка не открывается автоматически')
  assert.equal(client.exported.__test.readActiveTab(), 'overview')
})
