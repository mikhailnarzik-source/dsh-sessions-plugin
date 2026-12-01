/**
 * Проверка целостности зеркала.
 *
 * В `session.json` рядом с логом хранится `logHash` — sha256 от байтов лога.
 * Проверка пересчитывает хеш каждого лога и сравнивает с записанным: так
 * ловится порча файла или неполная копия (в том числе «тот же размер, другое
 * содержимое», которую не видит отпечаток по размеру).
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { encodeSegment } from './format.mjs'

const LOG_NAME = 'session.v4.jsonl.zstd'
const SIDECAR_NAME = 'session.json'

/** Каталог для копий, не прошедших проверку при приёме (внутри dsh-sync). */
export const VERIFY_QUARANTINE_DIR = 'verify-quarantine'

/** sha256 от байтов лога. */
export function logHashOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * `logHash` из зеркального `session.json` рядом с логом; '' — файла нет или
 * хеш не записан (старое зеркало: проверку пропускаем без ошибки).
 *
 * @returns {Promise<string>}
 */
export async function readMirrorLogHash(repoDir, projectId, sessionId) {
  try {
    const sidecar = JSON.parse(await readFile(
      join(repoDir, 'sessions', projectId, encodeSegment(sessionId), SIDECAR_NAME),
      'utf8',
    ))
    return typeof sidecar?.logHash === 'string' ? sidecar.logHash.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Положить копию лога, не прошедшую сверку с `logHash`, в карантин проверки.
 *
 * Карантин локальный (`<DSH_HOME>/dsh-sync/verify-quarantine/...`), а не
 * зеркальный `_deleted`: зеркало — производная удалённых сессий, и складывать
 * туда повреждённый лог нельзя (восстановление вернуло бы битую копию).
 * Рядом с логом — `verify.json` с ожидаемым и фактическим хешем.
 *
 * @returns {Promise<string>} каталог карантина.
 */
export async function quarantineIncomingLog({ home, projectId, sessionId, bytes, expected, actual, at }) {
  const dir = join(home, 'dsh-sync', VERIFY_QUARANTINE_DIR, projectId === '' ? '_unknown' : projectId, encodeSegment(sessionId))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), bytes)
  await writeFile(join(dir, 'verify.json'), `${JSON.stringify({
    id: sessionId,
    projectId,
    at: typeof at === 'string' && at !== '' ? at : new Date().toISOString(),
    expected,
    actual,
    size: bytes.length,
    note: 'лог из зеркала не совпал с logHash из session.json; копия не импортирована — это карантин проверки, а не удалённая сессия',
  }, null, 2)}\n`, 'utf8')
  return dir
}

/**
 * Проверить все логи проекта в зеркале.
 *
 * @returns {{ checked: number, ok: number, mismatched: string[], missingLog: string[],
 *   missingSidecar: string[], skipped: string[] }}
 */
export async function verifyMirror({ repoDir, projectId }) {
  const root = join(repoDir, 'sessions', projectId)
  const result = { checked: 0, ok: 0, mismatched: [], missingLog: [], missingSidecar: [], skipped: [] }
  if (!existsSync(root)) return result

  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name === '_deleted') continue
    if (/конфликт|conflicted copy|conflict copy/i.test(entry.name)) continue

    const dir = join(root, entry.name)
    const logPath = join(dir, LOG_NAME)
    const sidecarPath = join(dir, SIDECAR_NAME)

    let info
    try { info = await stat(logPath) } catch { result.missingLog.push(entry.name); continue }
    if (!info.isFile()) { result.missingLog.push(entry.name); continue }

    let sidecar
    try { sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) } catch { result.missingSidecar.push(entry.name); continue }

    const expected = typeof sidecar?.logHash === 'string' ? sidecar.logHash : ''
    if (expected === '') { result.skipped.push(entry.name); continue }

    result.checked += 1
    try {
      const actual = logHashOf(await readFile(logPath))
      if (actual === expected) result.ok += 1
      else result.mismatched.push(entry.name)
    } catch {
      result.mismatched.push(entry.name)
    }
  }
  return result
}

/** Человеческая строка для CLI. */
export function formatVerifyReport(result) {
  const lines = [
    `проверено логов: ${result.checked} · совпало: ${result.ok} · расхождений: ${result.mismatched.length}`,
  ]
  if (result.mismatched.length > 0) {
    lines.push('расхождения (файл повреждён или скопирован неполностью):')
    for (const id of result.mismatched.slice(0, 20)) lines.push('  ' + id)
    if (result.mismatched.length > 20) lines.push(`  … ещё ${result.mismatched.length - 20}`)
  }
  if (result.skipped.length > 0) lines.push(`без logHash (старые зеркала): ${result.skipped.length}`)
  if (result.missingSidecar.length > 0) lines.push(`без session.json: ${result.missingSidecar.length}`)
  if (result.missingLog.length > 0) lines.push(`без лога: ${result.missingLog.length}`)
  return lines.join('\n')
}
