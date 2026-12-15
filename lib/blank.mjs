/**
 * Пустые сессии: распознавание, авто-карантин и безопасное удаление из
 * рабочего пространства.
 *
 * «Пустая сессия» — это заголовок лога и служебные события инициализации
 * (политики доступа, sandbox, agent preset), без `session/title` и без
 * содержательных событий. DSH 0.3 пишет в новый пустой чат три-четыре таких
 * служебных события, поэтому ограничение «не больше одного события» больше
 * не подходит: оно пропускало такие «Без названия» в зеркало. Такие
 * сессии появляются, когда пользователь открыл диалог и не отправил ни одного
 * сообщения; в зеркало они не уходят, а через `blankQuarantineHours` часов
 * локальная копия переносится в карантин (`dsh-sync/deleted/<stamp>/<id>`,
 * `deleted-at.json` с причиной `blank`). Пустые сессии никогда не трогаются,
 * если явно защищены правилом, открыты сейчас или имеют активную метку
 * удаления. Привязка к рабочему пространству — не защита: DSH привязывает
 * туда каждый новый чат, а при карантине пустой id аккуратно отвязывается.
 *
 * Модуль работает только с файлами и чистыми функциями: host-часть передаёт
 * ему список сессий, а тесты — временный каталог DSH.
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  BLANK_QUARANTINE_DEFAULT_HOURS,
  BLANK_QUARANTINE_MAX_HOURS,
  normalizeBlankQuarantineHours,
} from './config.mjs'
import { decodeFrame, frameSlices } from './frames.mjs'
import { LOG_NAME, splitLog } from './store.mjs'
import { readLedger, writeLedger } from './ledger.mjs'
import { quarantineLocalCopy } from './deletions.mjs'
import { normalizeSessionId } from './session-modes.mjs'
import { detachWorkspaceSessionIds } from './workspace.mjs'

export {
  BLANK_QUARANTINE_DEFAULT_HOURS,
  BLANK_QUARANTINE_MAX_HOURS,
  normalizeBlankQuarantineHours,
}

/** Причина в `deleted-at.json` и локальном архиве. */
export const BLANK_REASON = 'blank'
/** Файл журнала последнего авто-карантина (для панели/диагностики). */
export const BLANK_REPORT_FILE = 'blank-quarantine.json'
/**
 * Лог пустой сессии крошечный (заголовок, иногда одно служебное событие).
 * Файлы больше этого предела пустыми не считаем и не читаем целиком.
 */
export const BLANK_MAX_LOG_BYTES = 32 * 1024
/** Событие названия: пустая сессия его не содержит. */
export const BLANK_TITLE_EVENT = 'session/title'

/**
 * Служебные события, которые не делают сессию содержательной.
 * Неизвестное событие считается содержательным: лучше не убрать живую сессию,
 * чем удалить диалог, в котором что-то было.
 */
const SERVICE_EVENT_TYPES = new Set([
  'subagent/descriptor',
  'sandbox/mode',
  'approval/policy',
  'permission/preset',
  'request/header',
  'request/context',
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'agent/inbox/spliced',
  'agent/inbox/queued',
  'session/end-seed',
  'session-log-deepseek/delivery-accepted',
])

/** Служебное событие по типу: не название и не переписка. */
export function isServiceLogEvent(type) {
  // Неизвестное/безымянное событие — содержательное: не рискуем убрать
  // сессию, в которой что-то было (например, старый лог без поля type).
  if (typeof type !== 'string' || type === '') return false
  if (type === BLANK_TITLE_EVENT) return true
  return SERVICE_EVENT_TYPES.has(type)
}

/** Содержательное событие (сообщение, вызов инструмента, неизвестное). */
export function isContentLogEvent(type) {
  return !isServiceLogEvent(type)
}

/** Непустое осмысленное название (для правила `session.json.events ≤ 1`). */
function hasMeaningfulTitle(title) {
  return typeof title === 'string' && title.replace(/\s+/g, ' ').trim() !== ''
}

