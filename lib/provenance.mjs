/**
 * Происхождение последней версии сессии в общем зеркале.
 *
 * В `session.json` лежит содержимое сессии, но не история доставки. Чтобы на
 * другом устройстве после pull было видно, откуда пришла версия, push пишет
 * маленький общий индекс `provenance.json` в корне зеркала:
 *
 *   { "version": 1, "sessions": {
 *       "session-…": { "deviceId": "device-…", "at": "ISO-время отправки" }
 *   } }
 *
 * Файл аддитивный и необязательный: старые зеркала без него читаются как
 * пустой индекс, а ошибка его записи не должна отменять отправку сессий.
 * Для существующих git-зеркал при первом запуске индекс достраивается по
 * последнему коммиту, который трогал каталог сессии (миграция без потерь).
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { jsonText, writeFileAtomic } from './atomic-write.mjs'
import { git } from './git.mjs'

export const PROVENANCE_FILE = 'provenance.json'
export const PROVENANCE_VERSION = 1

/** Пустой индекс происхождения. */
export function emptyProvenance() {
  return { version: PROVENANCE_VERSION, sessions: {} }
}

function normalizeAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? '' : date.toISOString()
  }
  if (typeof value !== 'string' || value.trim() === '') return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

/** Нормализовать запись об устройстве; битые поля дают undefined. */
export function normalizeProvenanceEntry(value) {
  if (value === null || typeof value !== 'object') return undefined
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId.trim() : ''
  const at = normalizeAt(value.at)
  if (deviceId === '' || at === '') return undefined
  return { deviceId, at }
}

function normalizeProvenanceObject(parsed) {
  const result = emptyProvenance()
  if (parsed === null || typeof parsed !== 'object' || parsed.sessions === null || typeof parsed.sessions !== 'object') return result
  for (const [id, raw] of Object.entries(parsed.sessions)) {
    const entry = normalizeProvenanceEntry(raw)
    if (id !== '' && entry !== undefined) result.sessions[id] = entry
  }
  return result
}

/** Прочитать индекс; отсутствие или повреждение — пустой индекс. */
export async function readProvenance(repoDir) {
  if (typeof repoDir !== 'string' || repoDir === '') return emptyProvenance()
  try {
    return normalizeProvenanceObject(JSON.parse(await readFile(join(repoDir, PROVENANCE_FILE), 'utf8')))
  } catch {
    return emptyProvenance()
  }
}

/** Записать индекс атомарно; возвращает true при успехе. */
export async function writeProvenance(repoDir, provenance) {
  try {
    await writeFileAtomic(join(repoDir, PROVENANCE_FILE), jsonText(normalizeProvenanceObject(provenance)))
    return true
  } catch {
    return false
  }
}

/** Запись для сессии с учётом префикса/id-формы (терпимо к старым ключам). */
export function provenanceEntryOf(provenance, sessionId) {
  const sessions = provenance?.sessions ?? {}
  const raw = String(sessionId ?? '')
  if (raw === '') return undefined
  const prefixed = raw.startsWith('session-') ? raw : `session-${raw}`
  return normalizeProvenanceEntry(sessions[prefixed] ?? sessions[raw])
}

/** Отметить отправленные сессии как версии этого устройства. */
export function notePushProvenance(provenance, { ids = [], deviceId = '', at = new Date().toISOString() } = {}) {
  const entry = normalizeProvenanceEntry({ deviceId, at })
  if (entry === undefined) return false
  let changed = false
  for (const raw of ids ?? []) {
    const id = String(raw ?? '').trim()
    if (id === '') continue
    const current = normalizeProvenanceEntry(provenance.sessions[id])
    if (current?.deviceId === entry.deviceId && current?.at === entry.at) continue
    provenance.sessions[id] = { ...entry }
    changed = true
  }
  return changed
}

/**
 * После появления индекса впервые заполнить происхождение у старых записей
 * ledger, которые уже синхронизированы. Направление выводим по отправителю:
 * собственная отправка — push, чужое устройство — pull. Если версия в
 * зеркале новее последней локальной синхронизации, запись не трогаем:
 * она ещё не получена (или ждёт разрешения конфликта).
 *
 * @returns {number} сколько записей ledger дополнено
 */
