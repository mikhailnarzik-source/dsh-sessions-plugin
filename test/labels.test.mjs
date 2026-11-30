/**
 * Аудит 23, п.9: контракт «коды → подписи» от host-части.
 *
 * Проверяем:
 * - host отдаёт в /state поле `labels` с полным набором словарей (каждый код
 *   из deletions/tombstones, session-modes, titles, session-rules, onboarding,
 *   резерва и карантина имеет подпись);
 * - host-функции и deleted-at.json берут текст из того же словаря;
 * - клиент рисует подписи из снимка /state и не держит своих реестров
 *   (grep-сторож по src/client/*.mjs + отсутствие русских подписей в
 *   src/client/labels.mjs);
 * - неизвестный код показывается как есть (не пусто);
 * - до ответа /state (поля labels нет) клиент не падает и показывает код.
 *
 * Запуск: node --import ./test/setup.mjs --test test/labels.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultConfig, saveConfig } from '../lib/config.mjs'
import { apply } from '../index.js'
import { TOMBSTONE_REASONS } from '../lib/tombstones.mjs'
import { reasonLabel } from '../lib/deletions.mjs'
import {
  LABEL_CODES,
  LABEL_GROUPS,
  LABELS_VERSION,
  backendLabel,
  buildLabels,
  deletionAuthorLabel,
  deletionReasonLabel,
  reservePhaseLabel,
  reserveStatusLabel,
  rulePresetLabel,
  ruleSourceLabel,
  titleSourceLabel,
} from '../lib/labels.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// --- 1. полнота и форма словарей host-части --------------------------------

/** Допустимые тона: оформление клиента выбирается по тону, не по коду. */
const TONES = ['ok', 'warn', 'error', 'muted', 'owner', 'info']
/** Допустимые поля записи словаря: расширять осознанно. */
const ENTRY_KEYS = ['label', 'tone', 'hint']

test('labels: host отдаёт словарь для каждой группы и каждого кода', () => {
  const labels = buildLabels()
  assert.equal(labels.version, LABELS_VERSION)
  assert.deepEqual(Object.keys(labels).sort(), ['version', ...LABEL_GROUPS].sort(), 'ровно объявленные группы')
  for (const group of LABEL_GROUPS) {
    const dictionary = labels[group]
    assert.ok(dictionary !== null && typeof dictionary === 'object', `группа ${group} — объект`)
    const codes = LABEL_CODES[group]
    assert.ok(Array.isArray(codes) && codes.length > 0, `у группы ${group} есть список кодов`)
    for (const code of codes) {
      const entry = dictionary[code]
      assert.ok(entry !== undefined, `${group}: код ${code} имеет запись`)
      assert.equal(typeof entry.label, 'string', `${group}.${code}.label — строка`)
      assert.ok(entry.label.trim() !== '', `${group}.${code}.label непустая`)
    }
  }
})

test('labels: записи содержат только известные поля, тоны из набора клиента', () => {
  const labels = buildLabels()
  for (const group of LABEL_GROUPS) {
    for (const [code, entry] of Object.entries(labels[group])) {
      for (const key of Object.keys(entry)) {
        assert.ok(ENTRY_KEYS.includes(key), `${group}.${code}: неизвестное поле ${key}`)
      }
      if (entry.tone !== undefined) {
        assert.ok(TONES.includes(entry.tone), `${group}.${code}: тон ${entry.tone} из набора`)
      }
      assert.ok(!/https?:|token|password/i.test(entry.label), `${group}.${code}: в подписи нет секретов/ссылок`)
    }
  }
})

