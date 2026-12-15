/**
 * Журнал безвозвратного удаления (deletion ledger).
 *
 * Единственный след удалённой сессии — компактная строка без названия, размера,
 * родителя и содержимого:
 *
 *   {"v":1,"id":"<raw uuid>","at":1700000000000,"r":"user","j":"<jobId>"}
 *
 * Правила:
 *  - per-device append-only NDJSON: каждое устройство пишет только свой файл
 *    `deletions/<deviceId>.jsonl` (локально в `home/dsh-sync` и в зеркале);
 *  - объединение — union по идентификатору, независимо от устройства, времени
 *    и mtime; запись неизменяема, возраст и «воскрешение» не учитываются;
 *  - битая строка — fail-closed (`ledger/corrupt`): её нельзя молча пропустить
 *    или перезаписать, иначе удаление «воскреснет»;
 *  - `appendDeletion` вызывается ДО любого rm и делает fsync: ошибка записи
 *    означает, что удалять нельзя.
 *
 * `made-local` сюда не пишется: это локальное обещание (local-only), а не
 * удаление.
 */
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalSessionKey } from './session-modes.mjs'

export const LEDGER_DIR = 'deletions'
export const LEDGER_VERSION = 1

/** Допустимые причины удаления (компактный код в поле r). */
export const LEDGER_REASONS = Object.freeze(['user', 'cascade', 'dedupe', 'blank', 'auto', 'expired'])
const REASON_SET = new Set(LEDGER_REASONS)

/** Свести причины из старой модели (tombstone.reason) к кодам ledger. */
export function ledgerReasonOf(value, fallback = 'user') {
  switch (String(value ?? '')) {
    case 'manual':
    case 'user':
    case 'owner':
      return 'user'
    case 'children':
    case 'cascade':
      return 'cascade'
    case 'duplicate':
    case 'duplicates':
    case 'superseded':
    case 'dedupe':
      return 'dedupe'
    case 'blank':
      return 'blank'
    case 'expired':
      return 'expired'
    case 'prune':
    case 'auto':
    case 'size':
    case 'missing':
    case 'stale':
    case 'autodelete':
      return 'auto'
    default:
      return REASON_SET.has(String(value)) ? String(value) : fallback
  }
}

/** Идентификатор в ledger — канонический ключ (raw UUID без `session-`). */
export function normalizeLedgerId(sessionId) {
  return canonicalSessionKey(sessionId)
}

/** Безопасное имя файла устройства: без разделителей и `..`. */
export function ledgerDeviceFile(deviceId) {
  const raw = String(deviceId ?? '').trim()
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 120)
  return `${safe === '' ? 'device' : safe}.jsonl`
}

export function deletionLedgerDir(home) {
  return join(String(home ?? ''), 'dsh-sync', LEDGER_DIR)
}

export function repoLedgerDir(repoDir) {
  return join(String(repoDir ?? ''), LEDGER_DIR)
}

/** Строка ledger без необязательных пустых полей. */
export function makeLedgerEntry(sessionId, { at = Date.now(), reason = 'user', jobId } = {}) {
  const id = normalizeLedgerId(sessionId)
  if (id === '') throw new Error('ledger: пустой id сессии')
  const entry = {
    v: LEDGER_VERSION,
    id,
    at: Number.isFinite(at) ? Number(at) : Date.now(),
    r: ledgerReasonOf(reason),
  }
  if (typeof jobId === 'string' && jobId !== '') entry.j = jobId.slice(0, 120)
  return entry
}

function parseLedgerLine(line) {
  let value
  try {
    value = JSON.parse(line)
  } catch {
    return { error: 'invalid-json' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'not-object' }
  if (value.v !== LEDGER_VERSION) return { error: 'unsupported-version' }
  if (typeof value.id !== 'string' || normalizeLedgerId(value.id) === '') return { error: 'invalid-id' }
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return { error: 'invalid-at' }
  if (!REASON_SET.has(value.r)) return { error: 'invalid-reason' }
  const entry = { v: LEDGER_VERSION, id: normalizeLedgerId(value.id), at: value.at, r: value.r }
  if (typeof value.j === 'string' && value.j !== '') entry.j = value.j
  return { entry }
}

/** Прочитать один файл ledger. Экспортирована для тестов/мигратора. */
export async function readLedgerFile(file) {
  const result = { file, entries: [], errors: [], exists: true }
  let text
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      result.exists = false
      return result
    }
    result.errors.push({ file, line: 0, error: error?.code === 'EISDIR' ? 'is-directory' : 'read-failed' })
    return result
  }
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    const parsed = parseLedgerLine(line)
    if (parsed.error !== undefined) {
      result.errors.push({ file, line: index + 1, error: parsed.error })
      continue
    }
    result.entries.push(parsed.entry)
  }
  return result
}

async function listJsonl(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map(entry => ({ device: entry.name.slice(0, -'.jsonl'.length), path: join(dir, entry.name) }))
      .sort((left, right) => left.path.localeCompare(right.path))
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw error
  }
}

