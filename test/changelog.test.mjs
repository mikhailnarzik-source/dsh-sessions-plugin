/**
 * Линт документации: версия пакета обязана быть в CHANGELOG.
 *
 * Зачем: релиз без строки в журнале теряет историю, а пользователь не видит
 * «что нового». Тест валит сборку, пока версия из package.json не появится
 * заголовком `### x.y.z — YYYY-MM-DD` (или релиз не описан в Unreleased при
 * подготовке следующей версии).
 *
 * Запуск: node --import ./test/setup.mjs --test test/changelog.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readText = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8')
const [packageJson, changelog, readme, detail] = await Promise.all([
  readText('package.json').then(JSON.parse),
  readText('CHANGELOG.md'),
  readText('README.md'),
  readText('docs/DETAIL.md'),
])

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const version = String(packageJson.version ?? '')

/** Заголовки релизов: `### 1.2.3 — 2026-12-03`. */
function parseReleases(text) {
  return [...text.matchAll(/^### (\d+\.\d+\.\d+) — (\d{4}-\d{2}-\d{2})$/gm)]
    .map((match) => ({ version: match[1], date: match[2] }))
}

const compareVersions = (left, right) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return b[index] - a[index]
  }
  return 0
}

test('CHANGELOG: версия пакета есть в журнале', () => {
  assert.match(version, /^\d+\.\d+\.\d+$/, 'в package.json корректная версия')
  assert.match(
    changelog,
    new RegExp(`^### ${escapeRegExp(version)} — \\d{4}-\\d{2}-\\d{2}$`, 'm'),
    `в CHANGELOG.md нет релиза ${version}: добавьте заголовок «### ${version} — дата»`,
  )
})

test('CHANGELOG: релизы не повторяются и идут от новых к старым', () => {
  const releases = parseReleases(changelog)
  assert.ok(releases.length >= 100, `в журнале все релизы, а не только последний (${releases.length})`)
  const seen = new Set()
  for (const row of releases) {
    assert.equal(seen.has(row.version), false, `релиз ${row.version} описан дважды`)
    seen.add(row.version)
    assert.ok(!Number.isNaN(Date.parse(`${row.date}T00:00:00Z`)), `у ${row.version} валидная дата`)
  }
  const sorted = [...releases].sort((left, right) => compareVersions(left.version, right.version))
  assert.deepEqual(
    releases.map((row) => row.version),
    sorted.map((row) => row.version),
    'релизы идут по убыванию версии',
  )
})

test('CHANGELOG: ключевые релизы 1.1.25–1.1.30 описаны', () => {
  const described = new Set(parseReleases(changelog).map((row) => row.version))
  for (const release of ['1.1.25', '1.1.26', '1.1.27', '1.1.28', '1.1.29', '1.1.30']) {
    assert.ok(described.has(release), `релиз ${release} есть в CHANGELOG`)
  }
  for (const keyword of ['scheduleSync', 'конфликт', 'backoff', 'APFS', 'NFC', 'метрик', 'GC', 'дельт']) {
    assert.match(changelog, new RegExp(keyword, 'i'), `в журнале упомянуто «${keyword}» (1.1.x)`)
  }
})

test('CHANGELOG: незавершённые изменения собраны в Unreleased', () => {
  assert.match(changelog, /^## Unreleased$/m, 'есть раздел Unreleased для следующего релиза')
  const unreleased = changelog.slice(changelog.indexOf('## Unreleased'))
  for (const topic of ['process.env', 'GIT_CONFIG', 'request/body-too-large', 'AbortSignal', 'CHANGELOG']) {
    assert.match(unreleased, new RegExp(escapeRegExp(topic)), `Unreleased описывает «${topic}»`)
  }
})

test('README/DETAIL: разделы о новых возможностях и ссылка на CHANGELOG', () => {
  assert.match(readme, /CHANGELOG\.md/, 'README ссылается на журнал изменений')
  assert.match(readme, /^## Что нового в 1\.1\.x$/m, 'README: раздел «Что нового в 1.1.x»')
  for (const topic of ['Центр конфликтов', 'Понятные причины пропусков', 'Метрики, алерты и GC', 'macOS, APFS и Unicode', 'Дельта логов']) {
    assert.match(readme, new RegExp(escapeRegExp(topic)), `README описывает «${topic}»`)
  }
  assert.match(detail, /^## Новые механизмы 1\.1\.x \(подробно\)$/m, 'DETAIL: раздел «Новые механизмы 1.1.x»')
  assert.match(detail, /conflicts\.json/, 'DETAIL описывает inbox конфликтов')
  assert.match(detail, /GIT_CONFIG_COUNT/, 'DETAIL описывает передачу токена через env')
  assert.match(detail, /request\/body-too-large/, 'DETAIL описывает лимиты API')
})