export function backfillLedgerProvenance(ledger, provenance, { ownDeviceId = '', at = new Date().toISOString() } = {}) {
  if (ledger === null || typeof ledger !== 'object' || ledger.sessions === null || typeof ledger.sessions !== 'object') return 0
  let changed = 0
  for (const [id, record] of Object.entries(ledger.sessions)) {
    if (record === null || typeof record !== 'object' || record.provenance !== undefined) continue
    const origin = provenanceEntryOf(provenance, id)
    if (origin === undefined) continue
    const originMs = Date.parse(origin.at)
    if (Number.isFinite(record.at) && Number.isFinite(originMs) && record.at + 1000 < originMs) continue
    const own = ownDeviceId !== '' && origin.deviceId === ownDeviceId
    const recordMs = Number.isFinite(record.at) ? record.at : NaN
    record.provenance = own
      ? { direction: 'push', deviceId: origin.deviceId, at: origin.at }
      : {
          direction: 'pull',
          deviceId: origin.deviceId,
          at: Number.isFinite(recordMs) ? new Date(recordMs).toISOString() : at,
          sourceAt: origin.at,
        }
    changed += 1
  }
  return changed
}

/**
 * Достроить индекс по git-истории для существующего зеркала.
 *
 * Берём последний коммит, который менял каталог сессии: его сообщение
 * `dsh-sync: push from <device-id> (<ISO>)` уже содержит устройство и время.
 * Один проход `git log` вместо вызова git на каждую сессию; ошибки игнорируем.
 */
export async function backfillProvenanceFromGit(repoDir) {
  const result = emptyProvenance()
  if (typeof repoDir !== 'string' || repoDir === '' || !existsSync(join(repoDir, '.git'))) return result
  let log
  try {
    log = await git(repoDir, [
      'log', '-n', '2000', '--format=@@@%H%x09%cI%x09%s', '--name-only', '--diff-filter=ACMR', '--', 'sessions',
    ], { allowFailure: true })
  } catch {
    return result
  }
  if (!log || log.code !== 0) return result
  let current
  for (const rawLine of String(log.stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('@@@')) {
      const [hash = '', commitAt = '', ...subjectParts] = line.slice(3).split('\t')
      current = undefined
      const subject = subjectParts.join('\t')
      const who = subject.match(/^dsh-sync:\s*push from\s+(\S+)/)
      if (who === null) continue
      const when = subject.match(/\(([^()]+)\)\s*$/)
      const at = normalizeAt(when?.[1] ?? commitAt)
      const deviceId = who[1].trim()
      if (deviceId === '' || at === '') continue
      current = { hash, deviceId, at }
      continue
    }
    if (current === undefined) continue
    const parts = line.split('/')
    if (parts[0] !== 'sessions' || parts.length < 4) continue
    const dir = parts[2]
    if (dir === '' || dir.startsWith('_')) continue
    const id = dir.startsWith('session-') ? dir : `session-${dir}`
    if (result.sessions[id] !== undefined) continue
    result.sessions[id] = { deviceId: current.deviceId, at: current.at }
  }
  return result
}

/**
 * Записать в индекс устройства-отправители для только что отправленных сессий.
 * При первом запуске на старом git-зеркале сначала достраивает историю.
 *
 * @returns {Promise<{written:boolean, entries:number}>}
 */
export async function recordPushProvenance(repoDir, { deviceId = '', ids = [], at = new Date().toISOString() } = {}) {
  if (typeof repoDir !== 'string' || repoDir === '') return { written: false, entries: 0 }
  const list = [...new Set((ids ?? []).map(id => String(id ?? '').trim()).filter(id => id !== ''))]
  const entry = normalizeProvenanceEntry({ deviceId, at })
  if (list.length === 0 || entry === undefined) return { written: false, entries: 0 }
  const file = join(repoDir, PROVENANCE_FILE)
  let provenance = await readProvenance(repoDir)
  let changed = false
  if (!existsSync(file)) {
    const backfilled = await backfillProvenanceFromGit(repoDir)
    if (Object.keys(backfilled.sessions).length > 0) {
      provenance = backfilled
      changed = true
    }
  }
  if (notePushProvenance(provenance, { ids: list, deviceId, at })) changed = true
  if (!changed) return { written: false, entries: Object.keys(provenance.sessions).length }
  const written = await writeProvenance(repoDir, provenance)
  return { written, entries: Object.keys(provenance.sessions).length }
}
