/**
 * «Удалить навсегда»: одна сессия или группа «родитель + субагенты» уходит со
 * всех копий, которые оставила синхронизация.
 *
 * Обычное удаление из панели мягкое: сессия исчезает локально, а в зеркале и в
 * карантине ещё 30 дней лежит её копия, из которой «Удалённые» её возвращают.
 * Здесь — явное destructive-действие: после него копий нет ни локально, ни в
 * зеркале (рабочая и все версии `_deleted`), ни в резервном канале, ни в
 * локальном архиве `dsh-sync/deleted`, ни в бэкапах/конфликтных копиях.
 *
 * Что важно для целостности:
 * - без `confirm:true` модуль ничего не удаляет и только отвечает планом;
 * - перед destructive-шагом в журнал `dsh-sync/delete-everywhere.jsonl`
 *   пишется запись «started»: если процесс оборвётся, след останется;
 * - все записи в зеркало идут под общим межпроцессным локом
 *   (`lib/mirror-write.mjs`): занятый лок — честный `busy`, а не «полуудалено»;
 * - вложения удаляются только те, на которые больше не ссылается ни одна
 *   ОСТАВШАЯСЯ сессия (локально, в зеркале, в карантине и в резерве). Общие
 *   объекты остаются, а в отчёт попадает пересчёт ссылок;
 * - idempotent: повторный запуск по тем же id ничего не ломает и возвращает
 *   `removed: 0`;
 * - история коммитов Git не переписывается: удаляется только текущая версия,
 *   старые версии остаются в истории репозитория и в клонах (см. warning).
 *
 * Модуль не трогает `dsh-expenses/sessions.json`: историю затрат сохраняет
 * плагин расходов (host-половина вызывает его отдельный маршрут).
 */
import { existsSync } from 'node:fs'
import { writeFileAtomic } from './atomic-write.mjs'
import { appendFile, copyFile, lstat, mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { LOG_NAME, listLocalSessions, listMirrorSessionsCached } from './store.mjs'
import { readHeader } from './format.mjs'
import { encodeSegment } from './format.mjs'
import { decodeFrame, frameSlices } from './frames.mjs'
import { secondaryConfig } from './replica.mjs'
import { createRemote } from './remote.mjs'
import { setAuthToken } from './git.mjs'
import { withMirrorLock } from './mirror-write.mjs'
import { recordRun } from './history.mjs'
import { buildSessionGroups, descendantsOf } from './session-groups.mjs'
import { SESSION_SIDECAR_FILE, addTombstone, isActiveTombstone, readTombstones, writeTombstones } from './tombstones.mjs'
import {
  canonicalSessionKey,
  idForms,
  isSessionUuid,
  normalizeSessionId,
  readLocalOnly,
  readSessionModes,
  undeclareLocalOnly,
  writeLocalOnly,
  writeSessionModes,
} from './session-modes.mjs'

/** Подпись действия в журнале и отчётах. */
export const DELETE_EVERYWHERE_ACTION = 'delete-everywhere'
/** Журнал destructive-действий: одна JSON-строка на шаг. */
export const DELETE_JOURNAL_FILE = 'delete-everywhere.jsonl'
/** Максимум id за один вызов: защита от гигантских списков. */
export const MAX_DELETE_IDS = 500
/** Предупреждение D5: история коммитов не чистится автоматически. */
export const GIT_HISTORY_WARNING = 'история коммитов Git не переписывается: удалена только текущая версия. '
  + 'Старые версии остаются в истории репозитория и в клонах; безопасного автоматического переписывания нет.'
/** Сколько байт логов остальных сессий готовы прочитать для пересчёта ссылок вложений. */
export const ATTACHMENT_SCAN_LIMIT_BYTES = 128 * 1024 * 1024
/** Имя ссылки на вложение в логах: `"attachmentId":"sha256:<64 hex>"`. */
export const ATTACHMENT_HASH_PATTERN = /sha256:([0-9a-f]{64})/g
/** Каталоги конфликтных копий облачных клиентов — мусор, но с тем же id. */
export const CONFLICT_DIR_PATTERN = /(конфликт|conflicted copy|conflict copy)/i
/** Маршрут dsh-expenses, который сохраняет запись удалённой сессии. */
export const EXPENSES_DELETED_PATH = '/api/dsh-expenses/session-deleted'
/** Допустимый id сессии: UUID или session-UUID (32 hex-цифры). */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
/** Сколько раз рекурсивно спускаемся в служебный каталог (защита от циклов). */
const MAX_WALK_DEPTH = 8
/** Предел размера списка файлов в отчёте. */
const REPORT_PATH_LIMIT = 200

/**
 * Нормализовать список id: строки/массив, дедупликация, канонический префикс
 * `session-`, отбрасывание недопустимых значений и ограничение длины.
 *
 * Destructive-путь принимает ТОЛЬКО UUID (или `session-UUID`): короткие и
 * произвольные строки вроде `a`/`session-1` — это не id сессии, и совпадение по
 * подстроке каталога/бэкапа удаляло бы чужие данные. Поэтому такие входы
 * отбрасываются, а вызывающий видит «нет корректного id».
 */
export function normalizeDeleteIds(value, limit = MAX_DELETE_IDS) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  const result = []
  const seen = new Set()
  for (const item of raw) {
    const text = typeof item === 'string' ? item.trim() : ''
    if (text === '' || !SESSION_ID_PATTERN.test(text) || !isSessionUuid(text)) continue
    const id = normalizeSessionId(text)
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
    if (result.length >= limit) break
  }
  return result
}

/** Путь журнала destructive-действий. */
export function deleteJournalPath(home) {
  return join(home, 'dsh-sync', DELETE_JOURNAL_FILE)
}

/**
 * Дописать запись в журнал. Сбой записи возвращает `false`: перед destructive
 * шагом вызывающий обязан остановиться, если след не записан.
 */
export async function appendDeleteJournal(home, record) {
  try {
    const file = deleteJournalPath(home)
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** Прочитать журнал (тесты и отчёт): массив записей, битые строки пропускаются. */
export async function readDeleteJournal(home, limit = 200) {
  try {
    const text = await readFile(deleteJournalPath(home), 'utf8')
    const rows = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        rows.push(JSON.parse(line))
      } catch {
        // битая строка не мешает остальным
      }
    }
    return rows.slice(-Math.max(1, limit))
  } catch {
    return []
  }
}

/** Размер каталога/файла в байтах (без символических ссылок и без падений). */
async function pathSize(target, depth = 0) {
  if (depth > MAX_WALK_DEPTH) return 0
  let info
  try {
    info = await lstat(target)
  } catch {
    return 0
  }
  if (info.isSymbolicLink()) return 0
  if (!info.isDirectory()) return Number(info.size) || 0
  let total = 0
  let entries = []
  try {
    entries = await readdir(target, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    total += await pathSize(join(target, entry.name), depth + 1)
  }
  return total
}

/** Подкаталоги каталога; пустой массив, если каталога нет. */
async function listSubdirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** Файл лога в каталоге сессии: предпочтительно канонический `LOG_NAME`. */
async function logFileNameOf(dir) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name)
  if (files.includes(LOG_NAME)) return LOG_NAME
  const alternative = files.find(name => name.endsWith('.jsonl.zstd')) ?? files.find(name => name.endsWith('.jsonl'))
  return alternative
}