/**
 * Разбор лога на «пустоту»: `{blank, readable, events, contentEvents, hasTitle}`.
 *
 * - `blank=true` только если лог читается, названия нет и содержательных
 *   событий нет. Любое количество известных служебных событий (инициализация
 *   DSH 0.3) допустимо: они не являются перепиской;
 * - битый/нечитаемый лог пустым не считается (`readable=false`);
 * - пустой Buffer — не сессия: `blank=false`.
 *
 * Разбор потоковый и останавливается на первом содержательном (или битом)
 * событии: для ответа «не пустая» остаток многомегабайтного лога не нужен.
 * Счётчики `events`/`contentEvents` при этом точны для пустых логов (их
 * разбираем до конца), а для непустых — накоплены до первого содержательного
 * события. Раньше хвост сначала материализовался в массив всех строк, затем
 * каждая строка парсилась — на больших логах это давало секунды CPU и
 * десятки мегабайт мусора на push/плане.
 */
export function analyzeLogBlank(bytes) {
  const empty = { blank: false, readable: false, events: 0, contentEvents: 0, hasTitle: false, size: 0 }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return empty
  empty.size = bytes.length
  let parsed
  try {
    parsed = splitLog(bytes)
  } catch {
    return empty
  }
  if (parsed.tail.length === 0) return { ...empty, blank: true, readable: true }
  let events = 0
  let contentEvents = 0
  let hasTitle = false
  const stop = () => ({
    blank: false,
    readable: true,
    events,
    contentEvents,
    hasTitle,
    size: bytes.length,
  })
  const inspectLine = (line) => {
    if (line.trim() === '') return undefined
    let event
    try {
      event = JSON.parse(line)
    } catch {
      contentEvents += 1
      return stop()
    }
    events += 1
    const type = event !== null && typeof event === 'object' && typeof event.type === 'string' ? event.type : ''
    if (type === BLANK_TITLE_EVENT) {
      hasTitle = true
      return undefined
    }
    if (isContentLogEvent(type)) {
      contentEvents += 1
      return stop()
    }
    return undefined
  }
  if (parsed.plain === true) {
    for (const line of parsed.tail.toString('utf8').split('\n')) {
      const result = inspectLine(line)
      if (result !== undefined) return result
    }
  } else {
    for (const [start, end] of frameSlices(parsed.tail)) {
      let text
      try {
        text = decodeFrame(parsed.tail, start, end)
      } catch {
        // Недописанный/битый кадр: содержимым не считаем, но и пустым не зовём.
        contentEvents += 1
        return stop()
      }
      for (const line of text.split('\n')) {
        const result = inspectLine(line)
        if (result !== undefined) return result
      }
    }
  }
  return {
    blank: !hasTitle && contentEvents === 0,
    readable: true,
    events,
    contentEvents,
    hasTitle,
    size: bytes.length,
  }
}

/**
 * Пустая ли сессия.
 *
 * Принимает либо сырые байты лога (`{bytes}`), либо сведения из
 * `session.json` зеркала (`{events, title}`: событий ≤ 1 и название пустое).
 * Нечитаемые данные пустыми не считаются: функция не должна «убирать» то, что
 * не удалось разобрать.
 *
 * @param {{bytes?: Buffer, events?: number, title?: string}|null|undefined} session
 * @returns {boolean}
 */
export function isBlankSession(session) {
  if (session === null || session === undefined || typeof session !== 'object') return false
  if (Buffer.isBuffer(session.bytes)) {
    // Большой лог заведомо не пустая сессия (тот же предел, что у
    // inspectBlankLogFile): не декомпрессим и не парсим его на push/pull.
    // Иначе именно здесь проходил весь многомегабайтный лог на каждую сессию.
    if (session.bytes.length > BLANK_MAX_LOG_BYTES) return false
    return analyzeLogBlank(session.bytes).blank
  }
  const events = Number(session.events)
  if (Number.isFinite(events) && events >= 0) return events <= 1 && !hasMeaningfulTitle(session.title)
  return false
}

// --- чтение файлов с кешем по path+mtime+size ------------------------------

/** Кеш «файл пустой»: панель опрашивает состояние часто, логи не перечитываем. */
const blankCache = new Map()
const BLANK_CACHE_LIMIT = 500

