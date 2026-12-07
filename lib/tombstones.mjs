/**
 * «Надгробия»: отметки об удалённых сессиях, чтобы удаление доехало до других
 * устройств и чтобы его можно было отменить.
 *
 * Файл `tombstones.json` лежит в зеркале и попадает в тот же коммит, что и
 * удаление. У каждой метки есть:
 *
 *   reason — почему удалено: manual (пользователь), prune (автоочистка при
 *            отправке), expired (истёк 30-дневный карантин), replaced
 *            (карантинная копия заменена новой), restored (удаление отменено),
 *            children (субагент ушёл вместе с родителем, поле parent),
 *            duplicate (в зеркале уже есть копия этой сессии),
 *            made-local (сессия переведена в локальные),
 *            superseded (заменена более новой копией с другого устройства);
 *   by     — кто удалил: owner (пользователь) или sync (синхронизация);
 *   at     — когда;
 *   device — с какого устройства.
 *
 * Удаление на устройстве не стирает данные мгновенно: локальная копия
 * переносится в ~/.dsh/dsh-sync/deleted/<время>/, а копия в зеркале — в
 * sessions/<проект>/_deleted/<id>/. Оттуда сессию можно вернуть кнопкой
 * «Восстановить» (30 дней, пока карантин не вычищен).
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { encodeSegment } from './format.mjs'
import { LOG_NAME, localSessionDir, remapTo } from './store.mjs'
import {
  canonicalSessionKey,
  findSessionKey,
  idForms,
  isSessionUuid,
  normalizeSessionId,
  sameSessionId,
} from './session-modes.mjs'

export const TOMBSTONES_FILE = 'tombstones.json'
/**
 * Подкаталог бэкапов tombstones.json внутри `<DSH_HOME>/dsh-sync/backups/<stamp>/`.
 * Бэкап лежит ВНЕ зеркала: иначе `git add -A` закоммитил бы его, а папка-бэкенд
 * выгрузила бы его в облако.
 */
export const TOMBSTONES_BACKUP_DIR = 'tombstones'
/** Префикс временных файлов атомарной записи: по нему убираем брошенные. */
const TOMBSTONES_TMP_PREFIX = '.dsh-sync-tombstones-'
/** Брошенный временный файл моложе этого возраста не трогаем (активный писатель). */
const TOMBSTONES_TMP_STALE_MS = 60_000
/** Версия формата: во второй появились reason/by и прочие метки. */
export const TOMBSTONES_VERSION = 2
/** Папка карантина внутри проекта зеркала. */
export const QUARANTINE_DIR = '_deleted'
/** Сколько дней удалённая сессия лежит в карантине зеркала. */
export const QUARANTINE_DAYS = 30
/** Файл рядом с карантинной копией: когда и почему удалена. */
export const DELETED_AT_FILE = 'deleted-at.json'
/** Описание сессии (название и т. п.), которое кладёт каталог зеркала. */
export const SESSION_SIDECAR_FILE = 'session.json'

/**
 * Допустимые причины удаления.
 *
 * duplicate/made-local/superseded появились позже: старые записи их не знают,
 * миграция не нужна — при чтении они сохраняются как есть, а неизвестные
 * причины по-прежнему считаются manual.
 */
export const TOMBSTONE_REASONS = [
  'manual',
  'prune',
  'expired',
  'replaced',
  'restored',
  'children',
  'duplicate',
  'made-local',
  'superseded',
  // Пустая сессия (только заголовок, без названия и переписки): авто-карантин
  // через blankQuarantineHours часов. Пишется в deleted-at.json, не в метку
  // зеркала: пустые сессии туда не отправляются.
  'blank',
]
/** Допустимые авторы удаления. */
export const TOMBSTONE_BY = ['owner', 'sync']

const DAY_MS = 24 * 60 * 60_000