/**
 * Объединённый журнал из локального дома и зеркала.
 *
 * @param home каталог DSH
 * @param repoDir каталог зеркала (необязательно)
 * @param deviceId если задан — читать только свой локальный файл? Нет: union
 *   всегда читает все файлы; параметр оставлен для совместимости вызовов.
 * @returns {{ok:boolean, ids:Set<string>, entries:Map<string,object>,
 *   devices:string[], files:string[], errors:object[], code?:string}}
 */
export async function readDeletionLedger({ home, repoDir, deviceId } = {}) {
  const files = []
  const seenFiles = new Set()
  const errors = []
  for (const dir of [home === undefined ? '' : deletionLedgerDir(home), repoDir === undefined ? '' : repoLedgerDir(repoDir)]) {
    if (dir === '') continue
    let listed
    try {
      listed = await listJsonl(dir)
    } catch {
      errors.push({ file: dir, line: 0, error: 'read-failed' })
      continue
    }
    for (const item of listed) {
      if (seenFiles.has(item.path)) continue
      seenFiles.add(item.path)
      files.push(item)
    }
  }
  const ids = new Set()
  const entries = new Map()
  const devices = new Set()
  for (const item of files) {
    const parsed = await readLedgerFile(item.path)
    for (const error of parsed.errors) errors.push(error)
    if (!parsed.exists) continue
    devices.add(item.device)
    for (const entry of parsed.entries) {
      // Первая (самая ранняя) запись об id — каноническая; последующие не
      // меняют факт удаления, но могут дать jobId для аудита.
      if (!entries.has(entry.id)) entries.set(entry.id, entry)
      else if (entries.get(entry.id).j === undefined && entry.j !== undefined) {
        entries.set(entry.id, { ...entries.get(entry.id), j: entry.j })
      }
      ids.add(entry.id)
    }
  }
  const result = {
    ok: errors.length === 0,
    ids,
    entries,
    devices: [...devices].sort(),
    files: files.map(item => item.path),
    errors,
  }
  if (errors.length > 0) result.code = 'ledger/corrupt'
  return result
}

/** Безусловная проверка: id в ledger (в любой форме записи id). */
export function isDeleted(ledger, sessionId) {
  if (ledger === null || ledger === undefined) return false
  const id = normalizeLedgerId(sessionId)
  if (id === '') return false
  if (ledger instanceof Set) return ledger.has(id) || ledger.has(`session-${id}`)
  if (ledger instanceof Map) return ledger.has(id) || ledger.has(`session-${id}`)
  if (ledger.ids instanceof Set) return ledger.ids.has(id) || ledger.ids.has(`session-${id}`)
  if (Array.isArray(ledger)) return ledger.some(entry => normalizeLedgerId(entry?.id ?? entry) === id)
  return false
}

/** Бросить ошибку при битом ledger — вызывающий обязан ничего не удалять. */
export function assertLedgerClean(ledger) {
  if (ledger?.ok === true) return ledger
  const error = new Error('журнал удалений повреждён или недоступен — действие остановлено')
  error.code = 'ledger/corrupt'
  error.ledger = ledger
  throw error
}

async function syncDir(dir) {
  try {
    const handle = await fs.open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // fsync каталога не поддерживается на Windows — запись файла уже сброшена.
  }
}

/**
 * Дописать записи об удалении в файл устройства (NDJSON + fsync).
 * Уже известные этому устройству id не дублируются.
 */
export async function appendDeletionToFile(file, entries, { fsync = true } = {}) {
  const list = (Array.isArray(entries) ? entries : [entries]).filter(entry => entry !== undefined && entry !== null)
  const parsed = []
  for (const entry of list) {
    const result = parseLedgerLine(JSON.stringify(entry))
    if (result.error !== undefined) return { ok: false, code: 'ledger/invalid', error: result.error, appended: 0, file }
    parsed.push(result.entry)
  }
  if (parsed.length === 0) return { ok: true, appended: 0, file }
  await fs.mkdir(dirname(file), { recursive: true })
  const existing = await readLedgerFile(file)
  if (existing.errors.length > 0) {
    // Не дописываем к битому файлу: это не «починить», а потерять след.
    return { ok: false, code: 'ledger/corrupt', appended: 0, file, errors: existing.errors }
  }
  const known = new Set(existing.entries.map(entry => entry.id))
  const fresh = []
  for (const entry of parsed) {
    if (known.has(entry.id)) continue
    known.add(entry.id)
    fresh.push(entry)
  }
  if (fresh.length === 0) return { ok: true, appended: 0, skipped: parsed.length, file }
  const text = fresh.map(entry => JSON.stringify(entry)).join('\n') + '\n'
  let handle
  try {
    handle = await fs.open(file, 'a')
    await handle.writeFile(text, 'utf8')
    if (fsync) await handle.sync()
    await handle.close()
    handle = undefined
    if (fsync) await syncDir(dirname(file))
    return { ok: true, appended: fresh.length, skipped: parsed.length - fresh.length, file }
  } catch (error) {
    try { await handle?.close() } catch { /* ignore */ }
    return { ok: false, code: 'ledger/write-failed', appended: 0, file, error: error?.code ?? 'write-failed', message: 'не удалось записать журнал удалений' }
  }
}