/** Заголовок лога из каталога: чтение префикса, без полного лога. */
async function headerOfDir(dir) {
  const name = await logFileNameOf(dir)
  if (name === undefined) return undefined
  const file = join(dir, name)
  let handle
  try {
    const info = await stat(file)
    const length = Math.min(Number(info.size) || 0, 64 * 1024)
    if (length <= 0) return undefined
    const buffer = Buffer.alloc(length)
    handle = await open(file, 'r')
    await handle.read(buffer, 0, length, 0)
    return readHeader(buffer)?.header
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Название сессии из sidecar `session.json`; пустая строка, если нет. */
async function titleOfDir(dir) {
  try {
    const parsed = JSON.parse(await readFile(join(dir, SESSION_SIDECAR_FILE), 'utf8'))
    return typeof parsed?.title === 'string' ? parsed.title : ''
  } catch {
    return ''
  }
}

/**
 * Имя каталога копии относится к одному из удаляемых id?
 *
 * Только точное совпадение с реальной формой id (raw/prefixed): само имя,
 * `<id>.<suffix>` (`.zstd`, `.superseded-*`, конфликтный суффикс) или
 * `<prefix>.<id>`. Подстрочный поиск запрещён: `includes(id)` удалял бы чужие
 * каталоги, в имени которых случайно встречается кусок id.
 */
function matchDirName(name, ids) {
  if (typeof name !== 'string' || name === '') return ''
  for (const id of ids) {
    for (const form of idForms(id)) {
      const encoded = encodeSegment(form)
      if (name === encoded || name.startsWith(`${encoded}.`) || name.endsWith(`.${encoded}`)) return id
    }
  }
  return ''
}

/**
 * Сопоставить id из заголовка лога (реальная форма) с удаляемым id по канону.
 * Заголовок у новых сессий raw, у legacy — prefixed; план приходит prefixed.
 */
function matchHeaderId(headerId, idsByCanonical) {
  if (typeof headerId !== 'string' || headerId === '') return ''
  return idsByCanonical.get(canonicalSessionKey(headerId)) ?? ''
}

/**
 * Собрать каталоги сессий в корне `sessions` (стор устройства, зеркало, резерв).
 *
 * Точные имена id не требуют чтения лога. Конфликтные копии облачных клиентов
 * проверяются по id в заголовке: они мусор, но содержат ту же сессию.
 *
 * @returns {Promise<Array<{kind: string, path: string, id: string, bytes: number,
 *   title: string, source?: string}>>}
 */
async function scanSessionsRoot({ sessionsRoot, ids, kind, quarantineKind, source = '' }) {
  const found = []
  const idsByCanonical = new Map()
  for (const id of ids) {
    const canonical = canonicalSessionKey(id)
    if (canonical !== '' && !idsByCanonical.has(canonical)) idsByCanonical.set(canonical, id)
  }
  for (const projectId of await listSubdirs(sessionsRoot)) {
    const projectDir = join(sessionsRoot, projectId)
    for (const name of await listSubdirs(projectDir)) {
      const dir = join(projectDir, name)
      if (name === '_deleted') {
        await walkQuarantine(dir, ids, quarantineKind, found, source)
        continue
      }
      let id = ''
      let isConflict = false
      if (CONFLICT_DIR_PATTERN.test(name)) {
        // Облачный клиент оставил «конфликтную копию»: это мусор с тем же id.
        const header = await headerOfDir(dir)
        const matched = matchHeaderId(header?.id, idsByCanonical)
        id = matched
        isConflict = id !== ''
      }
      if (id === '') id = matchDirName(name, ids)
      if (id === '') continue
      found.push({
        kind: isConflict ? `${kind}-conflict` : kind,
        path: dir,
        id,
        bytes: await pathSize(dir),
        title: await titleOfDir(dir),
        projectId,
        // Открытая сессия держит session.lock: её каталог нельзя удалять, иначе
        // DSH допишет лог заново. Такую копию пропускаем с предупреждением.
        ...(kind === 'local-session' && existsSync(join(dir, 'session.lock')) ? { locked: true } : {}),
        ...(source === '' ? {} : { source }),
      })
    }
  }
  return found
}

/** Рекурсивно найти удаляемые копии внутри `_deleted` (в т. ч. `<stamp>/<id>`). */
async function walkQuarantine(dir, ids, kind, found, source, depth = 0) {
  if (depth > MAX_WALK_DEPTH) return
  for (const name of await listSubdirs(dir)) {
    const child = join(dir, name)
    const id = matchDirName(name, ids)
    if (id !== '') {
      found.push({
        kind,
        path: child,
        id,
        bytes: await pathSize(child),
        title: await titleOfDir(child),
        ...(source === '' ? {} : { source }),
      })
      continue
    }
    await walkQuarantine(child, ids, kind, found, source, depth + 1)
  }
}

/**
 * Копии в локальном архиве `dsh-sync/deleted` и в бэкапах/конфликтных копиях.
 * Бэкапы ищутся по имени файла/каталога: `<id>.zstd`, `<id>/…`, `<id>.superseded-*`.
 */
async function scanStateCopies({ home, ids }) {
  const found = []
  // Локальный архив удалённых: `<stamp>/<id>`.
  const deletedRoot = join(home, 'dsh-sync', 'deleted')
  if (existsSync(deletedRoot)) {
    for (const stamp of await listSubdirs(deletedRoot)) {
      const stampDir = join(deletedRoot, stamp)
      for (const name of await listSubdirs(stampDir)) {
        const id = matchDirName(name, ids)
        if (id === '') continue
        const dir = join(stampDir, name)
        found.push({ kind: 'local-quarantine', path: dir, id, bytes: await pathSize(dir), title: await titleOfDir(dir) })
      }
      const directId = matchDirName(stamp, ids)
      if (directId !== '') found.push({ kind: 'local-quarantine', path: stampDir, id: directId, bytes: await pathSize(stampDir), title: '' })
    }
  }
  // Бэкапы: лог/описание сессии лежат под своим id.
  const backupsRoot = join(home, 'dsh-sync', 'backups')
  if (existsSync(backupsRoot)) {
    for (const stamp of await listSubdirs(backupsRoot)) {
      await scanBackupTree(join(backupsRoot, stamp), ids, found)
    }
  }
  return found
}

/** Найти в бэкапе записи, относящиеся к удаляемым id (не трогая общие файлы). */
async function scanBackupTree(dir, ids, found) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const absolute = join(dir, entry.name)
    const id = matchDirName(entry.name, ids)
    if (id !== '') {
      found.push({
        kind: entry.isDirectory() ? 'backup-dir' : 'backup',
        path: absolute,
        id,
        bytes: await pathSize(absolute),
        title: '',
      })
      continue
    }
    if (entry.isDirectory() && !entry.isSymbolicLink()) await scanBackupTree(absolute, ids, found)
  }
}

/** Корни резервного канала: кеш и папка облака (если это разные каталоги). */
async function replicaRoots(config) {
  const secondary = secondaryConfig(config)
  if (secondary === undefined) return []
  const roots = []
  const add = (dir, backend) => {
    if (typeof dir !== 'string' || dir.trim() === '') return
    const absolute = dir.trim()
    if (roots.some(root => root.dir === absolute)) return
    roots.push({ dir: absolute, backend })
  }
  add(secondary.repoDir, secondary.backend)
  add(secondary.folderDir, secondary.backend)
  // Забытые каталоги прежних версий: `~/.dsh/dsh-sync/replica-*`. Их тоже надо
  // почистить, иначе «навсегда» не наступит.
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir.trim() : ''
  if (repoDir !== '') {
    const base = dirname(repoDir)
    try {
      for (const entry of await readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        if (!/^replica-/.test(entry.name)) continue
        add(join(base, entry.name), entry.name.replace(/^replica-/, ''))
      }
    } catch {
      // соседнего каталога может не быть
    }
  }
  return roots.filter(root => existsSync(root.dir))
}

/** Собрать id из заголовков локального стора и зеркала (для групп). */
async function knownHeaders({ home, config }) {
  const headers = new Map()
  try {
    for (const session of await listLocalSessions(home)) {
      if (session?.id) headers.set(session.id, session.header)
    }
  } catch {
    // стор может быть пустым
  }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '' && existsSync(repoDir)) {
    for (const projectId of Object.keys(config?.projects ?? {})) {
      try {
        for (const session of await listMirrorSessionsCached(repoDir, projectId)) {
          if (session?.id && !headers.has(session.id)) headers.set(session.id, session.header)
        }
      } catch {
        // проект мог исчезнуть
      }
    }
  }
  return headers
}

/**
 * Развернуть запрошенные id в группы «родитель + субагенты».
 *
 * Родитель тянет за собой всех потомков: на другом устройстве они иначе
 * остались бы сиротами. Запрос по ребёнку родителя не удаляет.
 *
 * @returns {Promise<{requested: string[], ids: string[], children: string[],
 *   groups: Array<{parent: string, children: string[], size: number}>}>}
 */
export async function expandDeleteIds({ home, config, ids } = {}) {
  const requested = normalizeDeleteIds(ids)
  if (requested.length === 0) return { requested: [], ids: [], children: [], groups: [] }
  const headers = await knownHeaders({ home, config })
  // Новые сессии хранят id raw, legacy — prefixed: связи приводим к канону,
  // иначе родитель в одной форме не находит детей в другой.
  const byCanonical = new Map()
  const originalByCanonical = new Map()
  const remember = (id, header) => {
    const canonical = canonicalSessionKey(id)
    if (canonical === '') return
    if (!originalByCanonical.has(canonical)) originalByCanonical.set(canonical, id)
    if (!byCanonical.has(canonical) || byCanonical.get(canonical) === undefined) byCanonical.set(canonical, header)
  }
  for (const [id, header] of headers.entries()) remember(id, header)
  const groups = buildSessionGroups([...byCanonical.entries()].map(([canonical, header]) => ({
    id: canonical,
    header: header === undefined
      ? undefined
      : {
          ...header,
          ...(typeof header.parentSession === 'string' && header.parentSession !== ''
            ? { parentSession: canonicalSessionKey(header.parentSession) }
            : {}),
        },
  })))
  const members = []
  const childMembers = []
  const groupRows = []
  const idFor = canonical => normalizeSessionId(canonical)
  for (const id of requested) {
    const canonical = canonicalSessionKey(id)
    const descendants = descendantsOf(groups.childrenByParent, canonical)
    if (!members.includes(id)) members.push(id)
    for (const childCanonical of descendants) {
      const childId = idFor(childCanonical)
      if (!members.includes(childId)) members.push(childId)
      if (!childMembers.includes(childId)) childMembers.push(childId)
    }
    if (descendants.length > 0) {
      groupRows.push({
        parent: id,
        children: descendants.map(idFor),
        size: 1 + descendants.length,
      })
    }
  }
  return { requested, ids: members.slice(0, MAX_DELETE_IDS), children: childMembers, groups: groupRows }
}