test('labels: все причины надгробий покрыты, функции host читают тот же словарь', () => {
  const labels = buildLabels()
  for (const reason of TOMBSTONE_REASONS) {
    assert.ok(labels.deletionReasons[reason] !== undefined, `причина ${reason} покрыта словарём`)
  }
  assert.equal(reasonLabel('manual'), labels.deletionReasons.manual.label)
  assert.equal(reasonLabel('children'), labels.deletionReasons.children.label)
  assert.equal(deletionReasonLabel('unknown-code'), 'unknown-code', 'неизвестный код — сам код')
  assert.equal(deletionAuthorLabel('owner'), labels.deletionAuthors.owner.label)
  // Подписи, которые раньше жили в host отдельными строками, тоже из словаря.
  assert.equal(reserveStatusLabel('comparing'), labels.reserveStatuses.comparing.label)
  assert.equal(reserveStatusLabel('compared'), labels.reserveStatuses.compared.label)
  assert.equal(reservePhaseLabel('download'), labels.reservePhases.download.label)
  assert.equal(reservePhaseLabel('cancelled'), labels.reservePhases.cancelled.label)
  assert.equal(ruleSourceLabel('parent'), labels.ruleSources.parent.label)
  assert.equal(rulePresetLabel('control'), labels.rulePresets.control.label)
  assert.equal(titleSourceLabel('derived'), labels.titleSources.derived.label)
  assert.equal(backendLabel('folder'), labels.backends.folder.label)
  assert.equal(reservePhaseLabel('no-such-phase'), 'no-such-phase')
})

// --- 2. /state: аддитивное поле labels -------------------------------------

/** Временное окружение DSH для host-части (без сессий и сети). */
async function makeEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-labels-'))
  const home = join(root, 'home')
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const repoDir = join(root, 'mirror')
  await mkdir(join(repoDir, 'sessions', 'alpha'), { recursive: true })
  const config = {
    ...defaultConfig(home),
    backend: 'folder',
    deviceId: 'device-labels',
    repoDir,
    attachments: false,
    profile: { enabled: false },
    workspace: { enabled: false },
    // Явный отказ от автосинхронизации: v2 не мигрируется (см. lib/config.mjs).
    autoSync: { enabled: false, version: 2 },
  }
  config.projects = { alpha: { path: process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha', title: 'alpha' } }
  await saveConfig(home, config)
  return { root, home, repoDir, cleanup: () => rm(root, { recursive: true, force: true }) }
}

/** Host-часть плагина с временным DSH_HOME (как в state-cache.test.mjs). */
async function bootPlugin(home) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = new Map()
  const cleanups = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
    tools: { register: () => {} },
    get: (name) => (name === 'sessionPersistence' ? { list: async () => [] } : undefined),
  }
  apply(ctx)
  const call = async (path, payload) => {
    const response = await routes.get(path).fetch(new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    call,
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup()
        } catch {
          // маршруты уже сняты
        }
      }
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    },
  }
}

test('/state: поле labels аддитивное, полное и совпадает с buildLabels()', async () => {
  const env = await makeEnvironment()
  const boot = await bootPlugin(env.home)
  try {
    const state = await boot.call('/api/dsh-sync/state')
    assert.equal(state.status, 200)
    assert.equal(state.body.ok, true)
    assert.deepEqual(state.body.labels, buildLabels(), '/state.labels — те же словари')
    assert.deepEqual(
      Object.keys(state.body.labels).sort(),
      ['version', ...LABEL_GROUPS].sort(),
      'набор групп фиксирован (golden): новый словарь — осознанная правка теста',
    )
    // Аддитивность: остальные поля ответа не пострадали.
    for (const key of ['status', 'config', 'checks', 'history']) {
      assert.ok(state.body[key] !== undefined && state.body[key] !== null, `поле ${key} на месте`)
    }
  } finally {
    boot.dispose()
    await env.cleanup()
  }
})

// --- 3. клиент: подписи из state, fallback, отсутствие дублей ---------------

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')
let clientEntry
globalThis.window = { __ModuleLoader__: { load: (entry) => { clientEntry = entry } } }
globalThis.document = {
  documentElement: { style: {}, dataset: {} },
  body: {},
  createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
  head: { appendChild: () => {} },
}
// eslint-disable-next-line no-new-func
new Function(clientSource)()
assert.equal(clientEntry?.id, 'dsh-sessions', 'client.js — тот же артефакт')

const MiniReact = {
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
  if (id === 'react') return MiniReact
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`неожиданный require: ${id}`)
}

