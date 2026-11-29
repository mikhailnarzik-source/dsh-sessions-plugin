#!/usr/bin/env node
/**
 * Сборка браузерной части dsh-sessions.
 *
 * Источник: src/client/index.mjs (один вход, ES-модули внутри).
 * Артефакт: client.js — ровно один файл, как требует контракт DSH
 * (window.__ModuleLoader__.load({id, factory})). React и react-dom — external:
 * они приходят из таблицы модулей страницы, второй React недопустим.
 *
 * Режимы:
 *   node tools/build-client.mjs            — собрать client.js
 *   node tools/build-client.mjs --check    — собрать во временный файл и
 *                                            сравнить SHA-256 с client.js
 *   node tools/build-client.mjs --out DIR  — собрать в DIR/client.js
 *
 * Пока каталога src/client нет (фаза 0), сборка сообщает об этом и выходит с
 * кодом 2; guard проверяет только базовый хэш артефакта.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(ROOT, 'src', 'client', 'index.mjs')
const ARTIFACT = join(ROOT, 'client.js')
const BASELINE = join(ROOT, 'tools', 'client-artifact.json')

export const EXTERNALS = ['react', 'react-dom']

/**
 * Шапка артефакта: esbuild удаляет комментарии исходника (legalComments: none),
 * а loader-контракт требует, чтобы client.js начинался с блока-комментария.
 */
export const ARTIFACT_BANNER = `/**
 * Browser half of \`dsh-sync\` — артефакт сборки.
 *
 * Собран из src/client/*.mjs (Task 6, фаза 1): node tools/build-client.mjs.
 * Не править вручную: guard test/client-build.test.mjs сверяет SHA-256.
 */`

export const BUILD_OPTIONS = Object.freeze({
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  external: EXTERNALS,
  charset: 'utf8',
  legalComments: 'none',
  banner: { js: ARTIFACT_BANNER },
  logLevel: 'warning',
  write: false,
})

/** Нормализация EOL: на Windows git (core.autocrlf=true) отдаёт файл с CRLF. */
export function normalizeEol(text) {
  return String(text).replace(/\r\n?/g, '\n')
}

/** Длина текста в нормализованных EOL: в baseline поле bytes. */
export function textBytes(text) {
  return normalizeEol(text).length
}

export function sha256(text) {
  return createHash('sha256').update(normalizeEol(text), 'utf8').digest('hex')
}

/** Размеры артефакта: символов (LF-нормализованных) и байт UTF-8. */
export function artifactSizes(text) {
  const normalized = normalizeEol(text)
  return { chars: normalized.length, bytes: Buffer.byteLength(normalized, 'utf8') }
}

async function loadEsbuild() {
  try {
    const module = await import('esbuild')
    return module
  } catch {
    throw new Error('esbuild не установлен: выполните `node <pnpm.mjs> add -D esbuild@0.25.12` в каталоге плагина')
  }
}

export async function buildOnce(options = {}) {
  const esbuild = await loadEsbuild()
  const result = await esbuild.build({ ...BUILD_OPTIONS, entryPoints: [ENTRY], ...options })
  const output = result.outputFiles?.[0]
  if (output === undefined) throw new Error('esbuild не вернул файл сборки')
  return output.text
}

export async function readBaseline() {
  if (!existsSync(BASELINE)) return { sha256: '', phase: 0 }
  try {
    return JSON.parse(await readFile(BASELINE, 'utf8'))
  } catch {
    return { sha256: '', phase: 0 }
  }
}

