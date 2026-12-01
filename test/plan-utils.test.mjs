/**
 * Общий модуль плана и синхронизации (lib/plan-utils.mjs).
 *
 * Проверяем ровно то, что раньше было двумя копиями в lib/plan.mjs и
 * lib/sync.mjs (аудит 23, п. 6): заголовок лога, связи «родитель + субагенты»,
 * отношение хвостов, объединение детей, выбор проектов и сравнение версий.
 * Плюс сторожевой тест: копии хелперов не должны вернуться в движки.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

import {
  compareVersions,
  groupsOf,
  headerOf,
  logRelation,
  mergeChildren,
  numericVersionDiff,
  pullProjects,
  pushProjects,
  selectedProjects,
} from '../lib/plan-utils.mjs'
import { validateProjects } from '../lib/config.mjs'

const PLAN_PATH = fileURLToPath(new URL('../lib/plan.mjs', import.meta.url))
const SYNC_PATH = fileURLToPath(new URL('../lib/sync.mjs', import.meta.url))

/** Собрать лог из заголовка и событий — по одному zstd-кадру на строку. */
function makeLog(header, events = []) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(frames)
}

function appendEvent(bytes, event) {
  return Buffer.concat([bytes, zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))])
}

const headerFor = (id, extra = {}) => ({ type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd: 'C:\\work\\alpha', ...extra })

// --- headerOf ---------------------------------------------------------------

test('headerOf: заголовок лога, undefined на нечитаемом логе', () => {
  const header = headerFor('session-a')
  assert.deepEqual(headerOf(makeLog(header, [{ type: 'text', seq: 0 }])), header)
  assert.equal(headerOf(undefined), undefined, 'undefined — заголовка нет, а не падение')
  assert.equal(headerOf(Buffer.from('не zstd')), undefined, 'битый лог — undefined')
  assert.equal(headerOf(Buffer.alloc(0)), undefined, 'пустой лог — undefined')
})

// --- groupsOf ---------------------------------------------------------------

test('groupsOf: связи из заголовка лога и из поля parent host-части', () => {
  const parent = headerFor('session-parent')
  const fromLog = groupsOf([
    { id: 'session-parent', bytes: makeLog(parent, [{ type: 'text', seq: 0 }]) },
    { id: 'session-child', bytes: makeLog(headerFor('session-child', { parentSession: 'session-parent' }), []) },
  ])
  assert.equal(fromLog.parentById.get('session-child'), 'session-parent', 'родитель из заголовка лога')
  assert.deepEqual(fromLog.childrenByParent.get('session-parent'), ['session-child'])

  // Host-часть отдаёт родителя отдельным полем, когда байтов нет.
  const fromHost = groupsOf([
    { id: 'session-root' },
    { id: 'session-son', parent: ' session-root ' },
  ])
  assert.equal(fromHost.parentById.get('session-son'), 'session-root', 'поле parent обрезается')
  assert.deepEqual(fromHost.childrenByParent.get('session-root'), ['session-son'])

  assert.equal(groupsOf(undefined).parentById.size, 0, 'пустой набор — пустые карты')
  assert.equal(groupsOf([]).childrenByParent.size, 0)
})

test('groupsOf: заголовок лога важнее поля parent', () => {
  const view = groupsOf([
    { id: 'session-x', parent: 'session-wrong', bytes: makeLog(headerFor('session-x', { parentSession: 'session-right' }), []) },
    { id: 'session-right', bytes: makeLog(headerFor('session-right'), []) },
  ])
  assert.equal(view.parentById.get('session-x'), 'session-right')
})

// --- logRelation ------------------------------------------------------------

test('logRelation: same/localAhead/cloudAhead/conflicts и порядок аргументов', () => {
  const event = { type: 'text', seq: 0, text: 'привет' }
  const base = makeLog(headerFor('session-a'), [event])
  const localExtra = appendEvent(base, { type: 'text', seq: 1, text: 'локально' })
  const cloudExtra = appendEvent(base, { type: 'text', seq: 1, text: 'зеркало' })

  assert.equal(logRelation(base, base), 'same')
  // Заголовок не важен: сравниваются только хвосты событий.
  assert.equal(logRelation(base, makeLog(headerFor('session-a', { createdAt: 2 }), [event])), 'same')
  assert.equal(logRelation(localExtra, base), 'localAhead', 'первый аргумент — локальный лог')
  assert.equal(logRelation(base, cloudExtra), 'cloudAhead', 'второй аргумент — зеркало')
  assert.equal(logRelation(localExtra, cloudExtra), 'conflicts')
  assert.equal(logRelation(cloudExtra, localExtra), 'conflicts')
  assert.equal(logRelation(Buffer.from('мусор'), base), 'conflicts', 'битый локальный лог')
  assert.equal(logRelation(base, Buffer.from('мусор')), 'conflicts', 'битый зеркальный лог')
})

// --- mergeChildren ----------------------------------------------------------

test('mergeChildren: объединяет детей без повторов, терпит пустые виды', () => {
  const local = { childrenByParent: new Map([['session-p', ['session-a', 'session-b']]]) }
  const mirror = { childrenByParent: new Map([['session-p', ['session-b', 'session-c']], ['session-q', ['session-d']]]) }
  const merged = mergeChildren(local, mirror)
  assert.deepEqual(merged.get('session-p'), ['session-a', 'session-b', 'session-c'])
  assert.deepEqual(merged.get('session-q'), ['session-d'])
  assert.equal(mergeChildren().size, 0)
  assert.equal(mergeChildren(undefined, null, local).get('session-p').length, 2)
})

// --- selectedProjects -------------------------------------------------------