/** Поднять клиент с поддельным /state и вернуть снимок/страницу для проверок. */
function renderClient(hostState) {
  const dictionaries = {}
  const registrations = []
  const ctx = {
    effect: (fn) => { fn() },
    locale: {
      bind: (ns) => (key, params) => {
        const dict = dictionaries[ns]
        const raw = dict?.ru?.[key] ?? key
        if (params === undefined) return raw
        return String(raw).replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
      },
      subscribe: () => () => {},
      register: (ns, localeOrDict, maybeDict) => {
        if (maybeDict !== undefined) {
          dictionaries[ns] = { ...(dictionaries[ns] ?? {}), [localeOrDict]: maybeDict }
          return
        }
        dictionaries[ns] = localeOrDict
      },
    },
    slots: {
      inject: (name, register) => { register() },
      register: (options, component) => { registrations.push({ options, component }) },
    },
  }
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(hostState) })
  const exported = clientEntry.factory(requireStub)
  exported.apply(ctx)
  exported.__test.setHostState(hostState)
  const main = registrations.find((entry) => entry.options.name === 'main' && entry.options.key === 'dsh-sessions')
  assert.ok(main, 'страница синхронизации зарегистрирована')
  return { exported, main, registrations }
}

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

test('клиент: «Удалённые» и индикатор рисуют подписи из /state без релиза клиента', () => {
  // Имитация смены словаря на host: подписи, которых в клиенте никогда не было.
  const base = buildLabels()
  const labels = {
    ...base,
    deletionReasons: { ...base.deletionReasons, manual: { label: 'РУЧНОЕ-УДАЛЕНИЕ-HOST' } },
    deletionAuthors: { ...base.deletionAuthors, owner: { label: 'АВТОР-HOST' } },
    quarantine: { ...base.quarantine, remaining: { label: 'КАРАНТИН-ОСТАЛОСЬ {days}' } },
    badges: { ...base.badges, pending: { label: 'ЗНАЧОК-HOST', tone: 'warn' } },
    modes: { local: { label: 'РЕЖИМ-ЛОКАЛЬНАЯ-HOST' }, cloud: { label: 'РЕЖИМ-ОБЛАЧНАЯ-HOST' } },
    sessionTitles: { untitled: { label: 'НАЗВАНИЕ-HOST' } },
  }
  const { exported, main, registrations } = renderClient({ ok: true, ready: true, labels })
  exported.__test.setSessionStates({
    ok: true,
    sessions: [
      { id: 'session-void', title: '', mode: 'local', badge: 'local', syncedAt: null },
      { id: 'session-wait', title: 'Ждёт', mode: 'cloud', badge: 'pending', syncedAt: null },
    ],
    modes: { local: 1, cloud: 1 },
  })
  exported.__test.setTombstones({
    ok: true,
    quarantineDays: 30,
    count: 1,
    sessions: [{
      id: 'session-gone', title: '', reason: 'manual', by: 'owner', at: '2026-11-20T10:00:00.000Z',
      quarantined: true, remainingDays: 5, expired: false, canRestore: true,
    }],
  })
  const text = walk(resolveNode(main.component({}))).map(textOf).join('\n')
  assert.match(text, /РУЧНОЕ-УДАЛЕНИЕ-HOST/, 'причина удаления — из словаря /state')
  assert.match(text, /АВТОР-HOST/, 'автор удаления — из словаря /state')
  assert.match(text, /КАРАНТИН-ОСТАЛОСЬ 5/, 'шаблон карантина — из словаря /state')
  assert.match(text, /НАЗВАНИЕ-HOST/, 'подпись безымянной сессии — из словаря /state')
  assert.match(text, /РЕЖИМ-ЛОКАЛЬНАЯ-HOST/, 'подпись режима — из словаря /state')

  // Значок и подпись индикатора берутся оттуда же.
  const slot = registrations.find((entry) => entry.options.name === 'sidebar.session.row.leading')
  const indicator = resolveNode(slot.component({ sessionId: 'session-wait' }))
  assert.match(String(indicator.props['aria-label']), /ЗНАЧОК-HOST/, 'подпись значка/индикатора — из словаря')
})

test('клиент: неизвестный код показывается как есть, а не пустой строкой', () => {
  const base = buildLabels()
  const labels = {
    ...base,
    deletionReasons: { ...base.deletionReasons },
    deletionAuthors: { ...base.deletionAuthors },
    badges: { ...base.badges },
  }
  const { exported, main } = renderClient({ ok: true, ready: true, labels })
  exported.__test.setTombstones({
    ok: true,
    quarantineDays: 30,
    count: 1,
    sessions: [{
      id: 'session-from-future', title: 'Из будущего', reason: 'future-reason', by: 'future-author',
      at: '2026-11-20T10:00:00.000Z', quarantined: true, remainingDays: 5, expired: false, canRestore: true,
    }],
  })
  const text = walk(resolveNode(main.component({}))).map(textOf).join('\n')
  assert.match(text, /future-reason/, 'неизвестная причина — сам код')
  assert.match(text, /future-author/, 'неизвестный автор — сам код')
  assert.equal(exported.__test.badgeOf('future-badge').title, 'future-badge', 'неизвестный значок — сам код')
  assert.equal(exported.__test.labelOf('deletionReasons', 'future-code'), 'future-code')
  assert.equal(exported.__test.quarantineLabel({ expired: true }), labels.quarantine.expired.label, 'известный шаблон — из словаря')
})