function isoNow(now) {
  const value = now instanceof Date ? now.getTime() : Number(now ?? Date.now())
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString()
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

/** Старые метки знали только at/device: достраиваем обязательные поля. */
function normalizeEntry(entry, fallbackAt) {
  const source = entry !== null && typeof entry === 'object' ? entry : {}
  const normalized = { ...source }
  normalized.at = text(source.at) !== '' ? source.at : (fallbackAt ?? isoNow())
  normalized.device = text(source.device)
  normalized.reason = TOMBSTONE_REASONS.includes(source.reason) ? source.reason : 'manual'
  normalized.by = TOMBSTONE_BY.includes(source.by) ? source.by : 'owner'
  return normalized
}

// --- единая идентичность raw/prefixed в надгробиях -------------------------
//
// Новые сессии DSH хранят id без префикса (`<uuid>`), старые — `session-<uuid>`.
// В `tombstones.json` обе формы могли появиться рядом (панель пишет одну,
// синхронизация другую). Это один id: при чтении и записи записи объединяются
// в один ключ — в той форме, в которой реально существует каталог/сессия
// (файловый канон), иначе в raw-форме для новых сессий. Поиск и снятие метки
// всегда идут по обеим формам.

/** Время метки: `at`, для restored — самое позднее из at/restoredAt. */
function entryTimeOf(entry) {
  let best = Number.NEGATIVE_INFINITY
  for (const value of [entry?.at, entry?.restoredAt]) {
    const ms = Date.parse(String(value ?? ''))
    if (Number.isFinite(ms) && ms > best) best = ms
  }
  return best
}

/** Поля метки, которые при слиянии дублей не должны потеряться. */
const MERGE_TEXT_FIELDS = ['parent', 'title', 'projectId', 'deletedFrom', 'restoredFrom', 'restoredBy', 'restoredDevice', 'device']

/**
 * Слить две записи одного id (raw/prefixed): max(at), объединение
 * parent/title/size/bytes/projectId/restoredFrom и прочих пояснений.
 */
export function mergeTombstoneEntries(left, right) {
  if (left === undefined) return right === undefined ? undefined : { ...right }
  if (right === undefined) return { ...left }
  const leftAt = Date.parse(String(left.at ?? ''))
  const rightAt = Date.parse(String(right.at ?? ''))
  const [newer, older] = Number.isFinite(rightAt) && (!Number.isFinite(leftAt) || rightAt > leftAt)
    ? [right, left]
    : [left, right]
  const merged = { ...older, ...newer }
  for (const field of MERGE_TEXT_FIELDS) {
    const value = merged[field]
    if (typeof value === 'string' && value !== '') continue
    const fallback = older[field]
    if (typeof fallback === 'string' && fallback !== '') merged[field] = fallback
  }
  for (const field of ['size', 'bytes']) {
    const a = Number(older[field])
    const b = Number(newer[field])
    const best = Math.max(Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 0)
    if (best > 0) merged[field] = best
  }
  if (older.replaced === true || newer.replaced === true) merged.replaced = true
  const olderRestored = Date.parse(String(older.restoredAt ?? ''))
  const newerRestored = Date.parse(String(newer.restoredAt ?? ''))
  if (Number.isFinite(olderRestored) || Number.isFinite(newerRestored)) {
    merged.restoredAt = (Number.isFinite(newerRestored) && (!Number.isFinite(olderRestored) || newerRestored >= olderRestored)
      ? newer.restoredAt
      : older.restoredAt)
  }
  return merged
}

/** Имена каталогов сессий зеркала (верхний уровень и один уровень `_deleted`). */
async function mirrorDirectoryNames(repoDir) {
  const names = new Set()
  const sessionsRoot = join(repoDir, 'sessions')
  let projects = []
  try {
    projects = (await readdir(sessionsRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return names
  }
  for (const projectId of projects) {
    const projectDir = join(sessionsRoot, projectId)
    let entries = []
    try {
      entries = (await readdir(projectDir, { withFileTypes: true })).filter(entry => entry.isDirectory())
    } catch {
      continue
    }
    for (const entry of entries) {
      names.add(entry.name)
      if (entry.name !== QUARANTINE_DIR) continue
      let quarantineEntries = []
      try {
        quarantineEntries = (await readdir(join(projectDir, QUARANTINE_DIR), { withFileTypes: true }))
          .filter(item => item.isDirectory())
          .map(item => item.name)
      } catch {
        // карантина может не быть
      }
      for (const name of quarantineEntries) {
        names.add(name)
        // `_deleted/<stamp>/<id>`: во вложенном каталоге лежит реальная копия.
        try {
          for (const inner of await readdir(join(projectDir, QUARANTINE_DIR, name), { withFileTypes: true })) {
            if (inner.isDirectory()) names.add(inner.name)
          }
        } catch {
          // это уже каталог сессии, а не метка времени
        }
      }
    }
  }
  return names
}

/**
 * Форма, под которой реально существует сессия: ищем каталог в обеих формах.
 * Единственная существующая форма побеждает; обе — raw (файловый канон новых).
 */
function existingDirectoryForm(sessionId, directoryNames) {
  const forms = idForms(sessionId)
  const present = forms.filter(form => directoryNames.has(encodeSegment(form)))
  if (present.length === 0) return ''
  if (present.length === 1) return present[0]
  return forms[0]
}

/**
 * Привести набор меток к одному ключу на id. Ничего не теряет: дубли сливаются
 * (max at + merge полей), ключ выбирается по реально существующей форме.
 *
 * @param {Record<string, object>} sessions метки (ключи могут быть в двух формах)
 * @param {Set<string>} directoryNames имена каталогов сессий зеркала
 * @returns {Record<string, object>}
 */
export function migrateTombstoneKeys(sessions, directoryNames = new Set()) {
  const result = {}
  const keyByCanonical = new Map()
  for (const [sessionId, entry] of Object.entries(sessions ?? {})) {
    if (typeof sessionId !== 'string' || sessionId === '') continue
    const canonical = canonicalSessionKey(sessionId)
    if (canonical === '') continue
    const existingKey = keyByCanonical.get(canonical)
    if (existingKey === undefined) {
      keyByCanonical.set(canonical, sessionId)
      result[sessionId] = { ...entry }
      continue
    }
    // Дубль raw/prefixed: сливаем в один ключ, ничего не теряя.
    const realForm = existingDirectoryForm(canonical, directoryNames)
    const merged = mergeTombstoneEntries(result[existingKey], entry)
    const targetKey = realForm !== '' ? realForm : (entryTimeOf(entry) > entryTimeOf(result[existingKey]) ? sessionId : existingKey)
    delete result[existingKey]
    for (const key of Object.keys(result)) {
      if (key !== targetKey && canonicalSessionKey(key) === canonical) delete result[key]
    }
    result[targetKey] = merged
    keyByCanonical.set(canonical, targetKey)
  }
  return result
}

/** Перевести одиночный ключ метки в реально существующую форму (если она ясна). */
async function migrateSingleKeyForms(repoDir, sessions) {
  const uuids = Object.keys(sessions).filter(key => isSessionUuid(key))
  if (uuids.length === 0) return sessions
  const directoryNames = await mirrorDirectoryNames(repoDir)
  if (directoryNames.size === 0) return sessions
  const result = {}
  for (const [sessionId, entry] of Object.entries(sessions)) {
    if (!isSessionUuid(sessionId)) {
      result[sessionId] = entry
      continue
    }
    const realForm = existingDirectoryForm(sessionId, directoryNames)
    const targetKey = realForm !== '' ? realForm : sessionId
    if (targetKey !== sessionId && findSessionKey(result, targetKey) !== undefined) {
      const existingKey = findSessionKey(result, targetKey)
      result[existingKey] = mergeTombstoneEntries(result[existingKey], entry)
      continue
    }
    result[targetKey] = result[targetKey] === undefined ? entry : mergeTombstoneEntries(result[targetKey], entry)
  }
  return result
}

/** Ключ существующей метки для id в любой форме. */
export function tombstoneKeyOf(data, sessionId) {
  return findSessionKey(data?.sessions ?? {}, sessionId)
}

/** Метка удаления для id в любой форме (raw/prefixed, NFD/NFC). */
export function tombstoneOf(data, sessionId) {
  const key = tombstoneKeyOf(data, sessionId)
  return key === undefined ? undefined : data.sessions[key]
}

/** Домашний каталог DSH — так же, как его вычисляет lib/mirror-write.mjs. */
export function defaultDshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return configured !== '' ? configured : join(homedir(), '.dsh')
}

/**
 * Каталог бэкапов tombstones.json: `<DSH_HOME>/dsh-sync/backups/<stamp>/tombstones`.
 * `stamp` — в формате dsh-sync (`2026-12-03T21-04-42-123Z`), поэтому GC убирает
 * старые бэкапы вместе с остальными.
 */
export function tombstonesBackupDir(home, now = Date.now()) {
  const value = Number(now)
  const stamp = new Date(Number.isFinite(value) ? value : Date.now()).toISOString().replace(/[:.]/g, '-')
  const base = typeof home === 'string' && home.trim() !== '' ? home.trim() : defaultDshHome()
  return join(base, 'dsh-sync', 'backups', stamp, TOMBSTONES_BACKUP_DIR)
}

/**
 * Разобрать текст файла меток.
 *
 * @returns {{ ok: true, parsed: object } | { ok: false, error: string }}
 */
function parseTombstonesText(raw) {
  const source = typeof raw === 'string' ? raw.replace(/^\uFEFF/, '') : ''
  if (source.trim() === '') return { ok: false, error: 'файл пуст' }
  let parsed
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'ожидался JSON-объект' }
  }
  if (parsed.sessions === null || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions)) {
    return { ok: false, error: 'нет объекта sessions' }
  }
  return { ok: true, parsed }
}