test('selectedProjects: все проекты, фильтр и понятная ошибка', () => {
  const config = { projects: { alpha: { path: 'A' }, beta: { path: 'B' } } }
  assert.deepEqual(selectedProjects(config, undefined), [['alpha', { path: 'A' }], ['beta', { path: 'B' }]])
  assert.deepEqual(selectedProjects(config, 'beta'), [['beta', { path: 'B' }]])
  assert.throws(() => selectedProjects(config, 'gamma'), /проект не настроен: gamma/)
  // Старый/битый конфиг без projects: проектов нет, а не падение.
  assert.deepEqual(selectedProjects({}, undefined), [])
  assert.deepEqual(selectedProjects(undefined, undefined), [])
})

test('selectedProjects: направление push пропускает pullOnly, pull/all видят все', () => {
  const config = {
    projects: {
      main: { path: 'E:\\Harness' },
      home: { path: 'E:\\Harness', pullOnly: true },
      other: { path: 'D:\\Other' },
    },
  }
  assert.deepEqual(pushProjects(config, undefined).map(([id]) => id), ['main', 'other'])
  assert.deepEqual(pullProjects(config, undefined).map(([id]) => id), ['main', 'home', 'other'])
  assert.deepEqual(selectedProjects(config, undefined, 'all').map(([id]) => id), ['main', 'home', 'other'])
  // pullOnly-проект можно принять явным фильтром, но не отправить.
  assert.deepEqual(pullProjects(config, 'home').map(([id]) => id), ['home'])
  assert.throws(() => pushProjects(config, 'home'), /только приём/)
  // Обратная совместимость: нет поля pullOnly — проект отправляется.
  assert.deepEqual(pushProjects({ projects: { solo: { path: 'X' } } }, undefined).map(([id]) => id), ['solo'])
})

test('validateProjects: один writable на путь, pullOnly-алиасы допустимы', () => {
  const valid = {
    projects: {
      'deepseek-harness': { path: 'E:\\DeepSeek Harness' },
      harness: { path: 'E:\\DeepSeek Harness', pullOnly: true },
      'harness-2': { path: 'E:\\DeepSeek Harness', pullOnly: true },
    },
  }
  assert.equal(validateProjects(valid).length, 1)
  // Одиночный writable, в том числе без поля pullOnly, тоже валиден.
  assert.equal(validateProjects({ projects: { one: { path: 'C:\\Work' } } }).length, 1)
  // Несколько writable на один путь — понятная ошибка конфигурации, а не
  // тихая отправка сессий в два зеркала.
  const invalid = {
    projects: {
      first: { path: 'E:\\DeepSeek Harness' },
      second: { path: 'E:\\DeepSeek Harness' },
    },
  }
  assert.throws(() => validateProjects(invalid), /указывают на один локальный путь/)
  assert.throws(() => pushProjects(invalid, undefined), /указывают на один локальный путь/)
  // pull/plan при такой конфигурации не падают: читать можно из обоих зеркал.
  assert.equal(pullProjects(invalid, undefined).length, 2)
})

// --- версии -----------------------------------------------------------------

test('numericVersionDiff: числовые версии по компонентам, нечисловые — undefined', () => {
  assert.ok(numericVersionDiff('1.2.10', '1.2.3') > 0, '10 новее 3 (не строка)')
  assert.ok(numericVersionDiff('0.9.9', '0.10.0') < 0)
  assert.equal(numericVersionDiff('1.2.3', '1.2.3'), 0)
  assert.equal(numericVersionDiff('1.2', '1.2.0'), 0, 'недостающие компоненты — нули')
  assert.equal(numericVersionDiff('2.0.0', '2.0.0-alpha.1'), undefined, 'метка alpha — не число')
  assert.equal(numericVersionDiff('0.2.3-alpha.2', '0.2.3-alpha.2'), undefined)
})

test('compareVersions: числовые, пре-релизные и одинаковые версии', () => {
  assert.ok(compareVersions('1.2.10', '1.2.3') > 0)
  assert.ok(compareVersions('0.9.9', '1.0.0') < 0)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.ok(compareVersions('0.2.3-alpha.2', '0.2.3-alpha.1') > 0, 'пре-релиз сравнивается как строка')
  // Сборочная метка выводит версию из числового пути: прежнее поведение
  // sync.mjs (лексикографический запасной вариант) сохранено без изменений.
  assert.equal(numericVersionDiff('1.0.0+build', '1.0.0'), undefined)
  assert.notEqual(compareVersions('1.0.0+build', '1.0.0'), 0)
})

// --- сторожа: копии не вернулись в движки -----------------------------------

test('движки пользуются общим модулем и не держат своих копий хелперов', async () => {
  const [planSource, syncSource] = await Promise.all([
    readFile(PLAN_PATH, 'utf8'),
    readFile(SYNC_PATH, 'utf8'),
  ])
  const duplicates = ['headerOf', 'groupsOf', 'relationOf', 'selectedProjects', 'mergeChildren', 'compareVersions']
  for (const name of duplicates) {
    const definition = new RegExp(`function\\s+${name}\\s*\\(`)
    assert.doesNotMatch(planSource, definition, `lib/plan.mjs не должен снова заводить ${name}`)
    assert.doesNotMatch(syncSource, definition, `lib/sync.mjs не должен снова заводить ${name}`)
  }
  assert.match(planSource, /from '\.\/plan-utils\.mjs'/, 'план берёт хелперы из общего модуля')
  assert.match(syncSource, /from '\.\/plan-utils\.mjs'/, 'движок берёт хелперы из общего модуля')
  // Публичный API sync.mjs сохранён: compareVersions по-прежнему экспортируется.
  assert.match(syncSource, /export \{ compareVersions \}/, 'реэкспорт compareVersions')
})