test('клиент: без поля labels (старый host) показывает коды и не падает', () => {
  const { exported, main } = renderClient({ ok: true, ready: true, config: {}, checks: [], history: [] })
  exported.__test.setSessionStates({ ok: true, sessions: [{ id: 'session-wait', title: 'Ждёт', mode: 'cloud', badge: 'pending' }] })
  exported.__test.setTombstones({
    ok: true,
    count: 1,
    sessions: [{
      id: 'session-gone', title: 'Старая', reason: 'manual', by: 'owner',
      at: '2026-11-20T10:00:00.000Z', quarantined: true, remainingDays: 5, expired: false, canRestore: true,
    }],
  })
  const text = walk(resolveNode(main.component({}))).map(textOf).join('\n')
  assert.match(text, /manual/, 'причина без словаря — код')
  assert.equal(exported.__test.badgeOf('pending').title, 'pending', 'значок без словаря — код')
  assert.equal(exported.__test.labelOf('modes', 'local'), 'local', 'режим без словаря — код')
  assert.equal(exported.__test.sessionLabel({ id: 'session-x', title: '' }).id, 'Без названия', 'короткий fallback «Без названия»')
})

// --- 4. grep-сторож: локальных реестров в клиенте нет -----------------------

test('сторож: в src/client нет локальных реестров подписей', async () => {
  const dir = join(ROOT, 'src', 'client')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.mjs'))
  // Имена реестров, которые переехали в host (lib/labels.mjs).
  const FORBIDDEN = [
    'DELETED_REASON_LABELS',
    'DELETED_BY_LABELS',
    'SESSION_BADGES',
    'RULE_SOURCE_LABELS',
    'RULE_PRESETS',
    'RESERVE_PHASES',
    'ONBOARDING_STATUS_LABELS',
    'ONBOARDING_STATUS_TONES',
    'BACKEND_LABELS',
  ]
  for (const name of files) {
    const text = await readFile(join(dir, name), 'utf8')
    if (name === 'labels.mjs') continue // в комментарии перечислены удалённые имена
    for (const forbidden of FORBIDDEN) {
      assert.doesNotMatch(text, new RegExp(`\\b${forbidden}\\b`), `${name}: локального реестра ${forbidden} нет`)
    }
  }
})

test('сторож: src/client/labels.mjs — только код, без копий русских подписей', async () => {
  const text = await readFile(join(ROOT, 'src', 'client', 'labels.mjs'), 'utf8')
  // Убираем комментарии: в них по-русски объяснено, почему словарей больше нет.
  const code = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(code, /[А-Яа-яЁё]/, 'в коде labels.mjs нет русских подписей — только чтение словаря')

  // И ни один из словарей host не «зашит» в остальные файлы клиента строкой.
  const base = buildLabels()
  const QUOTED = [
    base.deletionReasons.prune.label,
    base.badges.synced.label,
    base.badges['never'].label,
    base.badges.conflict.label,
    base.badges.unattached.label,
    base.modes.local.label,
    base.ruleSources.parent.label,
    base.rulePresets.keep.label,
    base.reserveStatuses.comparing.label,
    base.reserveStatuses['not-compared'].label,
    base.onboardingStatuses.ok.label,
    base.titleSources.derived.label,
  ]
  const files = (await readdir(join(ROOT, 'src', 'client'))).filter((name) => name.endsWith('.mjs') && name !== 'labels.mjs' && name !== 'locale.mjs')
  for (const name of files) {
    const text = await readFile(join(ROOT, 'src', 'client', name), 'utf8')
    for (const label of QUOTED) {
      assert.ok(!text.includes(`'${label}'`) && !text.includes(`"${label}"`), `${name}: подписи «${label}» локально нет`)
    }
  }
})