/** Все id, к которым относятся найденные копии (plan / purge). */
function uniqueIdsOf(locations) {
  return [...new Set((locations ?? []).map(item => item.id).filter(id => typeof id === 'string' && id !== ''))]
}

/**
 * Хеши вложений, на которые ссылается один лог.
 * Ссылка в логе — `"attachmentId":"sha256:<64 hex>"`, поэтому читаются кадры.
 */
export function attachmentHashesOfBytes(bytes) {
  const hashes = new Set()
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return hashes
  for (const [start, end] of frameSlices(bytes)) {
    let text
    try {
      text = decodeFrame(bytes, start, end)
    } catch {
      continue
    }
    for (const match of text.matchAll(ATTACHMENT_HASH_PATTERN)) hashes.add(match[1])
  }
  return hashes
}

/** Хеши вложений из массива событий (host-половина читает лог до удаления). */
export function attachmentHashesOfEvents(events) {
  const hashes = new Set()
  try {
    const text = JSON.stringify(events ?? [])
    for (const match of text.matchAll(ATTACHMENT_HASH_PATTERN)) hashes.add(match[1])
  } catch {
    // непредставимые события пропускаем
  }
  return hashes
}

/** Прочитать кадры лога из каталога сессии (если файл существует). */
async function attachmentHashesOfDir(dir) {
  const name = await logFileNameOf(dir)
  if (name === undefined) return new Set()
  try {
    return attachmentHashesOfBytes(await readFile(join(dir, name)))
  } catch {
    return new Set()
  }
}

/** Хеши вложений из копий удаляемых сессий (до удаления на диске). */
async function targetAttachmentHashes(locations) {
  const hashes = new Set()
  // Копий одной сессии может быть много (локальная, зеркало, карантин, резерв):
  // содержимое у них одно, поэтому читаем по одному логу на id, а не все копии.
  const seenIds = new Set()
  for (const location of locations) {
    if (seenIds.has(location.id)) continue
    seenIds.add(location.id)
    for (const hash of await attachmentHashesOfDir(location.path)) hashes.add(hash)
  }
  return hashes
}

/**
 * Сколько раз каждый хеш упоминается в оставшихся сессиях.
 *
 * Сканируются локальный стор, зеркало (рабочие копии и карантин), резерв.
 * Ограничение по объёму: если оставшихся логов слишком много, лишние вложения
 * НЕ удаляются — лучше оставить объект, чем сломать чужую сессию.
 *
 * @returns {Promise<{refs: Map<string, number>, scannedBytes: number, truncated: boolean}>}
 */
async function remainingAttachmentRefs({ home, config, excludedIds, candidates }) {
  const refs = new Map()
  if (candidates.size === 0) return { refs, scannedBytes: 0, truncated: false, unreadable: 0 }
  // Сравнение с удаляемыми id — по канону: заголовки новых сессий raw, план —
  // prefixed. Иначе копия удаляемой сессии считалась бы «оставшейся ссылкой».
  const excludedCanonical = new Set((excludedIds ?? []).map(canonicalSessionKey).filter(id => id !== ''))
  const isExcludedHeader = header => typeof header?.id === 'string' && excludedCanonical.has(canonicalSessionKey(header.id))
  const isExcludedSession = session => excludedCanonical.has(canonicalSessionKey(session?.id))
  let scannedBytes = 0
  let truncated = false
  let unreadable = 0
  let found = 0
  const noteFile = async (file) => {
    if (truncated) return
    let info
    try {
      info = await stat(file)
    } catch {
      // Нечитаемый/пропавший лог: ссылки на вложение могли быть там, поэтому
      // вложения не удаляем — лечше оставить объект, чем сломать сессию.
      unreadable += 1
      return
    }
    const size = Number(info.size) || 0
    if (scannedBytes + size > ATTACHMENT_SCAN_LIMIT_BYTES) {
      truncated = true
      return
    }
    scannedBytes += size
    let bytes
    try {
      bytes = await readFile(file)
    } catch {
      unreadable += 1
      return
    }
    for (const hash of attachmentHashesOfBytes(bytes)) {
      if (!candidates.has(hash)) continue
      if (!refs.has(hash)) found += 1
      refs.set(hash, (refs.get(hash) ?? 0) + 1)
    }
  }
  const done = () => truncated || found === candidates.size
  // 1) локальный стор.
  try {
    for (const session of await listLocalSessions(home)) {
      if (isExcludedSession(session)) continue
      await noteFile(session.path)
      if (done()) return { refs, scannedBytes, truncated, unreadable }
    }
  } catch {
    // стор может быть пустым
  }
  // 2) зеркало: рабочие копии и карантин (карантин тоже восстанавливают).
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '') {
    const sessionsRoot = join(repoDir, 'sessions')
    for (const projectId of await listSubdirs(sessionsRoot)) {
      const projectDir = join(sessionsRoot, projectId)
      for (const name of await listSubdirs(projectDir)) {
        const dir = join(projectDir, name)
        if (name === '_deleted') {
          await scanQuarantineForRefs(dir, isExcludedHeader, noteFile)
        } else {
          const header = await headerOfDir(dir)
          if (isExcludedHeader(header)) continue
          const logName = await logFileNameOf(dir)
          if (logName !== undefined) await noteFile(join(dir, logName))
        }
        if (done()) return { refs, scannedBytes, truncated, unreadable }
      }
    }
  }
  // 3) локальный архив удалённых: копию оттуда ещё можно восстановить, поэтому
  // её ссылки — тоже «оставшиеся». Свои удаляемые id исключаем по канону.
  const localArchive = join(home, 'dsh-sync', 'deleted')
  for (const stamp of await listSubdirs(localArchive)) {
    const stampDir = join(localArchive, stamp)
    for (const name of await listSubdirs(stampDir)) {
      const dir = join(stampDir, name)
      const header = await headerOfDir(dir)
      if (isExcludedHeader(header)) continue
      const logName = await logFileNameOf(dir)
      if (logName !== undefined) await noteFile(join(dir, logName))
      if (done()) return { refs, scannedBytes, truncated, unreadable }
    }
  }
  // 4) резерв: рабочие копии и карантин `_deleted` (его тоже восстанавливают).
  for (const root of await replicaRoots(config)) {
    const sessionsRoot = join(root.dir, 'sessions')
    for (const projectId of await listSubdirs(sessionsRoot)) {
      const projectDir = join(sessionsRoot, projectId)
      for (const name of await listSubdirs(projectDir)) {
        const dir = join(projectDir, name)
        if (name === '_deleted') {
          await scanQuarantineForRefs(dir, isExcludedHeader, noteFile)
          if (done()) return { refs, scannedBytes, truncated, unreadable }
          continue
        }
        // Копия удаляемой сессии в резерве считается «оставшейся» только до
        // удаления: её id надо исключить, иначе вложение навсегда останется.
        const header = await headerOfDir(dir)
        if (isExcludedHeader(header)) continue
        const logName = await logFileNameOf(dir)
        if (logName !== undefined) await noteFile(join(dir, logName))
        if (done()) return { refs, scannedBytes, truncated, unreadable }
      }
    }
  }
  return { refs, scannedBytes, truncated, unreadable }
}

/** Рекурсивно отметить ссылки в карантине (кроме удаляемых id). */
async function scanQuarantineForRefs(dir, isExcludedHeader, noteFile, depth = 0) {
  if (depth > MAX_WALK_DEPTH) return
  for (const name of await listSubdirs(dir)) {
    const child = join(dir, name)
    const header = await headerOfDir(child)
    if (isExcludedHeader(header)) continue
    const logName = await logFileNameOf(child)
    if (logName !== undefined) await noteFile(join(child, logName))
    await scanQuarantineForRefs(child, isExcludedHeader, noteFile, depth + 1)
  }
}