/** Сбросить кеш (тесты, смена домашнего каталога). */
export function clearBlankCache() {
  blankCache.clear()
}

/** Число записей кеша (тест). */
export function blankCacheSize() {
  return blankCache.size
}

function remember(path, mtimeMs, size, blank) {
  blankCache.delete(path)
  blankCache.set(path, { mtimeMs, size, blank })
  while (blankCache.size > BLANK_CACHE_LIMIT) {
    const oldest = blankCache.keys().next()
    if (oldest.done) break
    blankCache.delete(oldest.value)
  }
}

/**
 * Проверить файл лога: пустой или нет. Файлы больше `BLANK_MAX_LOG_BYTES`
 * пустыми не считаются и не читаются. `size`/`mtimeMs` можно передать, если
 * вызывающий уже сделал `stat` (панель делает это ради индикатора).
 *
 * @returns {Promise<{blank: boolean, size: number, mtimeMs: number, large: boolean, readable: boolean}>}
 */
export async function inspectBlankLogFile(path, { size, mtimeMs } = {}) {
  let info
  try {
    info = size === undefined || mtimeMs === undefined
      ? await stat(path)
      : { size: Number(size), mtimeMs: Number(mtimeMs) }
  } catch {
    return { blank: false, size: 0, mtimeMs: 0, large: false, readable: false }
  }
  if (!Number.isFinite(info.size) || info.size <= 0) {
    return { blank: false, size: 0, mtimeMs: Number(info.mtimeMs) || 0, large: false, readable: false }
  }
  if (info.size > BLANK_MAX_LOG_BYTES) {
    return { blank: false, size: info.size, mtimeMs: Number(info.mtimeMs) || 0, large: true, readable: true }
  }
  const cached = blankCache.get(path)
  if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
    return { blank: cached.blank, size: info.size, mtimeMs: info.mtimeMs, large: false, readable: true }
  }
  let bytes
  try {
    bytes = await readFile(path)
  } catch {
    return { blank: false, size: info.size, mtimeMs: Number(info.mtimeMs) || 0, large: false, readable: false }
  }
  const analysis = analyzeLogBlank(bytes)
  remember(path, info.mtimeMs, info.size, analysis.blank)
  return {
    blank: analysis.blank,
    size: info.size,
    mtimeMs: Number(info.mtimeMs) || 0,
    large: false,
    readable: analysis.readable,
  }
}

// --- авто-карантин ---------------------------------------------------------

/** Время последней записи сессии: mtime, иначе createdAt; NaN — неизвестно. */
function lastActivityOf(session) {
  const candidates = [session?.mtimeMs, session?.updatedAt, session?.createdAt]
  for (const value of candidates) {
    if (value === undefined || value === null || value === '') continue
    const ms = value instanceof Date ? value.getTime() : Number.isFinite(Number(value)) ? Number(value) : Date.parse(String(value))
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return Number.NaN
}

function idSet(value) {
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value.filter(id => typeof id === 'string' && id !== '').map(id => normalizeSessionId(id)))
  return new Set()
}

/** Канонический id: DSH хранит сессии с префиксом `session-`. */
function normalizeId(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return raw === '' ? '' : normalizeSessionId(raw)
}

/**
 * Кандидаты на авто-карантин: пустые, старше `hours`, не защищённые.
 *
 * Порядок проверок — от дешёвых к дорогим: защита/привязка/активность/метка
 * отсекаются до чтения лога.
 *
 * @param {object} options
 * @param {Array<{id: string, path?: string, dir?: string, title?: string, mtimeMs?: number, size?: number, createdAt?: number, blank?: boolean}>} options.sessions
 * @param {number} [options.hours] порог в часах (0 — выключено)
 * @param {number} [options.now]
 * @param {Set<string>|string[]} [options.attachedIds] устаревший параметр; привязка
 *   к workspace больше не защищает пустой чат от карантина
 * @param {Set<string>|string[]} [options.protectedIds] защищены правилом/объявлением
 * @param {Set<string>|string[]} [options.activeIds] открыты сейчас (текущие сессии)
 * @param {Set<string>|string[]} [options.tombstoneIds] есть активная метка удаления
 * @returns {Promise<{candidates: Array<object>, skipped: object}>}
 */