/** Записать базовый хэш и честные размеры артефакта (chars/bytes). */
export async function writeBaseline(text, { phase } = {}) {
  const previous = await readBaseline()
  const sizes = artifactSizes(text)
  const data = {
    version: 1,
    phase: phase ?? previous.phase ?? 1,
    sha256: sha256(text),
    chars: sizes.chars,
    bytes: sizes.bytes,
    note: 'client.js собран из src/client/*.mjs. Не править вручную: node tools/build-client.mjs',
  }
  await writeFile(BASELINE, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return data
}

/** Артефакт в репозитории: без BOM, начинается с комментария и loader-вызова. */
export function artifactProblems(text) {
  const problems = []
  if (text.charCodeAt(0) === 0xfeff) problems.push('BOM в начале client.js')
  if (!/^\/\*\*/.test(text)) problems.push('client.js не начинается с блока-комментария')
  if (!text.includes('window.__ModuleLoader__.load(')) problems.push('в client.js нет window.__ModuleLoader__.load(')
  if (text.includes("require('react')") === false && text.includes('require("react")') === false && !text.includes('React')) {
    problems.push('в client.js не видно использования React')
  }
  return problems
}

async function main(argv) {
  const check = argv.includes('--check')
  const outIndex = argv.indexOf('--out')
  const outDir = outIndex >= 0 ? argv[outIndex + 1] : undefined
  if (!existsSync(ENTRY)) {
    const artifact = existsSync(ARTIFACT) ? await readFile(ARTIFACT, 'utf8') : ''
    const baseline = await readBaseline()
    const problems = artifactProblems(artifact)
    if (check) {
      if (baseline.sha256 && sha256(artifact) !== baseline.sha256) {
        console.error('client.js изменён вручную: базовый хэш не совпадает (tools/client-artifact.json)')
        process.exit(1)
      }
      if (problems.length > 0) {
        console.error(`client.js: ${problems.join('; ')}`)
        process.exit(1)
      }
      console.log('client.js: артефакт не менялся, базовый хэш совпал (фаза 0, src/client ещё нет)')
      process.exit(0)
    }
    console.error('нет src/client/index.mjs — исходники ещё не разбиты (фаза 0). Используйте --check для проверки артефакта.')
    process.exit(2)
  }
  const artifact = existsSync(ARTIFACT) ? await readFile(ARTIFACT, 'utf8') : ''
  const built = await buildOnce()
  const problems = artifactProblems(built)
  if (problems.length > 0) {
    console.error(`сборка client.js: ${problems.join('; ')}`)
    process.exit(1)
  }
  if (check) {
    const builtHash = sha256(built)
    const artifactHash = sha256(artifact)
    if (builtHash !== artifactHash) {
      console.error(`client.js устарел: собранный ${builtHash.slice(0, 12)}…, в репозитории ${artifactHash.slice(0, 12)}…`)
      console.error('выполните node tools/build-client.mjs')
      process.exit(1)
    }
    const baseline = await readBaseline()
    const sizes = artifactSizes(artifact)
    if (baseline.chars !== undefined && baseline.chars !== sizes.chars) {
      console.error(`baseline.chars устарел: ${baseline.chars}, у артефакта ${sizes.chars} — пересоберите`)
      process.exit(1)
    }
    if (baseline.bytes !== undefined && baseline.bytes !== sizes.bytes) {
      console.error(`baseline.bytes устарел: ${baseline.bytes}, у артефакта ${sizes.bytes} — пересоберите`)
      process.exit(1)
    }
    console.log(`client.js актуален: ${builtHash.slice(0, 12)}… (${sizes.chars} символов, ${sizes.bytes} байт)`)
    process.exit(0)
  }
  if (outDir) {
    const target = join(resolve(outDir), 'client.js')
    await writeFile(target, built, 'utf8')
    console.log(`собрано: ${target} (${built.length} байт)`)
    process.exit(0)
  }
  // Временный файл — рядом с артефактом: rename в другой том (tmpdir на C:,
  // проект на E:) падает с EXDEV и оставляет client.js удалённым.
  const tempFile = join(ROOT, `.client.js.tmp-${process.pid}`)
  try {
    await writeFile(tempFile, built, 'utf8')
    await rename(tempFile, ARTIFACT)
  } finally {
    await rm(tempFile, { force: true })
  }
  const baseline = await writeBaseline(built)
  console.log(`собрано: client.js (${baseline.chars} символов, ${baseline.bytes} байт, sha256 ${baseline.sha256.slice(0, 12)}…)`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