/** Файлы вложений под деревом: имя файла — ровно sha256-хеш. */
async function indexAttachmentFiles(root, index, depth = 0) {
  if (depth > MAX_WALK_DEPTH || !existsSync(root)) return
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const absolute = join(root, entry.name)
    if (entry.isDirectory()) {
      await indexAttachmentFiles(absolute, index, depth + 1)
      continue
    }
    if (!entry.isFile()) continue
    if (!/^[0-9a-f]{64}$/.test(entry.name)) continue
    if (!index.has(entry.name)) index.set(entry.name, [])
    index.get(entry.name).push(absolute)
  }
}

/** Все известные места, где могут лежать объекты вложений. */
async function attachmentRoots({ home, config }) {
  const roots = [
    { kind: 'attachment-local', dir: join(home, 'attachments') },
    { kind: 'attachment-mirror', dir: join(typeof config?.repoDir === 'string' ? config.repoDir : '', 'attachments') },
  ]
  for (const root of await replicaRoots(config)) {
    roots.push({ kind: 'attachment-replica', dir: join(root.dir, 'attachments') })
  }
  return roots.filter(root => root.dir !== '' && existsSync(root.dir))
}

/**
 * План удаления: что и где будет удалено, сколько это байт и какие вложения
 * можно убрать. Ничего не меняет — вызывается и для показа, и перед действием.
 *
 * @param {object} options
 * @param {string} options.home каталог DSH
 * @param {object} options.config конфиг синхронизации
 * @param {string[]|string} options.ids id сессий (родитель → с детьми)
 * @param {boolean} [options.expand] разворачивать группы (по умолчанию да)
 * @param {string[]} [options.attachmentCandidates] хеши, известные вызывающему
 *   (host читает лог до локального удаления)
 * @returns {Promise<object>} план и предупреждения
 */
export async function collectDeleteEverywherePlan({
  home,
  config = {},
  ids,
  expand = true,
  attachmentCandidates = [],
} = {}) {
  const requested = normalizeDeleteIds(ids)
  const group = expand
    ? await expandDeleteIds({ home, config, ids: requested })
    : { requested, ids: requested, children: [], groups: [] }
  const allIds = group.ids.length > 0 ? group.ids : requested
  if (allIds.length === 0) {
    return {
      ok: false,
      action: DELETE_EVERYWHERE_ACTION,
      code: 'request/invalid',
      message: 'не задан ни один корректный id сессии',
      ids: [],
      locations: [],
      sessions: [],
      totalBytes: 0,
      attachments: { delete: [], keep: [], scannedBytes: 0 },
      warnings: [],
    }
  }
  const idSet = new Set(allIds)
  const locations = []
  // Локальный стор устройства.
  locations.push(...await scanSessionsRoot({
    sessionsRoot: join(home, 'sessions'),
    ids: idSet,
    kind: 'local-session',
    quarantineKind: 'local-quarantine',
  }))
  // Зеркало: рабочая копия и все версии `_deleted`.
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '') {
    locations.push(...await scanSessionsRoot({
      sessionsRoot: join(repoDir, 'sessions'),
      ids: idSet,
      kind: 'mirror-session',
      quarantineKind: 'mirror-quarantine',
    }))
  }
  // Резервный канал (кеш и папка облака).
  for (const root of await replicaRoots(config)) {
    locations.push(...await scanSessionsRoot({
      sessionsRoot: join(root.dir, 'sessions'),
      ids: idSet,
      kind: 'replica-session',
      quarantineKind: 'replica-quarantine',
      source: root.dir,
    }))
  }
  // Локальный архив удалённых, бэкапы, конфликтные копии вне корней сессий.
  locations.push(...await scanStateCopies({ home, ids: idSet }))

  // Вложения: что ссылалось только на удаляемые сессии.
  const candidates = new Set(normalizeHashList(attachmentCandidates))
  for (const hash of await targetAttachmentHashes(locations)) candidates.add(hash)
  const { refs, scannedBytes, truncated, unreadable = 0 } = await remainingAttachmentRefs({
    home,
    config,
    excludedIds: allIds,
    candidates,
  })
  const index = new Map()
  for (const root of await attachmentRoots({ home, config })) {
    await indexAttachmentFiles(root.dir, index)
  }
  const deleteHashes = []
  const keep = []
  for (const hash of [...candidates].sort()) {
    const count = refs.get(hash) ?? 0
    if (count > 0) {
      keep.push({ hash, refs: count })
      continue
    }
    if (truncated) {
      keep.push({ hash, refs: 0, reason: 'scan-limit' })
      continue
    }
    if (unreadable > 0) {
      // Часть логов не прочиталась: ссылка могла быть там. Оставляем объект.
      keep.push({ hash, refs: 0, reason: 'unreadable' })
      continue
    }
    const paths = index.get(hash) ?? []
    if (paths.length === 0) continue
    let bytes = 0
    for (const path of paths) {
      try {
        bytes += Number((await stat(path)).size) || 0
      } catch {
        // файл уже исчез
      }
    }
    deleteHashes.push({ hash, paths, bytes })
  }

  const bySession = new Map()
  for (const id of allIds) bySession.set(id, { id, title: '', locations: [] })
  for (const location of locations) {
    const row = bySession.get(location.id) ?? { id: location.id, title: '', locations: [] }
    row.locations.push(location)
    if (row.title === '' && location.title !== '') row.title = location.title
    bySession.set(location.id, row)
  }
  for (const row of bySession.values()) {
    row.locations.sort((left, right) => left.path.localeCompare(right.path))
  }
  const totalBytes = locations.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
    + deleteHashes.reduce((sum, item) => sum + item.bytes, 0)
  const warnings = [GIT_HISTORY_WARNING]
  const lockedLocations = locations.filter(item => item.locked === true)
  if (lockedLocations.length > 0) {
    warnings.push(`открытых сессий в списке: ${lockedLocations.length} — их каталоги не будут удалены, ` +
      'пока DSH держит session.lock; закройте сессию/DSH и повторите')
  }
  if (truncated) {
    warnings.push(`ссылки вложений проверены не полностью (прочитано ${scannedBytes} Б логов): ` +
      'вложения с неясными ссылками оставлены, чтобы не задеть чужие сессии')
  }
  if (unreadable > 0) {
    warnings.push(`нечитаемых логов при проверке вложений: ${unreadable} — ` +
      'вложения с неясными ссылками оставлены, чтобы не задеть чужие сессии')
  }
  const knownMissing = allIds.filter(id => (bySession.get(id)?.locations.length ?? 0) === 0)
  return {
    ok: true,
    action: DELETE_EVERYWHERE_ACTION,
    ids: allIds,
    requested: group.requested,
    groups: group.groups,
    children: group.children,
    sessions: [...bySession.values()],
    locations: locations.sort((left, right) => left.path.localeCompare(right.path)),
    totalBytes,
    attachments: {
      delete: deleteHashes.sort((left, right) => left.hash.localeCompare(right.hash)),
      keep,
      scannedBytes,
      truncated,
      unreadable,
    },
    // Копий уже нет (повторный запуск или сессия была только локальной):
    // это не ошибка, а признак идемпотентности.
    missingIds: knownMissing,
    warnings,
    git: { rewritten: false, warning: GIT_HISTORY_WARNING },
  }
}

/** Нормализовать список хешей вложений (только 64 hex). */
export function normalizeHashList(value) {
  const result = []
  for (const item of Array.isArray(value) ? value : []) {
    const hash = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if (/^[0-9a-f]{64}$/.test(hash) && !result.includes(hash)) result.push(hash)
  }
  return result
}

/** Сгруппировать копии по виду: для отчёта «что где удалено». */
function groupCounts(locations) {
  const counts = {}
  for (const location of locations) counts[location.kind] = (counts[location.kind] ?? 0) + 1
  return counts
}

/** Удалить один путь; ошибка не обрывает остальные. */
async function removePath(removeImpl, target, results) {
  try {
    await removeImpl(target, { recursive: true, force: true })
    return true
  } catch (error) {
    results.failed.push({ path: target, message: error instanceof Error ? error.message : String(error) })
    return false
  }
}

/** Убрать опустевшие родительские каталоги (меток времени/проектов), не выше `stop`. */
async function cleanupEmptyParents(target, stop, removeImpl) {
  let current = dirname(target)
  const stopDir = stop
  while (current !== stopDir && current.startsWith(stopDir)) {
    try {
      const entries = await readdir(current)
      if (entries.length > 0) return
      await removeImpl(current, { recursive: false, force: true })
    } catch {
      return
    }
    const next = dirname(current)
    if (next === current) return
    current = next
  }
}