export async function planBlankQuarantine({
  sessions,
  hours = BLANK_QUARANTINE_DEFAULT_HOURS,
  now = Date.now(),
  attachedIds,
  protectedIds,
  activeIds,
  tombstoneIds,
} = {}) {
  // Ручное «Убрать пустые сейчас» передаёт отрицательный порог: возраст не
  // важен, важны только «пустая» и защиты (активная сессия не тронется).
  const unlimited = Number(hours) < 0
  const limitHours = unlimited ? 0 : normalizeBlankQuarantineHours(hours)
  const protectedSet = idSet(protectedIds)
  const active = idSet(activeIds)
  const marks = idSet(tombstoneIds)
  const skipped = { attached: [], protected: [], active: [], tombstone: [], young: [], unreadable: [], notBlank: 0 }
  const candidates = []
  if (limitHours === 0 && !unlimited) return { candidates, skipped }
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (session === null || typeof session !== 'object') continue
    const id = normalizeId(session.id)
    if (id === '') continue
    if (protectedSet.has(id)) {
      skipped.protected.push(id)
      continue
    }
    if (active.has(id) || session.locked === true) {
      skipped.active.push(id)
      continue
    }
    if (marks.has(id)) {
      skipped.tombstone.push(id)
      continue
    }
    let blank = session.blank === true
    let size = Number(session.size) || 0
    let mtimeMs = Number(session.mtimeMs) || 0
    if (session.blank === undefined) {
      const path = typeof session.path === 'string' && session.path !== ''
        ? session.path
        : typeof session.dir === 'string' && session.dir !== ''
          ? join(session.dir, LOG_NAME)
          : ''
      if (path === '') continue
      const inspected = await inspectBlankLogFile(path, { size: session.size, mtimeMs: session.mtimeMs })
      blank = inspected.blank
      size = inspected.size
      mtimeMs = inspected.mtimeMs
      if (!inspected.readable) {
        skipped.unreadable.push(id)
        continue
      }
    }
    if (!blank) {
      skipped.notBlank += 1
      continue
    }
    const activity = Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : lastActivityOf(session)
    if (!Number.isFinite(activity) || activity <= 0) continue
    const ageHours = (now - activity) / 3_600_000
    if (!unlimited && ageHours < limitHours) {
      skipped.young.push(id)
      continue
    }
    candidates.push({
      id,
      title: typeof session.title === 'string' ? session.title.slice(0, 160) : '',
      dir: typeof session.dir === 'string' && session.dir !== '' ? session.dir : dirname(String(session.path ?? '')),
      size,
      mtimeMs: activity,
      ageHours: Math.floor(ageHours * 10) / 10,
    })
  }
  return { candidates, skipped }
}

function safeStamp(now) {
  return new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
}

/** Бэкап лога перед переносом в карантин (маленький файл, копия дешёвая). */
async function backupBlankLog(home, session, now) {
  const source = join(session.dir, LOG_NAME)
  if (!existsSync(source)) return ''
  const target = join(home, 'dsh-sync', 'backups', safeStamp(now), 'blank', `${session.id}.zstd`)
  await mkdir(dirname(target), { recursive: true })
  await copyFile(source, target)
  return target
}