/**
 * Прочитать надгробия.
 *
 * Отличает три состояния и не валит вызывающих исключением:
 *   - файла нет → `{ sessions: {}, missing: true }`;
 *   - файл есть и валиден → метки;
 *   - файл битый (обрезан, не JSON, нет sessions) → `{ sessions: {}, corrupt: true, error }`.
 *     Такой файл НЕЛЬЗЯ молча перезаписывать и нельзя коммитить как есть:
 *     вызывающие обязаны показать предупреждение, а `writeTombstones` перед
 *     перезаписью положит копию в бэкап (см. `wasCorrupt`).
 *   - файл есть, но не читается (EACCES и т.п.) → `{ unreadable: true, error }`:
 *     это не «пусто», писать поверх него тоже нельзя.
 *
 * @returns {Promise<{ version: number, sessions: object, corrupt: boolean,
 *   missing: boolean, unreadable?: boolean, error?: string }>}
 */
export async function readTombstones(repoDir) {
  const path = join(repoDir, TOMBSTONES_FILE)
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { version: TOMBSTONES_VERSION, sessions: {}, corrupt: false, missing: true }
    }
    return {
      version: TOMBSTONES_VERSION,
      sessions: {},
      corrupt: false,
      missing: false,
      unreadable: true,
      error: `${TOMBSTONES_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const parsed = parseTombstonesText(raw)
  if (parsed.ok !== true) {
    return {
      version: TOMBSTONES_VERSION,
      sessions: {},
      corrupt: true,
      missing: false,
      error: `${TOMBSTONES_FILE}: ${parsed.error}`,
    }
  }
  const sessions = {}
  for (const [sessionId, entry] of Object.entries(parsed.parsed.sessions)) {
    if (typeof sessionId !== 'string' || sessionId === '') continue
    sessions[sessionId] = normalizeEntry(entry)
  }
  // raw и prefixed одного id — одна метка; ключ — реально существующая форма.
  const migrated = await migrateSingleKeyForms(repoDir, migrateTombstoneKeys(sessions))
  return { version: TOMBSTONES_VERSION, sessions: migrated, corrupt: false, missing: false }
}

/** Убрать временные файлы прошлых (жёстко оборванных) записей: им не место в коммите. */
async function cleanStaleTombstonesTmp(dir) {
  let entries
  try {
    entries = await readdir(dir)
  } catch {
    return
  }
  const staleBefore = Date.now() - TOMBSTONES_TMP_STALE_MS
  for (const name of entries) {
    if (!name.startsWith(TOMBSTONES_TMP_PREFIX) || !name.endsWith('.tmp')) continue
    try {
      const info = await stat(join(dir, name))
      if (info.mtimeMs > staleBefore) continue
      await rm(join(dir, name), { force: true })
    } catch {
      // файл уже исчез или занят — уборка не критична
    }
  }
}

/** fsync каталога (на Windows/сетевых ФС может быть недоступен — не критично). */
async function syncDirectory(dir) {
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch {
    // некоторые ФС не дают открыть каталог на чтение — rename уже атомарен
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

/**
 * Атомарная запись меток: временный файл в том же каталоге, fsync, rename поверх.
 * При ошибке временный файл убирается, а старый `tombstones.json` остаётся как
 * был — метки не теряются наполовину.
 */
async function writeTombstonesAtomic(path, text) {
  const dir = dirname(path)
  await cleanStaleTombstonesTmp(dir)
  const tmp = join(dir, `${TOMBSTONES_TMP_PREFIX}${TOMBSTONES_FILE}.${process.pid}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(tmp, 'w')
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tmp, path)
    await syncDirectory(dir)
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Бэкап текущего tombstones.json перед перезаписью.
 *
 * Бэкап обязателен: битый файл иначе был бы потерян без следа, а исправный —
 * единственная копия меток. Ошибка бэкапа отменяет запись (лучше не записать
 * метки, чем перезаписать единственный файл без копии).
 *
 * @returns {{ backup: string, wasCorrupt: boolean }}
 */