/**
 * Записать удаление: сначала локальный файл устройства (источник истины), затем
 * файл в зеркале (если задан и ещё не сброшен fetch). Только после успеха
 * вызывающий может делать rm.
 *
 * @returns {{ok:boolean, appended:number, local?:object, repo?:object, code?:string}}
 */
export async function appendDeletion({
  home,
  repoDir,
  deviceId,
  ids,
  sessionId,
  reason = 'user',
  jobId,
  now = Date.now(),
  writeRepo = true,
  fsync = true,
} = {}) {
  const rawIds = ids === undefined ? [sessionId] : ids
  const at = Number.isFinite(now) ? now : Date.now()
  const entries = []
  for (const id of rawIds ?? []) {
    const normalized = normalizeLedgerId(id)
    if (normalized === '') continue
    entries.push(makeLedgerEntry(normalized, { at, reason, jobId }))
  }
  if (entries.length === 0) return { ok: true, appended: 0 }
  const file = ledgerDeviceFile(deviceId)
  let local
  if (typeof home === 'string' && home !== '') {
    local = await appendDeletionToFile(join(deletionLedgerDir(home), file), entries, { fsync })
    if (!local.ok) return { ...local, appended: 0 }
  }
  let repo
  if (writeRepo !== false && typeof repoDir === 'string' && repoDir !== '') {
    repo = await appendDeletionToFile(join(repoLedgerDir(repoDir), file), entries, { fsync })
    // Локальная запись уже durable: сбой записи в зеркало не отменяет
    // удаление (оно будет донесено publish/repeat), но сообщаем наверх.
  }
  const total = (local?.appended ?? 0) + (repo?.appended ?? 0)
  const ok = (local === undefined || local.ok === true)
  return {
    ok,
    appended: local?.appended ?? total,
    skipped: local?.skipped ?? 0,
    ...(local === undefined ? {} : { local }),
    ...(repo === undefined ? {} : { repo }),
    ...(repo !== undefined && repo.ok !== true ? { repoError: repo.code ?? 'ledger/write-failed' } : {}),
    ...(ok ? {} : { code: local?.code ?? 'ledger/write-failed' }),
  }
}

/** Скопировать локальный файл устройства в зеркало (NDJSON, идемпотентно). */
export async function publishDeletionLedger({ home, repoDir, deviceId, fsync = true } = {}) {
  if (typeof home !== 'string' || home === '' || typeof repoDir !== 'string' || repoDir === '') {
    return { ok: false, code: 'ledger/no-path', appended: 0 }
  }
  const file = ledgerDeviceFile(deviceId)
  const source = await readLedgerFile(join(deletionLedgerDir(home), file))
  if (!source.exists) return { ok: true, appended: 0, skipped: 0 }
  if (source.errors.length > 0) return { ok: false, code: 'ledger/corrupt', appended: 0, errors: source.errors }
  return appendDeletionToFile(join(repoLedgerDir(repoDir), file), source.entries, { fsync })
}

/**
 * Сжать файл устройства: убрать дубли id без потери записей. Атомарная запись
 * через tmp+rename. Битый файл не перезаписывается.
 */
export async function compactDeletionLedger(file) {
  const parsed = await readLedgerFile(file)
  if (!parsed.exists) return { ok: true, compacted: 0, entries: 0 }
  if (parsed.errors.length > 0) return { ok: false, code: 'ledger/corrupt', errors: parsed.errors }
  const seen = new Map()
  for (const entry of parsed.entries) {
    if (!seen.has(entry.id)) seen.set(entry.id, entry)
  }
  if (seen.size === parsed.entries.length) return { ok: true, compacted: 0, entries: seen.size }
  const text = [...seen.values()].map(entry => JSON.stringify(entry)).join('\n') + '\n'
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(tmp, text, 'utf8')
  await fs.rename(tmp, file)
  return { ok: true, compacted: parsed.entries.length - seen.size, entries: seen.size }
}

/** Сжать все файлы устройства в каталоге (локальном или зеркальном). */
export async function compactDeletionLedgerDir(dir) {
  let listed = []
  try {
    listed = await listJsonl(dir)
  } catch {
    return { ok: false, code: 'ledger/unreadable' }
  }
  let compacted = 0
  for (const item of listed) {
    const result = await compactDeletionLedger(item.path)
    if (result.ok !== true) return result
    compacted += result.compacted ?? 0
  }
  return { ok: true, compacted }
}

/** Сводка для отчёта/диагностики (без тяжёлых полей). */
export function ledgerSummary(ledger) {
  return {
    ok: ledger?.ok === true,
    count: ledger?.ids?.size ?? 0,
    devices: ledger?.devices ?? [],
    ...(ledger?.ok === true ? {} : { code: 'ledger/corrupt', errors: (ledger?.errors ?? []).slice(0, 10) }),
  }
}