/** Записать итог авто-карантина: панель и диагностика видят, что и когда убрано. */
async function writeBlankReport(home, report) {
  try {
    const dir = join(home, 'dsh-sync')
    await mkdir(dir, { recursive: true })
    await writeFileAtomic(join(dir, BLANK_REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`)
  } catch {
    // журнал вспомогательный
  }
}

async function writeFileAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Убрать пустые сессии из реестра синхронизации: индикатор не должен гореть. */
async function forgetLedger(home, ids) {
  if (ids.length === 0) return 0
  const ledger = await readLedger(home)
  let changed = 0
  for (const id of ids) {
    for (const key of [id, `session-${id.replace(/^session-/, '')}`]) {
      if (ledger.sessions[key] !== undefined) {
        delete ledger.sessions[key]
        changed += 1
      }
    }
  }
  if (changed > 0) await writeLedger(home, ledger)
  return changed
}

/**
 * Убрать пустые сессии в карантин.
 *
 * Без `confirm` возвращает план и `confirmRequired: true` — ничего не меняя.
 * С `confirm` переносит каталоги в `dsh-sync/deleted/<stamp>/<id>`,
 * предварительно копирует лог в `dsh-sync/backups/.../blank`, пишет причину
 * `blank` рядом с карантинной копией, чистит ledger и (только для убранных
 * пустых id) строки из `workspace.json` с бэкапом.
 *
 * @returns {Promise<object>}
 */
export async function quarantineBlankSessions({
  home,
  sessions,
  hours = BLANK_QUARANTINE_DEFAULT_HOURS,
  now = Date.now(),
  dryRun = false,
  confirm = false,
  manual = false,
  attachedIds,
  protectedIds,
  activeIds,
  tombstoneIds,
  deviceId = 'device',
} = {}) {
  // manual — кнопка «Убрать пустые сейчас»: возраст не важен (как при
  // отрицательном пороге), ручное действие всё равно подтверждается.
  const unlimited = manual === true || Number(hours) < 0
  const limitHours = unlimited ? 0 : normalizeBlankQuarantineHours(hours)
  const base = { ok: true, hours: limitHours, at: new Date(now).toISOString(), manual: manual === true }
  if (!unlimited && limitHours === 0) {
    return { ...base, off: true, quarantined: 0, ids: [], candidates: [], skipped: {} }
  }
  const plan = await planBlankQuarantine({
    sessions,
    hours: unlimited ? -1 : limitHours,
    now,
    attachedIds,
    protectedIds,
    activeIds,
    tombstoneIds,
  })
  if (dryRun) {
    return {
      ...base,
      dryRun: true,
      quarantined: 0,
      ids: plan.candidates.map(item => item.id),
      candidates: plan.candidates,
      skipped: plan.skipped,
      confirmRequired: true,
    }
  }
  if (!confirm) {
    return {
      ...base,
      confirmRequired: true,
      count: plan.candidates.length,
      quarantined: 0,
      ids: plan.candidates.map(item => item.id),
      candidates: plan.candidates,
      skipped: plan.skipped,
    }
  }
  const quarantined = []
  const errors = []
  const backups = []
  for (const candidate of plan.candidates) {
    try {
      const backup = await backupBlankLog(home, candidate, now)
      if (backup !== '') backups.push(backup)
      const result = await quarantineLocalCopy({
        home,
        sessionDir: candidate.dir,
        sessionId: candidate.id,
        reason: BLANK_REASON,
        title: candidate.title,
        deviceId,
        by: 'sync',
        now,
      })
      if (result.quarantined === true) quarantined.push(candidate.id)
      else errors.push({ id: candidate.id, message: 'не удалось перенести каталог в карантин' })
    } catch (error) {
      errors.push({ id: candidate.id, message: error instanceof Error ? error.message : String(error) })
    }
  }
  const ledgerRemoved = await forgetLedger(home, quarantined)
  let workspace = { changed: false, removed: [], backup: '' }
  try {
    workspace = await detachWorkspaceSessionIds({ home, ids: quarantined, label: 'blank', now })
  } catch (error) {
    errors.push({ id: '', message: `workspace.json не изменён: ${error instanceof Error ? error.message : String(error)}` })
  }
  const report = {
    version: 1,
    at: new Date(now).toISOString(),
    hours: limitHours,
    quarantined: quarantined.length,
    ids: quarantined,
    backups: backups.slice(0, 100),
    ledgerRemoved,
    workspace: { removed: workspace.removed, backup: workspace.backup },
    skipped: {
      attached: plan.skipped.attached,
      protected: plan.skipped.protected,
      active: plan.skipped.active,
      tombstone: plan.skipped.tombstone,
    },
    errors,
  }
  await writeBlankReport(home, report)
  return { ...base, ...report, skipped: plan.skipped, candidates: plan.candidates }
}