/** Хеши вложений из подготовленного плана (для отчёта). */
function attachmentBrief(plan) {
  return {
    removed: plan.attachments.delete.length,
    bytes: plan.attachments.delete.reduce((sum, item) => sum + item.bytes, 0),
    keptShared: plan.attachments.keep.filter(item => item.refs > 0).length,
    keptUnclear: plan.attachments.keep.filter(item => item.refs === 0).length,
    truncated: plan.attachments.truncated === true,
  }
}

/**
 * Перед безвозвратным удалением объектов вложений кладём их копии вне зеркала:
 * `~/.dsh/dsh-sync/backups/attachments-<stamp>/<hash>`. Восстановить объект
 * можно вручную; это дешёвая страховка от ошибки в пересчёте ссылок.
 *
 * @returns {Promise<{dir: string, copied: number, failed: number}>}
 */
async function backupAttachmentObjects({ home, attachments, now = Date.now() }) {
  const stamp = new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
  const dir = join(home, 'dsh-sync', 'backups', `attachments-${stamp}`)
  let copied = 0
  let failed = 0
  for (const attachment of attachments ?? []) {
    const first = Array.isArray(attachment?.paths) ? attachment.paths[0] : undefined
    if (typeof first !== 'string' || first === '') continue
    try {
      await mkdir(dir, { recursive: true })
      await copyFile(first, join(dir, attachment.hash))
      copied += 1
    } catch {
      failed += 1
    }
  }
  return { dir, copied, failed }
}

/**
 * Удалить сессию(и) «везде» — destructive-действие, только с `confirm:true`.
 *
 * Шаги: (1) план, (2) запись «started» в журнал, (3) локальные копии этого
 * устройства (если `skipLocal` не задан), (4) локальный архив, бэкапы,
 * конфликтные копии, (5) рабочая копия зеркала и все `_deleted`, (6) резерв,
 * (7) вложения без оставшихся ссылок, (8) коммит зеркала и резерва, (9) запись
 * «done» в журнал и history.jsonl.
 *
 * @param {object} options
 * @param {boolean} [options.confirm] обязательное подтверждение
 * @param {boolean} [options.skipLocal] локальную копию уже удалил host плагина
 * @param {boolean} [options.writeTombstones] поставить метки удаления (CLI)
 * @param {boolean} [options.syncMirror] обновить зеркало перед удалением (CLI)
 * @param {boolean} [options.lock] брать межпроцессный лок зеркала (по умолчанию да)
 * @param {boolean} [options.commit] коммитить/отправлять зеркало (по умолчанию да)
 * @param {string[]} [options.attachmentCandidates] хеши из лога до удаления
 * @param {string} [options.deviceId] устройство для журнала
 * @param {string} [options.authToken] токен GitHub для отправки коммита (host)
 * @param {(path: string, options: object) => Promise<void>} [options.remove] шов для тестов
 * @returns {Promise<object>} отчёт: что удалено, где, сколько байт, ошибки
 */
export async function applyDeleteEverywhere({
  home,
  config = {},
  ids,
  confirm = false,
  skipLocal = false,
  writeTombstones: withTombstones = false,
  syncMirror = false,
  lock = true,
  commit = true,
  attachmentCandidates = [],
  deviceId = '',
  authToken = '',
  by = 'owner',
  project,
  now = Date.now(),
  remove,
} = {}) {
  const action = DELETE_EVERYWHERE_ACTION
  const requested = normalizeDeleteIds(ids)
  if (confirm !== true) {
    const plan = await collectDeleteEverywherePlan({ home, config, ids: requested, attachmentCandidates })
    return {
      ok: false,
      action,
      code: 'confirm-required',
      confirmed: false,
      message: 'удаление навсегда выполняется только с подтверждением (confirm:true); ниже — план',
      plan,
    }
  }
  if (requested.length === 0) {
    return { ok: false, action, code: 'request/invalid', message: 'не задан ни один корректный id сессии', removed: 0, removedIds: [] }
  }
  const removeImpl = typeof remove === 'function' ? remove : rm
  const run = () => executeDeleteEverywhere({
    home,
    config,
    ids: requested,
    skipLocal,
    withTombstones,
    syncMirror,
    commit,
    attachmentCandidates,
    deviceId,
    authToken,
    by,
    project,
    now,
    removeImpl,
  })
  if (lock !== true) return run()
  const outcome = await withMirrorLock(home, action, run)
  if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
    return { ...outcome, action }
  }
  return outcome
}

