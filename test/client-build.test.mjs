/**
 * Guard сборки клиента (Task 6, фаза 0).
 *
 * Смысл: client.js — артефакт, а не место для ручных правок. Пока исходники
 * (src/client) не разбиты, тест сторожит базовый хэш артефакта; после фазы 1 —
 * пересобирает во временный файл и требует совпадения SHA-256.
 *
 * Требует esbuild в devDependencies; если его нет (чистый клон без install) —
 * toolchain-тест помечается skip с понятной причиной, а хэш-тесты работают.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ARTIFACT = join(ROOT, 'client.js')
const BASELINE = join(ROOT, 'tools', 'client-artifact.json')
const ENTRY = join(ROOT, 'src', 'client', 'index.mjs')
const BUILD = join(ROOT, 'tools', 'build-client.mjs')
const NODE = process.execPath

const { sha256, artifactProblems, readBaseline, EXTERNALS, BUILD_OPTIONS } = await import('../tools/build-client.mjs')

test('client.js: без BOM, комментарий и loader-контракт', async () => {
  const text = await readFile(ARTIFACT, 'utf8')
  assert.deepEqual(artifactProblems(text), [])
  assert.notEqual(text.charCodeAt(0), 0xfeff)
  assert.match(text, /window\.__ModuleLoader__\.load\(/)
})

test('client.js: базовый хэш из tools/client-artifact.json совпадает', async () => {
  const baseline = await readBaseline()
  const text = await readFile(ARTIFACT, 'utf8')
  assert.ok(baseline.sha256, 'в tools/client-artifact.json есть sha256')
  assert.equal(sha256(text), baseline.sha256, 'client.js не менялся вручную; после правок — пересоберите')
})

test('сборщик: конфигурация esbuild и внешние модули', () => {
  assert.deepEqual(EXTERNALS, ['react', 'react-dom'])
  assert.equal(BUILD_OPTIONS.bundle, true)
  assert.equal(BUILD_OPTIONS.format, 'iife')
  assert.equal(BUILD_OPTIONS.platform, 'browser')
  assert.deepEqual(BUILD_OPTIONS.external, ['react', 'react-dom'])
  assert.equal(BUILD_OPTIONS.write, false)
})

test('сборщик: --check отвечает 0 (фаза 0 — базовый хэш, после фазы 1 — актуальность сборки)', async () => {
  const { stdout } = await run(NODE, [BUILD, '--check'], { cwd: ROOT })
  assert.match(String(stdout), /client\.js/)
})

test('сборщик: esbuild работает (toolchain smoke)', async (t) => {
  let esbuild
  try {
    esbuild = await import('esbuild')
  } catch {
    t.skip('esbuild не установлен — сборку не проверить (npm i)')
    return
  }
  const result = await esbuild.build({
    stdin: { contents: 'export const answer = 42', loader: 'js' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
  })
  assert.match(result.outputFiles[0].text, /answer/)
  assert.equal(esbuild.version.split('.')[0], '0', `esbuild ${esbuild.version}`)
})

test('фаза 0: исходников src/client ещё нет, артефакт — единственный источник', async () => {
  if (existsSync(ENTRY)) {
    // Фаза 1+: исходники появились, guard переключился на пересборку.
    const baseline = await readBaseline()
    assert.equal(baseline.phase >= 1, true, 'в tools/client-artifact.json отметьте phase >= 1')
    return
  }
  const baseline = await readBaseline()
  assert.equal(baseline.phase, 0, 'до появления src/client в baseline phase: 0')
})
