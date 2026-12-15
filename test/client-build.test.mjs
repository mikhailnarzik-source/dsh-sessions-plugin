/**
 * Guard сборки клиента (Task 6, фаза 2).
 *
 * client.js — артефакт, а не место для ручных правок: исходники живут в
 * src/client/*.mjs (constants, api, format, locale, styles, icons, primitives,
 * store, sessions, rules, deletion-result, delete-plugin, profile, sync-card, modes,
 * runtime, shell, sections, test-api, index). Guard пересобирает артефакт
 * через esbuild и требует совпадения
 * SHA-256 с tools/client-artifact.json; `--check` сверяет пересборку с
 * закоммиченным client.js. Skip в guard-е нет: без esbuild или без исходников
 * тест красный, потому что иначе расхождение артефакта пройдёт незамеченным.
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
const ENTRY = join(ROOT, 'src', 'client', 'index.mjs')
const MODULES_DIR = join(ROOT, 'src', 'client')
const BUILD = join(ROOT, 'tools', 'build-client.mjs')
const NODE = process.execPath
const CLIENT_MODULES = ['index', 'constants', 'api', 'format', 'locale', 'styles', 'icons', 'primitives', 'labels', 'store', 'sessions', 'rules', 'deletion-result', 'delete-plugin', 'profile', 'sync-card', 'modes', 'shell', 'sections', 'runtime', 'test-api', 'notify']

const { sha256, textBytes, normalizeEol, artifactSizes, artifactProblems, readBaseline, buildOnce, EXTERNALS, BUILD_OPTIONS, ARTIFACT_BANNER } = await import('../tools/build-client.mjs')

const artifact = await readFile(ARTIFACT, 'utf8')
// Рабочая копия на Windows отдаётся с CRLF (core.autocrlf=true): сравниваем EOL-нормализованный текст.
const artifactNorm = normalizeEol(artifact)

test('client.js: без BOM, комментарий и loader-контракт', async () => {
  assert.deepEqual(artifactProblems(artifact), [])
  assert.notEqual(artifact.charCodeAt(0), 0xfeff)
  assert.match(artifact, /window\.__ModuleLoader__\.load\(/)
  const loadCalls = artifact.match(/window\.__ModuleLoader__\.load\(/g) ?? []
  assert.equal(loadCalls.length, 1, 'ровно один loader-вызов (один артефакт)')
  assert.match(artifact, /window\.__ModuleLoader__\.load\(\{\s*id: ["']dsh-sessions["'],\s*factory:/, 'loader: id dsh-sessions и factory')
})

test('client.js: начинается с шапки сборки, а не с кода', () => {
  assert.ok(artifact.startsWith('/**'), 'артефакт начинается с блока-комментария')
  assert.ok(artifactNorm.includes(ARTIFACT_BANNER), 'шапка артефакта — из tools/build-client.mjs')
  assert.ok(artifactNorm.includes('tools/build-client.mjs'), 'в шапке указано, чем собирать')
})

test('client.js: хэш и размер совпадают с tools/client-artifact.json (phase 1)', async () => {
  const baseline = await readBaseline()
  assert.equal(baseline.phase, 1, 'в tools/client-artifact.json отметьте phase: 1')
  assert.ok(baseline.sha256, 'в tools/client-artifact.json есть sha256')
  assert.equal(sha256(artifact), baseline.sha256, 'client.js не менялся вручную (SHA-256 с LF-нормализацией); после правок — пересоберите')
  const sizes = artifactSizes(artifact)
  assert.equal(baseline.chars, sizes.chars, 'chars в baseline — длина артефакта в символах (LF)')
  assert.equal(baseline.bytes, sizes.bytes, 'bytes в baseline — длина артефакта в байтах UTF-8')
})

test('сборщик: конфигурация esbuild, внешние модули и шапка', () => {
  assert.deepEqual(EXTERNALS, ['react', 'react-dom'])
  assert.equal(BUILD_OPTIONS.bundle, true)
  assert.equal(BUILD_OPTIONS.format, 'iife')
  assert.equal(BUILD_OPTIONS.platform, 'browser')
  assert.deepEqual(BUILD_OPTIONS.external, ['react', 'react-dom'])
  assert.equal(BUILD_OPTIONS.write, false)
  assert.equal(BUILD_OPTIONS.banner.js, ARTIFACT_BANNER)
  assert.match(ARTIFACT_BANNER, /^\/\*\*/)
})

test('фаза 1: вход и все модули src/client на месте', () => {
  assert.ok(existsSync(ENTRY), 'src/client/index.mjs — вход сборки')
  for (const name of CLIENT_MODULES) {
    assert.ok(existsSync(join(MODULES_DIR, `${name}.mjs`)), `есть src/client/${name}.mjs`)
  }
})

test('листья: нет статического import react (require только внутри factory)', async () => {
  for (const name of CLIENT_MODULES) {
    const text = await readFile(join(MODULES_DIR, `${name}.mjs`), 'utf8')
    assert.doesNotMatch(
      text,
      /^\s*import\s+[^\n]*from\s+['"]react(?:-dom)?['"]/m,
      `${name}.mjs не должен импортировать react статически: top-level require сломает loader`,
    )
  }
})

test('guard: пересборка даёт байт-в-байт тот же client.js (без skip)', async () => {
  const rebuilt = await buildOnce()
  assert.deepEqual(artifactProblems(rebuilt), [])
  assert.equal(sha256(rebuilt), sha256(artifact), 'client.js устарел: node tools/build-client.mjs')
  assert.equal(textBytes(rebuilt), textBytes(artifact), 'длина совпадает после LF-нормализации')
})

test('сборщик: --check отвечает 0 и подтверждает актуальность', async () => {
  const { stdout } = await run(NODE, [BUILD, '--check'], { cwd: ROOT, encoding: 'utf8' })
  assert.match(String(stdout), /client\.js актуален/)
  assert.match(String(stdout), /[0-9a-f]{12}/)
})

test('сборщик: esbuild работает (toolchain smoke, без skip)', async () => {
  const esbuild = await import('esbuild')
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