/** Тело действия под уже взятым локом зеркала. */
async function executeDeleteEverywhere({
  home,
  config,
  ids,
  skipLocal,
  withTombstones,
  syncMirror,
  commit,
  attachmentCandidates,
  deviceId,
  authToken,
  by,
  project,
  now,
  removeImpl,
}) {
  const action = DELETE_EVERYWHERE_ACTION
  const at = new Date(Number.isFinite(now) ? now : Date.now()).toISOString()
  const warnings = []
  let plan = await collectDeleteEverywherePlan({ home, config, ids, attachmentCandidates })
  if (plan.ok !== true) return { ...plan, removed: 0, removedIds: [] }
  // Свежее зеркало (CLI): иначе план и удаление расходятся с удалённой ветвью.
  if (syncMirror) {
    try {
      const remote = await createRemote(config)
      await remote.sync()
      plan = await collectDeleteEverywherePlan({ home, config, ids, attachmentCandidates })
    } catch (error) {
      warnings.push(`зеркало не обновлено перед удалением: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // Метки удаления: они не дают другим устройствам привезти сессию обратно.
  if (withTombstones) {
    try {
      await writeDeletionTombstones({ home, config, plan, deviceId, by })
    } catch (error) {
      warnings.push(`метки удаления не записаны: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const failed = []
  const removed = []
  let skippedLocked = 0
  const journalStart = {
    at,
    deviceId: deviceId === '' ? 'unknown' : deviceId,
    action,
    status: 'started',
    ids: plan.ids,
    groups: plan.groups,
    planned: { locations: plan.locations.length, bytes: plan.totalBytes, attachments: plan.attachments.delete.length },
    ...(project === undefined ? {} : { project }),
  }
  // Перед destructive-шагом след обязан быть в журнале: без него не удаляем.
  if (!(await appendDeleteJournal(home, journalStart))) {
    return {
      ok: false,
      action,
      code: 'journal/failed',
      message: 'не удалось записать журнал удаления — действие отменено, ничего не удалено',
      removed: 0,
      removedIds: [],
      plan,
      warnings,
    }
  }
  const removeLocation = async (location) => {
    const ok = await removePath(removeImpl, location.path, { failed })
    if (!ok) return
    removed.push({ kind: location.kind, path: location.path, id: location.id, bytes: location.bytes })
    // Метки времени/проектов в архиве и бэкапах: пустые каталоги не оставляем.
    if (location.kind === 'local-quarantine' || location.kind === 'backup' || location.kind === 'backup-dir') {
      await cleanupEmptyParents(location.path, join(home, 'dsh-sync'), removeImpl)
    }
  }
  // Правило: история удаления обязана быть в «Расходах» ДО удаления. Маршрут
  // плагина мог быть недоступен (CLI/выключен) — пишем архивную запись сами.
  const historyTitles = Object.fromEntries((plan.sessions ?? []).map(row => [row.id, row.title]).filter(([, title]) => typeof title === 'string' && title !== ''))
  const expensesHistory = await ensureExpensesHistory({
    home,
    ids: plan.ids,
    titles: historyTitles,
    deletedAt: at,
    deletedBy: deviceId === '' ? by : deviceId,
  })
  if (expensesHistory.ok !== true) {
    return {
      ok: false,
      action,
      code: 'expenses/history-failed',
      message: `история удаления не записана в dsh-expenses (${expensesHistory.error ?? 'unknown'}) — удаление отменено`,
      removed: 0,
      removedIds: [],
      plan,
      warnings,
    }
  }
  for (const location of plan.locations) {
    if (skipLocal && location.kind === 'local-session') continue
    // Открытая сессия: файлы перезапишутся при следующем флаше DSH.
    if (location.locked === true) {
      skippedLocked += 1
      warnings.push(`сессия открыта (${location.path}) — копия оставлена; закройте DSH и повторите удаление`)
      continue
    }
    // Копии резерва убираются отдельным шагом ниже: там же решается, как
    // дослать изменение в облако.
    if (location.kind.startsWith('replica-')) continue
    await removeLocation(location)
  }
  // Вложения — после сессий: к этому моменту известно, что на них никто не
  // ссылается (план считал по оставшимся копиям). Перед удалением — бэкап.
  let attachmentBytes = 0
  let attachmentBackup = { dir: '', copied: 0, failed: 0 }
  if (plan.attachments.delete.length > 0) {
    attachmentBackup = await backupAttachmentObjects({ home, attachments: plan.attachments.delete, now })
    if (attachmentBackup.failed > 0) {
      warnings.push(`вложения: бэкап перед удалением неполный (${attachmentBackup.failed}) — ` +
        `${attachmentBackup.failed} объектов оставлены, чтобы ничего не потерять`)
    }
  }
  const backupFailedHashes = new Set()
  if (attachmentBackup.failed > 0) {
    for (const attachment of plan.attachments.delete) {
      if (!existsSync(join(attachmentBackup.dir, attachment.hash))) backupFailedHashes.add(attachment.hash)
    }
  }
  for (const attachment of plan.attachments.delete) {
    if (backupFailedHashes.has(attachment.hash)) continue
    let removedHere = false
    for (const path of attachment.paths) {
      if (await removePath(removeImpl, path, { failed })) {
        removedHere = true
        removed.push({ kind: 'attachment', path, id: '', bytes: attachment.bytes })
        attachmentBytes += attachment.bytes
      }
    }
    if (!removedHere) {
      // Все файлы уже отсутствовали: идемпотентный повтор.
    }
  }
  // Коммит зеркала: удаление должно уехать в общий репозиторий, но история
  // коммитов не переписывается (только текущая версия).
  let mirrorCommit = { committed: false, pushed: false }
  if (commit === true) {
    // Токен нужен только git-пути и только на время коммита: в process.env
    // host-процесса секрет не пишем.
    const tokenSet = typeof authToken === 'string' && authToken !== ''
    if (tokenSet) setAuthToken(authToken)
    try {
      const remote = await createRemote(config)
      if (typeof remote.commit === 'function') {
        mirrorCommit = await remote.commit(`dsh-sync: удаление навсегда (${plan.ids.length}): ${plan.ids.slice(0, 3).join(', ')}`)
      }
    } catch (error) {
      warnings.push(`зеркало: изменения удалены локально, но коммит/отправка не выполнены (${error instanceof Error ? error.message : String(error)})`)
    } finally {
      if (tokenSet) setAuthToken('')
    }
    // Резерв: убираем копии из кеша/папки и просим бэкенд дослать изменения.
    const replica = await purgeReplicaCopies({ home, config, plan, removeImpl, failed, removed })
    if (replica.warning !== '') warnings.push(replica.warning)
    if (replica.removed > 0) {
      try {
        const secondary = secondaryConfig(config)
        if (secondary !== undefined) {
          const backend = await createRemote(secondary)
          if (typeof backend.commit === 'function') await backend.commit?.()
        }
      } catch (error) {
        warnings.push(`резерв: копии удалены локально, отправка изменений не выполнена (${error instanceof Error ? error.message : String(error)})`)
      }
    }
  }
  // Служебные записи об удалённой сессии: объявление «локальная» и режим.
  await cleanupSessionRegistries({ home, config, ids: plan.ids, warnings })

  const removedIds = uniqueIdsOf(removed)
  const removedBytes = removed.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
  const report = {
    ok: failed.length === 0,
    partial: failed.length > 0 || skippedLocked > 0,
    action,
    confirmed: true,
    at,
    deviceId: journalStart.deviceId,
    ids: plan.ids,
    groups: plan.groups,
    removed: removed.length,
    removedIds,
    removedBytes,
    removedDetails: removed.slice(0, REPORT_PATH_LIMIT),
    removedByKind: groupCounts(removed),
    attachments: attachmentBrief(plan),
    ...(attachmentBackup.dir === ''
      ? {}
      : { attachmentBackup: { dir: attachmentBackup.dir, copied: attachmentBackup.copied, failed: attachmentBackup.failed } }),
    locality: {
      localRemoved: removed.filter(item => item.kind === 'local-session').length,
      mirrorRemoved: removed.filter(item => item.kind === 'mirror-session' || item.kind === 'mirror-session-conflict').length,
      mirrorQuarantineRemoved: removed.filter(item => item.kind === 'mirror-quarantine').length,
      replicaRemoved: removed.filter(item => item.kind === 'replica-session' || item.kind === 'replica-quarantine').length,
      localQuarantineRemoved: removed.filter(item => item.kind === 'local-quarantine').length,
      backupsRemoved: removed.filter(item => item.kind === 'backup' || item.kind === 'backup-dir').length,
    },
    mirrorCommit,
    failed,
    failedCount: failed.length,
    skippedLocked,
    skippedLocal: skipLocal === true,
    idempotent: removed.length === 0,
    git: { rewritten: false, warning: GIT_HISTORY_WARNING },
    expenses: { writtenByHost: false, note: 'историю затрат помечает плагин расходов; sessions.json не удаляется' },
    journal: deleteJournalPath(home),
    warnings: [...plan.warnings, ...warnings],
  }
  const journalDone = {
    at: new Date().toISOString(),
    deviceId: journalStart.deviceId,
    action,
    status: failed.length === 0 && skippedLocked === 0 ? 'done' : 'partial',
    ids: plan.ids,
    removed: report.removed,
    bytes: removedBytes,
    attachments: report.attachments,
    failed: failed.slice(0, 20),
    mirrorCommit,
  }
  await appendDeleteJournal(home, journalDone)
  // Единый журнал запусков: дата/устройство/итог видны в панели и диагностике.
  await recordRun(home, {
    ok: failed.length === 0,
    action,
    mode: 'delete-everywhere',
    at,
    deviceId: journalStart.deviceId,
    message: failed.length === 0
      ? `удалено навсегда: сессий ${plan.ids.length}, объектов ${report.removed}, ${removedBytes} Б`
      : `удалено частично: объектов ${report.removed}, ошибок ${failed.length}`,
    removed: report.removed,
    removedIds: removedIds.slice(0, 100),
    removedBytes,
    removedReason: 'manual',
    reasons: plan.groups.length > 0 ? ['manual', 'children'] : ['manual'],
    by: [by],
  }).catch(() => {})
  return report
}

/** Поставить метки удаления (CLI): родитель manual, дети children. */
async function writeDeletionTombstones({ home, config, plan, deviceId, by }) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir === '') return
  const tombstones = await readTombstones(repoDir)
  if (tombstones.corrupt === true || tombstones.unreadable === true) {
    throw new Error(`tombstones.json не прочитан: ${tombstones.error ?? 'parse error'}`)
  }
  const device = deviceId === '' ? 'device' : deviceId
  const titles = new Map(plan.sessions.map(row => [row.id, row.title]))
  const groups = plan.groups.length > 0 ? plan.groups : [{ parent: '', children: [], size: 1 }]
  const marked = new Set()
  for (const group of groups) {
    if (group.parent === '') continue
    addTombstone(tombstones, group.parent, device, { reason: 'manual', by, title: titles.get(group.parent) ?? '', size: group.size })
    marked.add(group.parent)
    for (const childId of group.children) {
      if (marked.has(childId)) continue
      addTombstone(tombstones, childId, device, {
        reason: 'children',
        by,
        parent: group.parent,
        title: titles.get(childId) ?? '',
        size: group.size,
      })
      marked.add(childId)
    }
  }
  // Метку получает каждый запрошенный id, даже если копий уже нет: иначе
  // другое устройство/старое зеркало может вернуть сессию следующим pull.
  for (const id of plan.ids) {
    if (marked.has(id)) continue
    addTombstone(tombstones, id, device, { reason: 'manual', by, title: titles.get(id) ?? '', size: 1 })
    marked.add(id)
  }
  if (marked.size > 0) {
    // Обе формы id ищутся в чтении/записи tombstones (tombstones.mjs): метка
    // находится и по raw, и по prefixed id, поэтому дублировать запись не надо.
    await writeTombstones(repoDir, tombstones, { home })
  }
}

/**
 * Удалить копии из резервного канала; вернуть сколько убрано и предупреждение.
 * Кеш — обычные каталоги, папка облака — тоже; сетевой части скажет commit.
 */
async function purgeReplicaCopies({ home, config, plan, removeImpl, failed, removed }) {
  const replica = secondaryConfig(config)
  if (replica === undefined) return { removed: 0, warning: '' }
  const roots = await replicaRoots(config)
  if (roots.length === 0) return { removed: 0, warning: '' }
  let count = 0
  for (const location of plan.locations) {
    // plan уже содержит копии резерва; удаляем, если путь под его корнем.
    if (!location.kind.startsWith('replica-')) continue
    if (!roots.some(root => location.path.startsWith(root.dir))) continue
    const ok = await removePath(removeImpl, location.path, { failed })
    if (ok) {
      removed.push({ kind: location.kind, path: location.path, id: location.id, bytes: location.bytes })
      count += 1
      await cleanupEmptyParents(location.path, roots[0].dir, removeImpl)
    }
  }
  const warning = count > 0 && (replica.backend === 'webdav' || replica.backend === 'yandex')
    ? 'резерв: копии убраны из кеша; удаление в облаке доведёт ближайшая синхронизация резерва'
    : ''
  return { removed: count, warning }
}

/**
 * Снять записи об удалённых сессиях из служебных реестров: объявление
 * «локальная навсегда» и режим сессии. Иначе счётчики панели показывают фантомы.
 */
async function cleanupSessionRegistries({ home, config, ids, warnings }) {
  const idSet = new Set(ids)
  const dirs = [join(home, 'dsh-sync')]
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '') dirs.push(repoDir)
  for (const dir of dirs) {
    try {
      const data = await readLocalOnly(dir)
      let changed = false
      for (const id of idSet) {
        if (undeclareLocalOnly(data, id)) changed = true
      }
      if (changed) await writeLocalOnly(dir, data)
    } catch (error) {
      warnings.push(`объявления «локальная»: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const modes = await readSessionModes(home)
    let changed = false
    // Режимы могли быть записаны в другой форме id (raw/prefixed) — снимаем обе.
    for (const id of idSet) {
      for (const key of Object.keys(modes.sessions ?? {})) {
        if (key === id || canonicalSessionKey(key) === canonicalSessionKey(id)) {
          delete modes.sessions[key]
          changed = true
        }
      }
    }
    if (changed) await writeSessionModes(home, modes)
  } catch (error) {
    warnings.push(`режимы сессий: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// --- резервный канал: чистка лишних каталогов (D6) --------------------------

/**
 * План чистки резерва: session-id, которых нет в зеркале или которые в зеркале
 * уже помечены удалёнными, но копии ещё лежат в резервном канале.
 *
 * Ничего не меняет. Возвращает список с путями и байтами.
 *
 * @returns {Promise<{ok: boolean, count: number, totalBytes: number,
 *   items: Array<{id: string, reason: string, path: string, bytes: number,
 *     projectId: string, source: string}>, warnings: string[]}>}
 */
export async function collectSecondaryPrunePlan({ home, config = {} } = {}) {
  const warnings = []
  const replica = secondaryConfig(config)
  if (replica === undefined) {
    return { ok: true, action: 'secondary-prune', count: 0, totalBytes: 0, items: [], message: 'резервный канал не настроен', warnings }
  }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const mirror = { ids: new Set(), tombstoned: new Set() }
  // Локальный стор нужен, чтобы отличить «копия резерва лишняя, локально
  // сессия есть» от «это единственная копия» — второе опаснее и попадает в
  // предупреждение, чтобы `--confirm` не стирал данные вслепую.
  let localIds = new Set()
  let localReadable = false
  try {
    localIds = new Set((await listLocalSessions(home)).map(session => session.id))
    localReadable = true
  } catch {
    warnings.push('локальный стор не прочитан: «единственная копия» не отличается от «нет в зеркале»')
  }
  const reasonOf = (id) => {
    if (mirror.tombstoned.has(id)) return 'tombstoned'
    if (!localReadable) return 'missing-in-mirror'
    return localIds.has(id) ? 'missing-in-mirror' : 'only-replica'
  }
  if (repoDir !== '' && existsSync(repoDir)) {
    for (const projectId of await listSubdirs(join(repoDir, 'sessions'))) {
      for (const name of await listSubdirs(join(repoDir, 'sessions', projectId))) {
        if (name === '_deleted') {
          for (const stampOrId of await listSubdirs(join(repoDir, 'sessions', projectId, name))) {
            mirror.tombstoned.add(stampOrId)
            for (const inner of await listSubdirs(join(repoDir, 'sessions', projectId, name, stampOrId))) {
              mirror.tombstoned.add(inner)
            }
          }
          continue
        }
        mirror.ids.add(name)
      }
    }
    try {
      const tombstones = await readTombstones(repoDir)
      for (const [id, entry] of Object.entries(tombstones.sessions ?? {})) {
        if (isActiveTombstone(entry)) mirror.tombstoned.add(id)
      }
    } catch {
      warnings.push('tombstones.json зеркала не прочитан: признак «помечена удалённой» не учтён')
    }
  } else {
    warnings.push('зеркало недоступно: любые копии резерва считаются лишними')
  }
  const roots = await replicaRoots(config)
  const items = []
  const seenPaths = new Set()
  for (const root of roots) {
    const sessionsRoot = join(root.dir, 'sessions')
    for (const projectId of await listSubdirs(sessionsRoot)) {
      const projectDir = join(sessionsRoot, projectId)
      for (const name of await listSubdirs(projectDir)) {
        const dir = join(projectDir, name)
        if (name === '_deleted') {
          for (const stamp of await listSubdirs(dir)) {
            const stampDir = join(dir, stamp)
            const inner = await listSubdirs(stampDir)
            if (inner.length === 0) {
              const id = normalizeSessionId(stamp)
              if (!mirror.ids.has(id)) await pushPruneItem({ id, dir: stampDir, projectId, reason: reasonOf(id), root, items, seenPaths })
            }
            for (const childName of inner) {
              const childDir = join(stampDir, childName)
              const id = normalizeSessionId(childName)
              if (mirror.ids.has(id)) continue
              await pushPruneItem({ id, dir: childDir, projectId, reason: reasonOf(id), root, items, seenPaths })
            }
          }
          continue
        }
        if (!SESSION_ID_PATTERN.test(name)) continue
        const id = normalizeSessionId(name)
        if (mirror.ids.has(id) || mirror.ids.has(name)) continue
        await pushPruneItem({ id, dir, projectId, reason: reasonOf(id), root, items, seenPaths })
      }
    }
  }
  items.sort((left, right) => left.id.localeCompare(right.id) || left.path.localeCompare(right.path))
  const onlyReplica = items.filter(item => item.reason === 'only-replica')
  if (onlyReplica.length > 0) {
    warnings.push(`единственные копии (нет ни в зеркале, ни локально): ${onlyReplica.length} — ` +
      'проверьте список: после --confirm их восстановить будет неоткуда')
  }
  return {
    ok: true,
    action: 'secondary-prune',
    backend: replica.backend,
    count: items.length,
    totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    onlyReplica: onlyReplica.length,
    localChecked: localReadable,
    items,
    warnings,
  }
}

/** Добавить кандидата в план чистки резерва (один путь — одна строка). */
async function pushPruneItem({ id, dir, projectId, reason, root, items, seenPaths }) {
  if (typeof id !== 'string' || id === '' || seenPaths.has(dir)) return
  seenPaths.add(dir)
  items.push({
    id,
    reason,
    path: dir,
    bytes: await pathSize(dir),
    projectId,
    source: root.dir,
    onlyCopy: reason === 'only-replica',
  })
}

/**
 * Чистка резерва: удалить каталоги, которых нет в зеркале (или которые в
 * зеркале уже помечены удалёнными). Только с `confirm:true`; без него — план.
 */
export async function applySecondaryPrune({ home, config = {}, confirm = false, deviceId = '', remove } = {}) {
  const action = 'secondary-prune'
  const plan = await collectSecondaryPrunePlan({ home, config })
  if (confirm !== true) {
    return {
      ok: false,
      action,
      code: 'confirm-required',
      confirmed: false,
      message: 'чистка резерва выполняется только с подтверждением (confirm:true); ниже — план',
      plan,
    }
  }
  const removeImpl = typeof remove === 'function' ? remove : rm
  const run = async () => {
    const at = new Date().toISOString()
    const failed = []
    const removed = []
    const warnings = [...(plan.warnings ?? [])]
    const journalStart = {
      at,
      deviceId: deviceId === '' ? 'unknown' : deviceId,
      action,
      status: 'started',
      ids: plan.items.map(item => item.id),
      planned: { items: plan.count, bytes: plan.totalBytes },
    }
    if (!(await appendDeleteJournal(home, journalStart))) {
      return { ok: false, action, code: 'journal/failed', message: 'не удалось записать журнал — чистка отменена', removed: 0, plan }
    }
    for (const item of plan.items) {
      const ok = await removePath(removeImpl, item.path, { failed })
      if (!ok) continue
      removed.push({ path: item.path, id: item.id, bytes: item.bytes })
      await cleanupEmptyParents(item.path, item.source, removeImpl)
    }
    let commit = { committed: false, pushed: false }
    try {
      const secondary = secondaryConfig(config)
      if (secondary !== undefined) {
        const backend = await createRemote(secondary)
        if (typeof backend.commit === 'function') commit = (await backend.commit?.()) ?? commit
      }
    } catch (error) {
      const message = `коммит резерва: ${error instanceof Error ? error.message : String(error)}`
      // Нет логина/пароля приложения — облачная копия не удалена, но локальная
      // чистка выполнена. Это предупреждение, а не провал операции: иначе
      // health-check показывает ошибку синхронизации и «0 из 100».
      if (/логин и пароль|credential|unauthorized|401/i.test(message)) warnings.push(message)
      else failed.push({ path: '', message })
    }
    const bytes = removed.reduce((sum, item) => sum + item.bytes, 0)
    await appendDeleteJournal(home, {
      at: new Date().toISOString(),
      deviceId: journalStart.deviceId,
      action,
      status: failed.length === 0 ? 'done' : 'partial',
      removed: removed.length,
      bytes,
      onlyReplica: plan.onlyReplica ?? 0,
      failed: failed.slice(0, 20),
      commit,
    })
    await recordRun(home, {
      ok: failed.length === 0,
      action,
      mode: 'secondary-prune',
      at,
      deviceId: journalStart.deviceId,
      message: `резерв: удалено каталогов ${removed.length}, ${bytes} Б`,
      removed: removed.length,
      removedIds: removed.map(item => item.id).slice(0, 100),
      removedBytes: bytes,
    }).catch(() => {})
    return {
      ok: failed.length === 0,
      partial: failed.length > 0,
      action,
      confirmed: true,
      at,
      deviceId: journalStart.deviceId,
      removed: removed.length,
      removedIds: removed.map(item => item.id),
      removedBytes: bytes,
      // Сколько удалённых каталогов были единственными копиями: видно в отчёте.
      onlyReplica: plan.onlyReplica ?? 0,
      removedDetails: removed.slice(0, REPORT_PATH_LIMIT),
      failed,
      failedCount: failed.length,
      commit,
      warnings,
    }
  }
  const outcome = await withMirrorLock(home, action, run)
  if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
    return { ...outcome, action }
  }
  return outcome
}

// --- dsh-expenses: пометка удалённой сессии (опциональная интеграция) --------

/**
 * Гарантировать историю удаления в dsh-expenses ДО удаления.
 *
 * Если маршрут плагина недоступен (CLI, плагин выключен), пишем архивную запись
 * напрямую в `dsh-expenses/sessions.json`: запись с нулевой стоимостью и
 * `deleted`-полями. Существующая запись не теряется. Ошибка записи — запрет
 * удаления: история важнее автоматизма.
 *
 * @param {{home: string, ids: string[], titles?: object, deletedAt?: string, deletedBy?: string}} options
 * @returns {Promise<{ok: boolean, marked?: number, created?: number, error?: string}>}
 */
export async function ensureExpensesHistory(options = {}) {
  const home = typeof options.home === 'string' ? options.home : ''
  const ids = normalizeDeleteIds(options.ids)
  if (home === '' || ids.length === 0) return { ok: true, marked: 0, created: 0 }
  const file = join(home, 'dsh-expenses', 'sessions.json')
  let store = { version: 1, sessions: {} }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.sessions !== null && typeof parsed.sessions === 'object') {
      store = { version: Number(parsed.version) || 1, sessions: parsed.sessions }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') return { ok: false, error: `dsh-expenses: ${error?.message ?? 'read failed'}` }
  }
  const titles = options.titles !== null && typeof options.titles === 'object' ? options.titles : {}
  const at = typeof options.deletedAt === 'string' && options.deletedAt !== ''
    ? options.deletedAt
    : new Date().toISOString()
  const by = typeof options.deletedBy === 'string' && options.deletedBy !== '' ? options.deletedBy : 'owner'
  let marked = 0
  let created = 0
  for (const id of ids) {
    const raw = String(id).replace(/^session-/, '')
    const key = [raw, id, `session-${raw}`].find(candidate => store.sessions[candidate] !== null && typeof store.sessions[candidate] === 'object')
    const title = typeof (titles[id] ?? titles[raw]) === 'string' ? String(titles[id] ?? titles[raw]).trim().slice(0, 200) : ''
    if (key !== undefined) {
      const record = store.sessions[key]
      if (record.deleted !== true) {
        store.sessions[key] = {
          ...record,
          deleted: true,
          deletedAt: typeof record.deletedAt === 'string' && record.deletedAt !== '' ? record.deletedAt : at,
          deletedBy: typeof record.deletedBy === 'string' && record.deletedBy !== '' ? record.deletedBy : by,
        }
        marked += 1
      }
      continue
    }
    const stamp = Number(Date.parse(at))
    store.sessions[raw] = {
      id: raw,
      title: title !== '' ? title : `Удалённая сессия ${raw.slice(0, 8)}`,
      createdAt: Number.isFinite(stamp) ? stamp : Date.now(),
      updatedAt: Number.isFinite(stamp) ? stamp : Date.now(),
      input: 0, cacheHit: 0, output: 0, requests: 0, toolCalls: 0, costUsd: 0,
      todayInput: 0, todayCacheHit: 0, todayOutput: 0, todayRequests: 0, todayToolCalls: 0, todayCostUsd: 0,
      subagent: false, error: false, titleSource: 'session/title', firstMessage: '', local: false,
      deleted: true, deletedAt: at, deletedBy: by, deleteReason: 'manual', deletedDevice: by,
    }
    created += 1
  }
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFileAtomic(file, JSON.stringify(store, null, 2) + '\n')
  } catch (error) {
    return { ok: false, error: `dsh-expenses: ${error?.message ?? 'write failed'}` }
  }
  return { ok: true, marked, created }
}

/**
 * Сообщить плагину расходов об удалении, не выполняя HTTP через сеть.
 *
 * Host диспетчеризует запрос в общий Fetch-мост как Peer владельца (тот же
 * приём, что у dsh-expenses для dsh-notify). Feature-detect: маршрута нет,
 * плагин не установлен, мост недоступен — это НЕ ошибка удаления, просто
 * `skipped`. `sessions.json` расходов не удаляется и не переписывается.
 *
 * @param {object} connection сервис `ctx.connection` host-половины
 * @param {{ids?: string[], deletedAt?: string, deletedBy?: string}} payload
 * @returns {Promise<{ok: boolean, skipped?: string, status?: number, marked?: number, missing?: number}>}
 */
export async function notifyExpensesSessionDeleted(connection, payload = {}) {
  const ids = normalizeDeleteIds(payload.ids)
  if (ids.length === 0) return { ok: false, skipped: 'no-ids' }
  if (connection === null || typeof connection !== 'object') return { ok: false, skipped: 'connection-missing' }
  if (typeof connection.createSharedFetchHandler !== 'function') return { ok: false, skipped: 'connection-missing' }
  if (connection.browserPeer === undefined || connection.browserPeer === null) return { ok: false, skipped: 'connection-missing' }
  let handler
  try {
    handler = connection.createSharedFetchHandler('/api')
  } catch {
    return { ok: false, skipped: 'handler-error' }
  }
  if (handler === null || typeof handler !== 'object' || typeof handler.fetch !== 'function') {
    return { ok: false, skipped: 'handler-missing' }
  }
  const body = {
    ids,
    ...(typeof payload.deletedAt === 'string' && payload.deletedAt !== '' ? { deletedAt: payload.deletedAt } : {}),
    ...(typeof payload.deletedBy === 'string' && payload.deletedBy !== '' ? { deletedBy: payload.deletedBy } : {}),
    ...(payload.titles !== null && typeof payload.titles === 'object' ? { titles: payload.titles } : {}),
  }
  try {
    const response = await handler.fetch(new Request(`http://dsh.internal${EXPENSES_DELETED_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), connection.browserPeer)
    if (response === null || typeof response !== 'object') return { ok: false, skipped: 'no-response' }
    if (response.status === 404 || response.status === 405) return { ok: false, skipped: 'route-missing', status: response.status }
    if (response.ok !== true) return { ok: false, skipped: 'error', status: Number(response.status) || 0 }
    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }
    const marked = Number(data?.marked?.length ?? data?.marked ?? 0) || 0
    const created = Number(data?.created?.length ?? data?.created ?? 0) || 0
    const missing = Number(data?.missing?.length ?? data?.missing ?? 0) || 0
    // Успех — существующая запись помечена ИЛИ создана новая нулевая запись.
    if (marked + created <= 0) {
      return { ok: false, code: 'expenses/nothing-marked', status: Number(response.status) || 0, marked: 0, created: 0, missing }
    }
    return { ok: true, marked, created, missing }
  } catch {
    return { ok: false, skipped: 'error' }
  }
}
