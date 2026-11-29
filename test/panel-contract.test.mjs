/**
 * Контракт левой панели dsh-sessions: строка `sidebar.panellist` живёт только
 * пока панель закреплена в dsh-polish. Состояние читается из
 * `dsh-polish:panel-visibility`, изменения приходят событием
 * `dsh-polish:panels-changed` — по нему строка снимается или возвращается.
 *
 * client.js загружается в поддельном окне; main-панель регистрируется всегда.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const KEY = 'dsh-polish:panel-visibility'
const EVENT = 'dsh-polish:panels-changed'

let loaded
const storage = new Map()
const listeners = new Map()
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
}
globalThis.window = {
  __ModuleLoader__: { load: (entry) => { loaded = entry } },
  localStorage: globalThis.localStorage,
  addEventListener: (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  },
  removeEventListener: (type, fn) => { listeners.get(type)?.delete(fn) },
}
globalThis.document = {
  documentElement: { style: {}, dataset: {} },
  body: {},
  createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
  head: { appendChild() {} },
}
globalThis.localStorage = globalThis.window.localStorage

// eslint-disable-next-line no-new-func
new Function(SOURCE)()

const React = {
  Component: class Component {
    constructor(props) { this.props = props; this.state = {} }
    setState(next) { this.state = { ...this.state, ...next } }
  },
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useReducer: (reducer, initial) => [initial, () => {}],
}
const modules = { react: React, 'react-dom': { createPortal: (node) => node } }

/** Один прогон apply: свежий массив регистраций и `main`+`sidebar.panellist`. */
function boot() {
  const slots = []
  const ctx = {
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      bind: () => (key) => key,
      subscribe: () => () => {},
      register: () => {},
    },
    slots: {
      inject: (_name, callback) => callback(),
      register: (options, component) => {
        const entry = { options, component }
        slots.push(entry)
        return () => {
          const index = slots.indexOf(entry)
          if (index >= 0) slots.splice(index, 1)
        }
      },
    },
  }
  const exported = loaded.factory((id) => {
    if (modules[id] === undefined) throw new Error(`неожиданный require: ${id}`)
    return modules[id]
  })
  exported.apply(ctx)
  return { slots }
}

const names = (slots) => slots.map((entry) => entry.options.name)
const row = (slots) => slots.find((entry) => entry.options.name === 'sidebar.panellist')
const fire = () => {
  for (const fn of [...(listeners.get(EVENT) ?? [])]) fn({ type: EVENT })
}

test('main-панель регистрируется всегда, строка — по умолчанию (состояния панелей ещё нет)', () => {
  storage.clear()
  const { slots } = boot()
  const mains = slots.filter((entry) => entry.options.name === 'main').map((entry) => entry.options.key)
  assert.deepEqual(mains.sort(), ['dsh-sessions', 'dsh-sync', 'plugin-dsh-sessions'], 'канонический ключ и два старых')
  assert.ok(row(slots), 'по умолчанию панель закреплена')
  assert.equal(row(slots).options.id, 'plugin-dsh-sessions', 'id строки по конвенции plugin-<id>')
})

test('выключенная панель: строка снята, main остаётся; событие возвращает строку', () => {
  storage.clear()
  storage.set(KEY, JSON.stringify({ visible: ['expenses', 'calendar'], pinned: ['expenses', 'calendar'], known: ['dsh-sessions', 'expenses', 'calendar'] }))
  const { slots } = boot()
  assert.ok(!names(slots).includes('sidebar.panellist'), 'выключенная панель строки не имеет')
  assert.ok(slots.some((entry) => entry.options.name === 'main' && entry.options.key === 'plugin-dsh-sessions'), 'страница панели остаётся')

  storage.set(KEY, JSON.stringify({ visible: ['dsh-sessions'], pinned: ['dsh-sessions'], known: ['dsh-sessions'] }))
  fire()
  assert.ok(row(slots), 'после закрепления строка вернулась')
  assert.equal(row(slots).options.id, 'plugin-dsh-sessions')

  storage.set(KEY, JSON.stringify({ visible: [], pinned: [], known: ['dsh-sessions'] }))
  fire()
  assert.ok(!names(slots).includes('sidebar.panellist'), 'после открепления строка снята')
})
