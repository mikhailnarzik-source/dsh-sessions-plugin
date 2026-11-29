#!/usr/bin/env node
/**
 * Headless-стенд R3: бейдж «форк» в списке сессий и поле «Хранить вложения в
 * облаке (дней)» в карточке «Хранилище».
 *
 * Собирает docs/screenshots/fork-and-retention-stand.html из РЕАЛЬНОГО
 * собранного client.js: страница рендерится тем же путём, что в headless-тестах
 * (минимальный React + __test-крючки), стили — реальный BASE_CSS. Своей копии
 * вёрстки в стенде нет: видно ровно то, что нарисует плагин.
 *
 * Запуск: node tools/build-client.mjs && node tools/fork-stand.mjs
 * Затем docs/screenshots/fork-and-retention-stand.html — скриншоты в тёмной и
 * светлой теме (Playwright MCP или CDP).
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildLabels } from '../lib/labels.mjs'
import { BASE_CSS } from '../src/client/styles.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = join(ROOT, 'docs', 'screenshots', 'fork-and-retention-stand.html')

// --- загрузка реального client.js (как в test/client-render.test.mjs) -------
const source = await readFile(join(ROOT, 'client.js'), 'utf8')
let loaded
globalThis.window = { __ModuleLoader__: { load: (entry) => { loaded = entry } } }
const styles = []
globalThis.document = {
  documentElement: { style: {}, dataset: {} },
  body: {},
  createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
  head: { appendChild: (node) => { styles.push(node.textContent) } },
}
globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
}
// eslint-disable-next-line no-new-func
new Function(source)()
if (typeof loaded?.factory !== 'function') throw new Error('client.js: фабрика не загружена')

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
  useRef: (initial) => ({ current: initial ?? null }),
}
const requireStub = (id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`неожиданный require: ${id}`)
}

const labels = buildLabels()
const registrations = []
const dictionaries = {}
const ctx = {
  effect: (fn) => { fn() },
  locale: {
    bind: (ns) => (key) => dictionaries[ns]?.ru?.[key] ?? key,
    subscribe: () => () => {},
    register: (ns, localeOrDict, maybeDict) => {
      dictionaries[ns] = maybeDict ?? localeOrDict
    },
  },
  slots: {
    inject: (name, register) => { register() },
    register: (options, component) => { registrations.push({ options, component }) },
  },
}
const exported = loaded.factory(requireStub)
exported.apply(ctx)
const main = registrations.find((entry) => entry.options.name === 'main' && entry.options.key === 'dsh-sessions')
if (main === undefined) throw new Error('главная страница не зарегистрирована')

// --- состояние: форки в списке + сохранённый срок вложений -----------------
const PROJECT_PATH = 'C:\\work\\harness'
const sessions = [
  {
    id: 'session-parent-1111', title: 'Релиз 1.1.2: сборка и проверки', shortId: '1111…aaaa',
    projectId: 'harness', path: PROJECT_PATH, mode: 'cloud', state: 'green', badge: 'synced',
    attached: true, parentSession: '', groupId: 'session-parent-1111', children: [],
    childrenCount: 0, childrenMissing: [], childrenMissingCount: 0, orphan: false, groupSize: 1,
    bytes: 8_178_892, syncedAt: '2026-11-29T15:16:00.000Z', isFork: false, forkOf: '',
  },
  {
    id: 'session-fork-2222', title: 'Релиз 1.1.2 — ветка с правками', shortId: '2222…bbbb',
    projectId: 'harness', path: PROJECT_PATH, mode: 'cloud', state: 'green', badge: 'synced',
    attached: true, parentSession: '', groupId: 'session-fork-2222', children: [], childrenCount: 0,
    childrenMissing: [], childrenMissingCount: 0, orphan: false, groupSize: 1, bytes: 3_145_728,
    syncedAt: '2026-11-29T15:20:00.000Z', isFork: true, forkOf: 'session-parent-1111',
  },
  {
    id: 'session-native-fork-3333', title: 'Эксперимент с форком', shortId: '3333…cccc',
    projectId: 'harness', path: PROJECT_PATH, mode: 'cloud', state: 'orange', badge: 'pending',
    attached: true, parentSession: '', groupId: 'session-native-fork-3333', children: [],
    childrenCount: 0, childrenMissing: [], childrenMissingCount: 0, orphan: false, groupSize: 1,
    bytes: 1_048_576, syncedAt: '2026-11-28T09:05:00.000Z', isFork: true, forkOf: '',
  },
]
const hostState = {
  ok: true,
  ready: true,
  mode: 'builtin',
  labels,
  config: {
    backend: 'git',
    remote: 'https://github.com/user/dsh-sessions.git',
    branch: 'main',
    repoDir: 'C:\\Users\\me\\.dsh\\dsh-sync\\repo',
    attachments: true,
    attachmentsRetentionDays: 14,
    useExternal: true,
    profile: { enabled: true, autoApply: false },
    workspace: { enabled: true },
    projectId: 'harness',
    projectPath: PROJECT_PATH,
    sync: { autoPrune: false },
    secondary: { backend: 'none' },
  },
  checks: [
    { id: 'node', title: 'Node.js', ok: true, detail: 'v24.13.0' },
    { id: 'git', title: 'git', ok: true, detail: '2.50.0' },
    { id: 'project', title: 'Папка проекта', ok: true, detail: PROJECT_PATH },
    { id: 'remote', title: 'Репозиторий зеркала', ok: true, detail: 'доступен' },
  ],
  status: { local: 3, mirror: 3, onlyLocal: 0, onlyMirror: 0, subagents: 0, subagentsAvailable: 0, groups: 0, orphans: 0, groupLine: 'групп: 0, субагентов: 0' },
  external: { found: false },
  lastRun: { at: '2026-11-29T15:16:00.000Z', ok: true, message: 'синхронизировано' },
  history: [],
  backup: { percent: 100 },
  pending: false,
  modes: { local: 0, cloud: 3 },
  groups: { count: 0, subagents: 0, orphans: 0, line: 'групп: 0, субагентов: 0' },
}
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? '')
  const body = url.includes('/api/dsh-sync/sessions')
    ? { ok: true, sessions, states: {}, modes: { local: 0, cloud: 3 }, groups: hostState.groups }
    : url.includes('/api/dsh-sync/state')
      ? hostState
      : { ok: true }
  return { ok: true, status: 200, text: async () => JSON.stringify(body) }
}
exported.__test.setHostState(hostState)
exported.__test.setSessionStates({ ok: true, sessions, states: {}, modes: { local: 0, cloud: 3 }, groups: hostState.groups })
// Сохранённое значение срока вложений: поле показывает 14 без бейджа «изменено».
exported.__test.setDraftSaved({ attachmentsRetentionDays: 14 })

// --- раскрытие дерева компонентов (как в headless-тестах) ------------------
const resolveNode = (node) => {
  let current = node
  for (let step = 0; step < 60; step += 1) {
    if (current === null || current === undefined || typeof current !== 'object') return current
    const type = current.type
    if (typeof type !== 'function') break
    const children = current.children ?? []
    const props = { ...current.props, children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children }
    current = type.prototype && typeof type.prototype.render === 'function'
      ? new type(props).render()
      : type(props)
  }
  return current
}

// --- сериализация в HTML ----------------------------------------------------
const CUSTOM_ATTRS = { className: 'class', tabIndex: 'tabindex', readOnly: 'readonly' }
const SKIP_ATTRS = new Set(['key', 'children', 'style', 'onChange', 'onClick', 'onMouseEnter', 'onFocus', 'onKeyDown', 'dangerouslySetInnerHTML'])
const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

function styleAttribute(style) {
  if (style === null || style === undefined || typeof style !== 'object') return ''
  const parts = Object.entries(style)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([name, value]) => `${name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}:${value}`)
  return parts.length === 0 ? '' : ` style="${escapeHtml(parts.join(';'))}"`
}

function serialize(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(serialize).join('')
  const { type, props = {}, children = [] } = node
  if (typeof type === 'function') return serialize(resolveNode(node))
  if (typeof type !== 'string') return children.map(serialize).join('')
  const attributes = []
  for (const [name, value] of Object.entries(props)) {
    if (SKIP_ATTRS.has(name) || value === null || value === undefined || typeof value === 'function') continue
    if (name === 'style') continue
    const attribute = CUSTOM_ATTRS[name] ?? name
    attributes.push(`${attribute}="${escapeHtml(value)}"`)
  }
  const style = styleAttribute(props.style)
  const inner = children.map(serialize).join('')
  const head = `<${type}${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}${style}`
  return inner === '' ? `${head}></${type}>` : `${head}>${inner}</${type}>`
}

// Раскрываем группы сессий, чтобы бейдж форка был виден без клика.
const tree = resolveNode(main.component({}))
const pageHtml = serialize(tree)

// --- HTML стенда ------------------------------------------------------------
const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>dsh-sessions R3: форк и срок вложений — headless-стенд</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font-family:"Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;background:#14161a;color:#f2f2f2;padding:24px}
.stand{display:flex;flex-wrap:wrap;gap:28px;align-items:flex-start;max-width:100%}
.stand-theme{max-width:100%;min-width:0}
.stand-theme{--stand-title:#c6cedb;--dsw-alias-bg-base:#22242a;--dsw-alias-bg-layer-1:rgba(128,128,128,0.045);--dsw-alias-bg-layer-2:#2b2e36;--dsw-alias-label-primary:#f2f2f2;--dsw-alias-label-secondary:#c6cedb;--dsw-alias-label-tertiary:rgba(128,128,128,0.8);--dsw-alias-border-l2:rgba(128,128,128,0.22);--dsw-alias-border-l3:rgba(128,128,128,0.35);--dsw-alias-border-l4:rgba(150,150,150,0.65);--dsw-alias-interactive-bg-hover:rgba(128,128,128,0.16);--dsw-alias-brand-primary:#4a7dcc;--dsw-alias-state-success-primary:#2f9e44;--dsw-alias-state-error-primary:#d1242f;--dsw-alias-state-warn-primary:#e8590c;--stand-bg:#1b1d22}
.stand-theme[data-theme="light"]{--stand-title:#1f2328;--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:rgba(90,98,110,0.05);--dsw-alias-bg-layer-2:#f5f6f8;--dsw-alias-label-primary:#1f2328;--dsw-alias-label-secondary:#3d4450;--dsw-alias-label-tertiary:rgba(90,98,110,0.8);--dsw-alias-border-l2:rgba(90,98,110,0.22);--dsw-alias-border-l3:rgba(90,98,110,0.35);--dsw-alias-border-l4:rgba(90,98,110,0.6);--dsw-alias-interactive-bg-hover:rgba(90,98,110,0.12);--dsw-alias-brand-primary:#3b6fc4;--stand-bg:#eef1f5}
.stand-title{margin:0 0 10px;font-size:13px;font-weight:600;color:var(--stand-title,#c6cedb)}
.stand-frame{width:100%;max-width:1040px;border-radius:14px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:var(--dsw-alias-bg-base,#22242a);box-shadow:0 10px 30px rgba(0,0,0,.25);overflow:hidden}
.stand-note{max-width:900px;margin:0 0 18px;font-size:12.5px;line-height:1.5;color:#b9c1cd}
${BASE_CSS}
</style>
</head>
<body>
<p class="stand-note">Headless-стенд dsh-sessions R3: реальный собранный client.js и BASE_CSS. В карточке «Сессии и режим» — бейдж «форк» (у исторического форка подсказка называет родителя, у нативного форка id родителя в логе нет); в карточке «Хранилище» — поле «Хранить вложения в облаке (дней)» со значением 14 и подсказкой 0–3650.</p>
<main class="stand">
  <section class="stand-theme" data-theme="dark" aria-label="Тёмная тема">
    <h2 class="stand-title">Тёмная тема · карточки «Хранилище» и «Сессии и режим»</h2>
    <div class="stand-frame">${pageHtml}</div>
  </section>
  <section class="stand-theme" data-theme="light" aria-label="Светлая тема">
    <h2 class="stand-title">Светлая тема · карточки «Хранилище» и «Сессии и режим»</h2>
    <div class="stand-frame">${pageHtml}</div>
  </section>
</main>
</body>
</html>
`

await writeFile(OUTPUT, html, 'utf8')
console.log(`стенд: ${OUTPUT} (${html.length} символов)`)
// Клиент вешает таймеры опроса — стенду они не нужны.
process.exit(0)
