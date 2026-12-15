/**
 * Регрессия 1.3.9: автоархивация сессий в сайдбаре удалена.
 *
 * В 1.3.8 `startAutomation` ставил setTimeout(5 с) и setInterval(15 с),
 * которые вызывали `archiveFinishedSubagentSessions` → `workspaceRegistry.
 * archiveSession(...)`. В 1.3.9 это удалено: архив ошибочно скрывал
 * пользовательские безымянные сессии. Тест статический (исходник index.js) и
 * не трогает реальный ~/.dsh.
 *
 * Детектор дополнительно самопроверяется на фрагменте удалённого кода, чтобы
 * гарантированно ловить возврат фичи, а не проходить всегда.
 *
 * Запуск: node --import ./test/setup.mjs --test test/no-autoarchive.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')

// Идентификаторы прежней автоархивации по названию/субагентам. Одноразовая
// точечная уборка старых автофорков в 1.4.0 использует отдельную функцию
// archiveLegacyAutoForks с точным предикатом и маркером; её наличие проверяет
// следующий тест, а не запрет слова archiveSession.
const FORBIDDEN = [
  { name: 'archiveFinishedSubagentSessions', re: /\barchiveFinishedSubagentSessions\b/ },
  { name: 'readLocalWorkspaces+archivedSessionIds', re: /readLocalWorkspaces[\s\S]{0,400}archivedSessionIds/ },
]

function violations(text) {
  return FORBIDDEN.filter(({ re }) => re.test(text)).map(({ name }) => name)
}

test('1.3.9+: в index.js нет прежней автоархивации по названию/субагентам', () => {
  assert.deepEqual(
    violations(source),
    [],
    'index.js не должен содержать archiveFinishedSubagentSessions / архивацию по projection-названиям',
  )
})

test('1.4.0: в startAutomation только одноразовая точечная уборка автофорков, без interval', () => {
  const start = source.indexOf('function startAutomation(ctx)')
  assert.ok(start >= 0, 'startAutomation найден в index.js')
  const end = source.indexOf('\n}\n', start)
  assert.ok(end > start, 'граница тела startAutomation найдена')
  const body = source.slice(start, end)
  // До 1.3.9 здесь были setTimeout(..., 5_000) и setInterval(..., 15_000)
  // с вызовом archiveFinishedSubagentSessions. Теперь допустим только один
  // setTimeout(..., 4_000) для одноразовой уборки старых автофорков.
  assert.doesNotMatch(body, /archiveFinishedSubagentSessions/, 'старой автоархивации нет')
  assert.doesNotMatch(body, /setInterval\([\s\S]{0,250}archiveLegacyAutoForks/, 'уборка автофорков не периодическая')
  assert.match(body, /setTimeout\([\s\S]{0,120}archiveLegacyAutoForks/, 'одноразовая уборка запланирована')
  assert.match(source, /LEGACY_AUTO_FORK_MARKER/, 'у уборки есть маркер одноразовости')
  assert.match(source, /candidates\.length > 50/, 'у уборки есть предохранитель количества')
})

test('1.3.9: детектор действительно ловит возврат удалённой фичи', () => {
  // Фрагмент кода, удалённого в 1.3.9 (см. git show 8988f4f -- index.js).
  const restoredFeature = [
    'async function archiveFinishedSubagentSessions(ctx) {',
    "  const registry = ctx?.get?.('workspaceRegistry')",
    '  const store = await readLocalWorkspaces(home)',
    '  const archived = new Set(Array.isArray(store.global?.archivedSessionIds) ? store.global.archivedSessionIds : [])',
    '  await registry.archiveSession(session.id, { stopActivity: false })',
    '  const subagentStart = setTimeout(() => { void archiveFinishedSubagentSessions(ctx) }, 5_000)',
    '  const subagentTimer = setInterval(() => { void archiveFinishedSubagentSessions(ctx) }, 15_000)',
    '}',
  ].join('\n')
  assert.deepEqual(
    violations(restoredFeature).sort(),
    ['archiveFinishedSubagentSessions', 'readLocalWorkspaces+archivedSessionIds'].sort(),
    'детектор обязан срабатывать на вернувшейся автоархивации',
  )
  assert.match(restoredFeature, /\b5_000\b/)
  assert.match(restoredFeature, /\b15_000\b/)
})