async function backupTombstonesBeforeWrite(path, options = {}) {
  let bytes
  try {
    bytes = await readFile(path)
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { backup: '', wasCorrupt: false }
    }
    throw new Error(
      `не удалось прочитать ${TOMBSTONES_FILE} перед бэкапом: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const parsed = parseTombstonesText(bytes.toString('utf8'))
  const dir = typeof options.backupDir === 'string' && options.backupDir !== ''
    ? options.backupDir
    : tombstonesBackupDir(options.home, options.now)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const suffix = parsed.ok === true ? '' : '-corrupt'
  const target = join(dir, `tombstones-${stamp}${suffix}-${randomUUID().slice(0, 8)}.json`)
  try {
    await mkdir(dir, { recursive: true })
    await copyFile(path, target)
  } catch (error) {
    throw new Error(
      `не удалось сделать бэкап ${TOMBSTONES_FILE} перед перезаписью: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  return { backup: target, wasCorrupt: parsed.ok !== true }
}

/**
 * Записать надгробия с нормализованными полями.
 *
 * Запись атомарная (tmp + fsync + rename). Перед перезаписью существующего
 * файла делается бэкап вне зеркала; если бэкап сделать не удалось — запись
 * отменяется, исключение сообщает причину. Возвращает `{ written, path,
 * backup, wasCorrupt }`; `wasCorrupt: true` значит, что поверх битого файла
 * записан новый — вызывающий должен сказать об этом пользователю, а не молчать.
 *
 * @param {string} repoDir каталог зеркала
 * @param {{ sessions?: object }} data метки
 * @param {{ home?: string, now?: number, backup?: boolean, backupDir?: string }} [options]
 */
export async function writeTombstones(repoDir, data, options = {}) {
  const normalizedSessions = {}
  for (const [sessionId, entry] of Object.entries(data?.sessions ?? {})) {
    if (typeof sessionId !== 'string' || sessionId === '') continue
    normalizedSessions[sessionId] = normalizeEntry(entry)
  }
  // Дубли raw/prefixed сливаются в один ключ — в реальной форме сессии.
  const sessions = await migrateSingleKeyForms(repoDir, migrateTombstoneKeys(normalizedSessions))
  await mkdir(repoDir, { recursive: true })
  const path = join(repoDir, TOMBSTONES_FILE)
  const backup = options.backup === false
    ? { backup: '', wasCorrupt: false }
    : await backupTombstonesBeforeWrite(path, options)
  try {
    await writeTombstonesAtomic(path, `${JSON.stringify({ version: TOMBSTONES_VERSION, sessions }, null, 2)}\n`)
  } catch (error) {
    throw new Error(
      `не удалось записать ${TOMBSTONES_FILE}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  return { written: true, path, backup: backup.backup, wasCorrupt: backup.wasCorrupt }
}

/**
 * Действует ли пометка: «снятая» (reason=restored) больше не удаляет сессию —
 * она оставлена в истории как след отмены.
 */
export function isActiveTombstone(entry) {
  return entry !== null && entry !== undefined && typeof entry === 'object' && entry.reason !== 'restored'
}

/**
 * Добавить метку удаления.
 *
 * @param data — надгробия (результат readTombstones).
 * @param sessionId — удалённая сессия.
 * @param deviceId — устройство, где произошло удаление.
 * @param meta — { reason, by, title, size, bytes, replaced, projectId }.
 */
export function addTombstone(data, sessionId, deviceId, meta = {}) {
  const entry = {
    at: isoNow(meta.at),
    device: typeof deviceId === 'string' && deviceId !== '' ? deviceId : 'device',
    reason: TOMBSTONE_REASONS.includes(meta.reason) ? meta.reason : 'manual',
    by: TOMBSTONE_BY.includes(meta.by) ? meta.by : 'owner',
  }
  const title = text(meta.title).trim()
  if (title !== '') entry.title = title.slice(0, 160)
  if (Number.isFinite(meta.size) && meta.size > 0) entry.size = Math.trunc(meta.size)
  if (Number.isFinite(meta.bytes) && meta.bytes > 0) entry.bytes = Math.trunc(meta.bytes)
  // Субагент удалён вместе с родителем: по этой ссылке его вернут вместе с ним.
  if (text(meta.parent).trim() !== '') entry.parent = text(meta.parent).trim()
  if (meta.replaced === true) entry.replaced = true
  if (text(meta.projectId) !== '') entry.projectId = meta.projectId
  if (data.sessions === undefined || data.sessions === null) data.sessions = {}
  // Обновляем существующую метку в её форме (raw/prefixed), а не создаём дубль.
  const given = String(sessionId ?? '').trim()
  const key = findSessionKey(data.sessions, given) ?? given
  data.sessions[key] = entry
  return data
}

/** Убрать пометку совсем — в обеих формах id. */
export function dropTombstone(data, sessionId) {
  if (data === null || data === undefined || data.sessions === null || data.sessions === undefined) return false
  let removed = false
  for (const key of Object.keys(data.sessions)) {
    if (key === sessionId || sameSessionId(key, sessionId)) {
      delete data.sessions[key]
      removed = true
    }
  }
  return removed
}

/**
 * Снять пометку удаления в git-состоянии: пометить restored.
 *
 * Такая запись остаётся в файле как история, но приём и отправка её больше не
 * применяют: сессия возвращена. Ближайшая отправка вычистит исторические
 * пометки, поэтому файл не растёт.
 */
export function markRestored(data, sessionId, meta = {}) {
  const key = tombstoneKeyOf(data, sessionId)
  if (key === undefined) return undefined
  const entry = data.sessions[key]
  if (entry === undefined) return undefined
  entry.restoredFrom = entry.reason
  entry.reason = 'restored'
  entry.by = TOMBSTONE_BY.includes(meta.by) ? meta.by : 'owner'
  entry.restoredAt = isoNow(meta.at)
  entry.restoredBy = entry.by
  if (text(meta.device) !== '') entry.restoredDevice = meta.device
  return entry
}

/** Отметить истёкший карантин: восстановить уже нельзя, пометка остаётся. */
export function markExpired(data, sessionId, meta = {}) {
  const key = tombstoneKeyOf(data, sessionId)
  if (key === undefined) return undefined
  const entry = data.sessions[key]
  if (entry === undefined || !isActiveTombstone(entry)) return undefined
  entry.reason = 'expired'
  entry.by = TOMBSTONE_BY.includes(meta.by) ? meta.by : 'sync'
  entry.expiredAt = isoNow(meta.at)
  entry.expiredBy = entry.by
  return entry
}

/**
 * Свежие ручные пометки, которые ещё не попали в коммит зеркала.
 *
 * Панельное удаление пишет `tombstones.json` сразу, а перед отправкой
 * git-зеркало приводится к удалённой ветке (`fetch` + `reset --hard`) — без
 * этого переноса только что записанная пометка была бы затёрта и удаление
 * стало бы «автоматическим» (prune/sync). Берём только manual/owner не старше
 * 15 минут: старые записи уже не «свежие изменения», а история.
 *
 * @param data — надгробия, прочитанные до синхронизации рабочего дерева.
 * @param options.now — текущее время, maxAgeMs — окно свежести.
 * @returns объект сессия → метка.
 */
export function pendingManualTombstones(data, { now = Date.now(), maxAgeMs = 15 * 60_000 } = {}) {
  const result = {}
  const current = Number.isFinite(now) ? now : Date.now()
  for (const [sessionId, entry] of Object.entries(data?.sessions ?? {})) {
    if (entry === null || typeof entry !== 'object') continue
    // Ручные пометки: удаление из панели и его «хвост» — дети, ушедшие вместе
    // с родителем. Обе метки пишутся до fetch+reset, поэтому переносятся поверх.
    const manual = entry.reason === 'manual' || entry.reason === 'children'
    if (!manual || entry.by !== 'owner') continue
    const atMs = Date.parse(text(entry.at))
    if (!Number.isFinite(atMs) || current - atMs > maxAgeMs) continue
    result[sessionId] = { ...entry }
  }
  return result
}

/**
 * Добавить свежие ручные пометки, которых нет в прочитанных после
 * синхронизации надгробиях.
 * @returns сколько пометок перенесено.
 */
export function mergePendingManualTombstones(data, pending) {
  let merged = 0
  for (const [sessionId, entry] of Object.entries(pending ?? {})) {
    if (data.sessions[sessionId] !== undefined) continue
    data.sessions[sessionId] = { ...entry }
    merged += 1
  }
  return merged
}

/**
 * Снимок всех активных удалений. В отличие от свежих ручных пометок, он
 * переживает fetch+reset даже спустя часы: чужое/старое зеркало не должно
 * стирать уже закоммиченные удаления и «воскрешать» сессии.
 * @param {object} data — надгробия
 * @returns {object} sessionId → активная метка
 */
export function snapshotActiveTombstones(data) {
  const result = {}
  for (const [sessionId, entry] of Object.entries(data?.sessions ?? {})) {
    if (isActiveTombstone(entry)) result[sessionId] = { ...entry }
  }
  return result
}

/** Сколько дней хранить историю restored: снятие метки не должно теряться. */
export const RESTORED_RETENTION_DAYS = 30

/**
 * Контракт слияния дублей меток: один id — один ключ. Побеждает max(at),
 * поля parent/title/size/bytes/restoredFrom объединяются, ничего не теряется;
 * ключ выбирается по реально существующей форме каталога (raw у новых сессий).
 */
export const TOMBSTONE_KEY_MERGE_HINT = 'one id — one key: max(at), merge parent/title/size/restoredFrom, real form wins'

/**
 * Снимок меток, переживающий fetch+reset: все активные удаления и история
 * `restored` не старше `restoredRetentionDays` дней.
 *
 * Раньше снимок содержал только активные метки, поэтому восстановление,
 * сделанное на одном устройстве, стиралось stale-push другого: после reset
 * файла restored-метки не было, и следующий проход снова удалял сессию. Теперь
 * restored едет в снимке со своим `restoredAt`, а слияние решает по времени.
 *
 * @param {object} data — надгробия
 * @param {{now?: number, restoredRetentionDays?: number}} [options]
 * @returns {Record<string, object>} ключ → метка
 */
export function snapshotTombstones(data, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const days = Number.isFinite(options.restoredRetentionDays) && options.restoredRetentionDays >= 0
    ? options.restoredRetentionDays
    : RESTORED_RETENTION_DAYS
  const threshold = now - days * DAY_MS
  const result = {}
  for (const [sessionId, entry] of Object.entries(data?.sessions ?? {})) {
    if (entry === null || typeof entry !== 'object') continue
    if (isActiveTombstone(entry)) {
      result[sessionId] = { ...entry }
      continue
    }
    // restored/история: храним, пока снятие не старше окна хранения.
    const at = entryTimeOf(entry)
    if (!Number.isFinite(at) || at >= threshold) result[sessionId] = { ...entry }
  }
  return result
}

/**
 * Добавить метки активных удалений и свежие restored, которых нет в прочитанном
 * после reset файле. Время решает конфликт: restored новее активной метки →
 * остаётся restored (удаление отменено); активная метка новее restored →
 * возвращается активная (удаление сделано позже восстановления).
 * @param {object} data — надгробия после синхронизации
 * @param {object} snapshot — результат snapshotTombstones
 * @returns {number} сколько меток изменено
 */
export function mergeMissingTombstones(data, snapshot) {
  let merged = 0
  if (data.sessions === undefined || data.sessions === null) data.sessions = {}
  for (const [sessionId, entry] of Object.entries(snapshot ?? {})) {
    if (entry === null || typeof entry !== 'object') continue
    const existingKey = tombstoneKeyOf(data, sessionId)
    const existing = existingKey === undefined ? undefined : data.sessions[existingKey]
    if (existing === undefined) {
      data.sessions[sessionId] = { ...entry }
      merged += 1
      continue
    }
    const snapshotRestored = entry.reason === 'restored'
    const existingRestored = existing.reason === 'restored'
    if (!snapshotRestored && !existingRestored) continue
    const snapshotTime = entryTimeOf(entry)
    const existingTime = entryTimeOf(existing)
    if (!Number.isFinite(snapshotTime) || !Number.isFinite(existingTime)) continue
    if (snapshotRestored && !existingRestored && snapshotTime > existingTime) {
      // Восстановление новее оставшейся активной метки: возвращаем restored.
      data.sessions[existingKey] = { ...entry }
      merged += 1
    } else if (!snapshotRestored && existingRestored && snapshotTime > existingTime) {
      // Удаление сделано новее восстановления: метка снова активна.
      data.sessions[existingKey] = { ...entry }
      merged += 1
    }
  }
  return merged
}

/**
 * Путь карантинной копии сессии в зеркале.
 * `dirName` — реальное имя каталога копии из источника (raw у новых сессий):
 * карантин обязан сохранить ту же форму id, иначе восстановление создаст копию
 * под «другим» именем.
 */
export function quarantinePath(repoDir, projectId, sessionId, dirName) {
  const name = typeof dirName === 'string' && dirName !== '' ? dirName : encodeSegment(sessionId)
  return join(repoDir, 'sessions', projectId, QUARANTINE_DIR, name)
}

/** Имя каталога сессии в реальной форме (из encodeSegment переданного id). */
function dirNameOf(sessionId) {
  return encodeSegment(sessionId)
}

/** Кандидаты имён каталога для id в обеих формах (raw/prefixed). */
function dirNameForms(sessionId) {
  return idForms(sessionId).map(dirNameOf)
}

async function readJsonSafe(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

async function projectDirs(repoDir) {
  try {
    const entries = await readdir(join(repoDir, 'sessions'), { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** Подкаталоги каталога (пустой массив, если недоступен). */
async function subdirNames(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** Проекты в порядке подсказки: сначала известный `projectHint`. */
async function orderedProjects(repoDir, projectHint) {
  const ordered = []
  if (text(projectHint) !== '') ordered.push(projectHint)
  for (const projectId of await projectDirs(repoDir)) {
    if (!ordered.includes(projectId)) ordered.push(projectId)
  }
  return ordered
}

/**
 * Найти карантинную копию сессии в зеркале (проект может быть неизвестен).
 *
 * Проверяются обе формы id и обе раскладки: `_deleted/<id>` и
 * `_deleted/<stamp>/<id>`, а также старые копии `<id>.superseded-*`.
 * Возвращает `{ projectId, dir, name }` — `name` нужен, чтобы восстановить
 * копию под её реальным именем.
 */
export async function findMirrorQuarantine(repoDir, sessionId, projectHint) {
  const names = dirNameForms(sessionId)
  if (names.length === 0) return undefined
  for (const projectId of await orderedProjects(repoDir, projectHint)) {
    const root = join(repoDir, 'sessions', projectId, QUARANTINE_DIR)
    for (const name of names) {
      // 1) _deleted/<id>
      if (existsSync(join(root, name))) return { projectId, dir: join(root, name), name }
      // 2) _deleted/<id>.superseded-*
      const superseded = (await subdirNames(root)).filter(entry => entry.startsWith(`${name}${'.superseded-'}`)).sort().pop()
      if (superseded !== undefined) return { projectId, dir: join(root, superseded), name: superseded }
    }
    // 3) _deleted/<stamp>/<id> и <stamp>/<id>.superseded-*
    for (const stamp of await subdirNames(root)) {
      for (const name of names) {
        if (existsSync(join(root, stamp, name))) return { projectId, dir: join(root, stamp, name), name }
        const superseded = (await subdirNames(join(root, stamp)))
          .filter(entry => entry.startsWith(`${name}${'.superseded-'}`)).sort().pop()
        if (superseded !== undefined) return { projectId, dir: join(root, stamp, superseded), name: superseded }
      }
    }
  }
  return undefined
}

/** Найти активную копию сессии в зеркале (обе формы id). */
async function findMirrorSession(repoDir, sessionId, projectHint) {
  const names = dirNameForms(sessionId)
  for (const projectId of await orderedProjects(repoDir, projectHint)) {
    for (const name of names) {
      const dir = join(repoDir, 'sessions', projectId, name)
      if (existsSync(join(dir, LOG_NAME))) return { projectId, dir, name }
    }
  }
  return undefined
}

/**
 * Найти локальный архив удалённой сессии:
 * `~/.dsh/dsh-sync/deleted/<stamp>/<id>` и `<id>.superseded-*`, обе формы id.
 */
async function findLocalQuarantine(home, sessionId) {
  const root = join(home, 'dsh-sync', 'deleted')
  const names = dirNameForms(sessionId)
  if (names.length === 0) return undefined
  let stamps = []
  try {
    stamps = (await readdir(root)).sort().reverse()
  } catch {
    return undefined
  }
  for (const stamp of stamps) {
    const stampDir = join(root, stamp)
    for (const name of names) {
      if (existsSync(join(stampDir, name))) return { dir: join(stampDir, name), stamp, name }
      const superseded = (await subdirNames(stampDir))
        .filter(entry => entry.startsWith(`${name}${'.superseded-'}`)).sort().pop()
      if (superseded !== undefined) return { dir: join(stampDir, superseded), stamp, name: superseded }
    }
  }
  return undefined
}

/** Название сессии из описания рядом с карантинной копией. */
async function titleOfQuarantine(dir) {
  const sidecar = await readJsonSafe(join(dir, SESSION_SIDECAR_FILE))
  const title = text(sidecar?.title).trim()
  return title
}

/**
 * Список удалённых сессий для панели.
 *
 * @param options.home — каталог DSH (там локальный архив удалённых копий).
 * @param options.repoDir — каталог зеркала.
 * @param options.projects — projects из конфигурации (id → { path, title }).
 * @param options.now — текущее время в мс (для тестов).
 * @returns массив меток, свежие сверху; снятые (restored) не показываются.
 */
export async function listTombstones({ home, repoDir, projects = {}, now = Date.now() } = {}) {
  const data = await readTombstones(repoDir)
  const current = Number.isFinite(now) ? now : Date.now()
  const result = []
  for (const [sessionId, entry] of Object.entries(data.sessions)) {
    if (!isActiveTombstone(entry)) continue
    const quarantine = await findMirrorQuarantine(repoDir, sessionId, entry.projectId)
    const local = home === undefined ? undefined : await findLocalQuarantine(home, sessionId)
    const projectId = quarantine?.projectId ?? text(entry.projectId)
    const live = projectId === '' ? undefined : await findMirrorSession(repoDir, sessionId, projectId)
    const liveInMirror = live !== undefined
    const title = quarantine === undefined ? text(entry.title).trim() : await titleOfQuarantine(quarantine.dir)
    const atMs = Date.parse(text(entry.at))
    const expiresMs = Number.isFinite(atMs) ? atMs + QUARANTINE_DAYS * DAY_MS : undefined
    const rawDays = expiresMs === undefined ? QUARANTINE_DAYS : Math.max(0, Math.ceil((expiresMs - current) / DAY_MS))
    const expired = entry.reason === 'expired'
      || (quarantine === undefined && local === undefined && !liveInMirror && rawDays === 0)
    const remainingDays = expired ? 0 : rawDays
    result.push({
      id: sessionId,
      title: title !== '' ? title.slice(0, 120) : '',
      at: entry.at,
      device: entry.device ?? '',
      reason: entry.reason,
      by: entry.by,
      // Субагент, удалённый вместе с родителем: панель показывает, с кем.
      parent: text(entry.parent) !== '' ? entry.parent : undefined,
      projectId,
      projectTitle: text(projects?.[projectId]?.title),
      size: entry.size,
      bytes: entry.bytes,
      quarantined: quarantine !== undefined,
      localQuarantined: local !== undefined,
      liveInMirror: liveInMirror === true,
      expiresAt: expiresMs === undefined ? undefined : new Date(expiresMs).toISOString(),
      remainingDays,
      expired,
      canRestore: entry.reason !== 'expired',
    })
  }
  result.sort((left, right) => String(right.at).localeCompare(String(left.at)))
  return result
}

/**
 * Вернуть локальную копию из архива: заголовок переписывается на локальный путь.
 * @returns true, если копия восстановлена.
 */
async function restoreLocalFromArchive(sourceDir, targetDir, projectPath) {
  try {
    await mkdir(targetDir, { recursive: true })
    const logPath = join(sourceDir, LOG_NAME)
    if (existsSync(logPath)) {
      const bytes = await readFile(logPath)
      await writeFile(join(targetDir, LOG_NAME), remapTo(bytes, projectPath))
    } else {
      for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name !== DELETED_AT_FILE) {
          await copyFile(join(sourceDir, entry.name), join(targetDir, entry.name))
        }
      }
    }
    await rm(sourceDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/** Вернуть локальную копию из лога зеркала (архива на этом устройстве нет). */
async function restoreLocalFromMirror(mirrorDir, targetDir, projectPath) {
  try {
    const bytes = await readFile(join(mirrorDir, LOG_NAME))
    await mkdir(targetDir, { recursive: true })
    await writeFile(join(targetDir, LOG_NAME), remapTo(bytes, projectPath))
    return true
  } catch {
    return false
  }
}

/**
 * Восстановить удалённые сессии.
 *
 * Для каждой метки: карантинная копия зеркала возвращается на своё место, а
 * локальная копия — из архива этого устройства (или из лога зеркала), если
 * проект настроен. Пометка удаления становится restored.
 *
 * @param options.home — каталог DSH.
 * @param options.repoDir — каталог зеркала.
 * @param options.ids — конкретные сессии; не задано — все активные пометки.
 * @param options.projects — projects из конфигурации.
 * @param options.deviceId — устройство, выполняющее восстановление.
 * @param options.by — owner или sync.
 * @param options.now — время для тестов.
 */
export async function restoreTombstones({ home, repoDir, ids, projects = {}, deviceId = 'device', by = 'owner', now = Date.now() } = {}) {
  const data = await readTombstones(repoDir)
  // id могли прийти в другой форме (raw/prefixed): ищем реальный ключ метки.
  const requested = Array.isArray(ids) && ids.length > 0
    ? [...new Set(ids
      .filter(id => typeof id === 'string' && id.trim() !== '')
      .map(id => tombstoneKeyOf(data, id) ?? normalizeSessionId(id))
      .filter(id => id !== ''))]
    : Object.keys(data.sessions).filter(sessionId => isActiveTombstone(data.sessions[sessionId]))
  // Группа восстанавливается вместе: вернув родителя, возвращаем и его
  // субагентов, иначе в зеркале осталась бы половина диалога.
  const expanded = [...requested]
  for (let pass = 0; pass < 8; pass++) {
    let added = 0
    for (const [sessionId, entry] of Object.entries(data.sessions)) {
      if (expanded.some(id => sameSessionId(id, sessionId))) continue
      if (!isActiveTombstone(entry)) continue
      const parent = text(entry.parent)
      if (parent === '' || !expanded.some(id => sameSessionId(id, parent))) continue
      expanded.push(sessionId)
      added += 1
    }
    if (added === 0) break
  }
  const result = { restored: [], restoredIds: [], skipped: [], failed: [], mirror: 0, local: 0 }
  let dirty = false

  for (const sessionId of expanded) {
    const storedKey = tombstoneKeyOf(data, sessionId)
    const entry = storedKey === undefined ? undefined : data.sessions[storedKey]
    if (entry === undefined || !isActiveTombstone(entry)) {
      result.skipped.push(sessionId)
      continue
    }
    if (entry.reason === 'expired') {
      // Карантин вычищен: восстановить уже нечего, но пометку оставляем как
      // защиту от «воскрешения» сессии старым устройством.
      result.skipped.push(sessionId)
      continue
    }
    try {
      // Карантин ищем в обеих формах и обеих раскладках; его реальное имя
      // каталога сохраняем при восстановлении (raw у новых сессий).
      const quarantine = await findMirrorQuarantine(repoDir, sessionId, entry.projectId)
      const archive = home === undefined ? undefined : await findLocalQuarantine(home, sessionId)
      const projectId = quarantine?.projectId ?? text(entry.projectId)
      const projectPath = projectId !== '' && typeof projects?.[projectId]?.path === 'string' ? projects[projectId].path : ''
      const realName = quarantine?.name ?? archive?.name ?? normalizeSessionId(sessionId)
      let mirrorRestored = false

      if (quarantine !== undefined && projectId !== '') {
        const target = join(repoDir, 'sessions', projectId, realName)
        if (existsSync(join(target, LOG_NAME))) {
          mirrorRestored = true // копия уже вернулась
        } else {
          await mkdir(dirname(target), { recursive: true })
          await rename(quarantine.dir, target)
          await rm(join(target, DELETED_AT_FILE), { force: true })
          mirrorRestored = true
        }
      }

      let localRestored = false
      if (home !== undefined && projectPath !== '') {
        // Локальная копия могла уже существовать в другой форме id.
        const existingLocal = idForms(sessionId)
          .map(form => localSessionDir(home, projectPath, form))
          .find(dir => existsSync(dir))
        const localDir = existingLocal ?? localSessionDir(home, projectPath, realName)
        if (existingLocal !== undefined) {
          localRestored = true
        } else if (archive !== undefined) {
          localRestored = await restoreLocalFromArchive(archive.dir, localDir, projectPath)
        } else if (mirrorRestored) {
          localRestored = await restoreLocalFromMirror(
            join(repoDir, 'sessions', projectId, realName),
            localDir,
            projectPath,
          )
        }
      }

      if (!mirrorRestored && !localRestored) {
        // Карантина нет: возможно, сессия уже вернулась в зеркало другим путём.
        const live = await findMirrorSession(repoDir, sessionId, entry.projectId)
        if (live === undefined) {
          result.failed.push({ id: sessionId, message: 'карантин не найден — восстанавливать нечего' })
          continue
        }
        mirrorRestored = true
      }

      markRestored(data, storedKey, { by, device: deviceId, at: now })
      dirty = true
      result.restored.push({ id: sessionId, projectId, mirror: mirrorRestored, local: localRestored })
      result.restoredIds.push(sessionId)
      if (mirrorRestored) result.mirror += 1
      if (localRestored) result.local += 1
    } catch (error) {
      result.failed.push({ id: sessionId, message: error instanceof Error ? error.message : String(error) })
    }
  }

  if (dirty) {
    try {
      const written = await writeTombstones(repoDir, data)
      result.tombstonesWritten = written.written === true
      result.tombstonesBackup = written.backup
      result.tombstonesWereCorrupt = written.wasCorrupt === true
    } catch (error) {
      // Копии уже вернулись, но метка «restored» не записалась: молча объявлять
      // восстановление нельзя — следующий приём снова удалил бы копии. Отдаём
      // ошибку вызывающему, чтобы он показал предупреждение и поставил отправку
      // в очередь повтора.
      const message = error instanceof Error ? error.message : String(error)
      result.ok = false
      result.writeError = message
      result.warning = `копии восстановлены, но метка restored не сохранена: ${message}`
      for (const item of result.restored) result.failed.push({ id: item.id, message: result.warning })
    }
  }
  if (result.writeError === undefined) result.ok = result.failed.length === 0
  return result
}
