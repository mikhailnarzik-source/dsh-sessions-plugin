/**
 * Центр конфликтов синхронизации: постоянный inbox `dsh-sync/conflicts.json`.
 *
 * Приём (pull) не склеивает разошедшиеся версии лога молча: конфликты
 * (правило владельца, запрет развилки, расхождение, битая копия) попадают в
 * inbox, где их видно в панели и можно разрешить явно:
 *
 *  - `local`  — оставить локальную версию, конфликт закрыть (зеркало не
 *               перезаписываем, копию не форкаем);
 *  - `remote` — принять версию из зеркала поверх локальной (с бэкапом и
 *               проверкой целостности; на устройстве-владельце запрещено);
 *  - `fork`   — создать копию удалённой версии отдельной сессией.
 *
 * Файл создаётся только при первом конфликте; без конфликтов его нет. В
 * записи попадают только длины хвостов, код причины, id, короткое сообщение,
 * счётчики веток и фрагменты последних событий (до 140 знаков) — полное
 * содержимое логов и секреты не сохраняются.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { filterConflictsForBadge, isPullOnlyProject } from './config.mjs'
import { LAST_RUN_FILE, readLastRun } from './history.mjs'

/** Имя файла inbox в каталоге `dsh-sync`. */
export const CONFLICTS_FILE = 'conflicts.json'
/** Версия формата inbox. */
export const CONFLICTS_VERSION = 1
/** Сколько записей держим в inbox (старые resolved вытесняются первыми). */
export const CONFLICTS_LIMIT = 200
/** Сколько живёт закрытый конфликт, прежде чем его уберут из inbox. */
export const RESOLVED_TTL_MS = 30 * 24 * 60 * 60_000
/** Известные виды конфликтов: контракт с API и панелью. */
export const CONFLICT_KINDS = Object.freeze(['rule-owner', 'forbid-fork', 'divergence', 'integrity'])
/** Допустимые разрешения конфликта. */
export const CONFLICT_RESOLUTIONS = Object.freeze(['local', 'remote', 'fork'])

/** Ошибка разрешения конфликта с машинным кодом для маршрута. */
export class ConflictResolveError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ConflictResolveError'
    this.code = code
  }
}

/** Пустой inbox: файла ещё нет. */
export function emptyInbox() {
  return { version: CONFLICTS_VERSION, updatedAt: new Date().toISOString(), items: [] }
}

/** Путь файла inbox. */
export function conflictsPath(home) {
  return join(home, 'dsh-sync', CONFLICTS_FILE)
}

/** Короткое сообщение без переводов строк и лишней длины (секретов тут нет). */
export function sanitizeConflictMessage(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/** Неотрицательное целое из необязательного поля детали/записи. */
function conflictCount(value) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : undefined
}

/** Краткое описание события ветки: те же границы, что у детали приёма. */
function sanitizeConflictEvent(value) {
  if (value === null || typeof value !== 'object') return undefined
  const type = typeof value.type === 'string' ? value.type.trim().slice(0, 60) : ''
  const at = typeof value.at === 'string' ? value.at.trim().slice(0, 40) : ''
  const preview = sanitizeConflictMessage(value.preview ?? '').slice(0, 140)
  if (type === '' && preview === '') return undefined
  return { type, at, preview }
}

const CONFLICT_COUNT_KEYS = ['baseEvents', 'localEvents', 'remoteEvents', 'localAdded', 'remoteAdded']

/**
 * Необязательные детали карточки конфликта (счётчики веток, последние
 * события, устройство-источник зеркала). Старые записи без них остаются
 * валидными: функция просто не добавляет отсутствующие поля.
 */
function conflictExtrasOf(source) {
  const extras = {}
  for (const key of CONFLICT_COUNT_KEYS) {
    const value = conflictCount(source?.[key])
    if (value !== undefined) extras[key] = value
  }
  if (typeof source?.originDevice === 'string' && source.originDevice.trim() !== '') {
    extras.originDevice = source.originDevice.trim().slice(0, 80)
  }
  if (typeof source?.originAt === 'string' && source.originAt.trim() !== '') {
    extras.originAt = source.originAt.trim().slice(0, 40)
  }
  const lastLocal = sanitizeConflictEvent(source?.lastLocal)
  if (lastLocal !== undefined) extras.lastLocal = lastLocal
  const lastRemote = sanitizeConflictEvent(source?.lastRemote)
  if (lastRemote !== undefined) extras.lastRemote = lastRemote
  return extras
}

/** Вид конфликта: явный kind, иначе вывод из полей детали приёма. */
export function conflictKindOf(detail) {
  const raw = typeof detail?.kind === 'string' ? detail.kind.trim() : ''
  if (CONFLICT_KINDS.includes(raw)) return raw
  if (detail?.unreachable === true || detail?.integrity === true || typeof detail?.expected === 'string') return 'integrity'
  // В conflictDetails двигателя развилка приходит без kind (есть forkExists
  // или просто длины хвостов); правило владельца/запрет форка помечены явно.
  return 'divergence'
}

/** Ключ записи inbox: одна сессия в одном проекте — один конфликт. */
export function conflictKey({ id, projectId }) {
  return `${typeof projectId === 'string' ? projectId : ''}\u0000${typeof id === 'string' ? id : ''}`
}

/** Есть ли в inbox открытые конфликты. */
export function openConflicts(inbox) {
  const items = Array.isArray(inbox?.items) ? inbox.items : []
  return items.filter(item => item !== null && typeof item === 'object' && item.status === 'open')
}

/**
 * Прочитать inbox; битый файл — пустой inbox, а не падение приёма.
 * @returns {Promise<{version:number, updatedAt:string, items:object[]}>}
 */
export async function readConflicts(home) {
  const file = conflictsPath(home)
  if (!existsSync(file)) return emptyInbox()
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const items = Array.isArray(parsed?.items) ? parsed.items.filter(item => item !== null && typeof item === 'object') : []
    return {
      version: Number(parsed?.version ?? CONFLICTS_VERSION) || CONFLICTS_VERSION,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      items,
    }
  } catch {
    // Битый inbox не блокирует синхронизацию: считаем конфликтов неизвестно
    // сколько, файл перезапишется при следующем конфликте.
    return emptyInbox()
  }
}

/** Атомарно записать inbox (tmp + rename): читатель не увидит половину файла. */
export async function writeConflicts(home, inbox) {
  const dir = join(home, 'dsh-sync')
  await mkdir(dir, { recursive: true })
  const file = conflictsPath(home)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const value = {
    version: CONFLICTS_VERSION,
    updatedAt: new Date().toISOString(),
    items: Array.isArray(inbox?.items) ? inbox.items : [],
  }
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return value
}

/**
 * Собрать запись inbox из детали `summary.conflictDetails`.
 *
 * `previous` — уже известная запись (по ключу id+projectId): сохраняем
 * `firstSeenAt` и статус, чтобы повторный приём не «воскрешал» закрытый
 * пользователем конфликт.
 */
export function inboxItemFromDetail(detail, { config, now = new Date().toISOString(), previous } = {}) {
  const id = typeof detail?.id === 'string' ? detail.id.trim() : ''
  if (id === '') return undefined
  const projectId = typeof detail?.projectId === 'string' ? detail.projectId : ''
  const entries = config?.projects ?? {}
  const pullOnly = projectId !== '' && isPullOnlyProject(entries[projectId])
  const item = {
    id,
    projectId,
    kind: conflictKindOf(detail),
    localTail: Math.max(0, Number(detail?.localTail ?? 0) || 0),
    remoteTail: Math.max(0, Number(detail?.remoteTail ?? 0) || 0),
    ownerDevice: typeof detail?.ownerDevice === 'string' ? detail.ownerDevice : '',
    ruleSource: typeof detail?.ruleSource === 'string' ? detail.ruleSource : '',
    message: sanitizeConflictMessage(detail?.message ?? ''),
    pullOnly,
    at: now,
    firstSeenAt: previous?.firstSeenAt ?? now,
    status: 'open',
    resolution: null,
    resolvedAt: null,
    resolutionNote: '',
    ...conflictExtrasOf(detail),
  }
  if (typeof detail?.forkExists === 'string' && detail.forkExists !== '') item.forkExists = detail.forkExists
  return item
}

/** Убрать из inbox старые закрытые записи и ограничить размер. */
export function pruneInbox(items, { now = Date.now() } = {}) {
  const list = Array.isArray(items) ? items : []
  const fresh = list.filter((item) => {
    if (item?.status !== 'resolved') return true
    const resolvedAt = Date.parse(String(item.resolvedAt ?? ''))
    if (!Number.isFinite(resolvedAt)) return false
    return now - resolvedAt <= RESOLVED_TTL_MS
  })
  if (fresh.length <= CONFLICTS_LIMIT) return fresh
  // Открытые важнее: сначала вытесняем самые старые закрытые.
  const open = fresh.filter(item => item?.status === 'open')
  const resolved = fresh.filter(item => item?.status !== 'open')
  const keepOpen = open.slice(-CONFLICTS_LIMIT)
  const room = Math.max(0, CONFLICTS_LIMIT - keepOpen.length)
  // slice(-0) возвращает весь массив: при room === 0 закрытые записи не
  // помещаются в лимит и должны быть отброшены.
  const keptResolved = room > 0 ? resolved.slice(-room) : []
  return [...keptResolved, ...keepOpen]
}

/**
 * Заполнить inbox после приёма из `summary.conflictDetails`.
 *
 * Вызывается после pull/auto-pull (в т.ч. для результата дочернего процесса).
 * Без конфликтов файл не создаётся и существующий не переписывается. Повторный
 * приём того же конфликта — идемпотентен: запись обновляется (длины/сообщение),
 * закрытый пользователем конфликт не открывается снова.
 *
 * @returns {{added:number, updated:number, open:number, total:number}}
 */
export async function ingestPullConflicts(home, summary, config, options = {}) {
  const details = Array.isArray(summary?.conflictDetails) ? summary.conflictDetails : []
  if (details.length === 0) {
    const existing = await readConflicts(home)
    return { added: 0, updated: 0, open: openConflicts(existing).length, total: existing.items.length }
  }
  const now = typeof options.now === 'string' ? options.now : new Date(options.now ?? Date.now()).toISOString()
  const inbox = await readConflicts(home)
  const byKey = new Map(inbox.items.map(item => [conflictKey(item), item]))
  let added = 0
  let updated = 0
  for (const detail of details) {
    const previous = byKey.get(conflictKey({ id: detail?.id, projectId: detail?.projectId }))
    const next = inboxItemFromDetail(detail, { config, now, previous })
    if (next === undefined) continue
    if (previous === undefined) {
      inbox.items.push(next)
      byKey.set(conflictKey(next), next)
      added += 1
      continue
    }
    // Конфликт уже закрыт: пользователь сделал выбор. Повторный приём не
    // должен снова показывать его в центре конфликтов (локальная версия может
    // расходиться с зеркалом вечно — resolution 'local'), поэтому запись не
    // трогаем вовсе: inbox не «шумит» на каждом приёме.
    if (previous.status === 'resolved') continue
    Object.assign(previous, next, { firstSeenAt: previous.firstSeenAt ?? next.firstSeenAt })
    updated += 1
  }
  const before = inbox.items.length
  inbox.items = pruneInbox(inbox.items, { now: Date.parse(now) || Date.now() })
  if (added === 0 && updated === 0 && inbox.items.length === before) {
    return { added: 0, updated: 0, open: openConflicts(inbox).length, total: inbox.items.length }
  }
  await writeConflicts(home, inbox)
  return { added, updated, open: openConflicts(inbox).length, total: inbox.items.length }
}

/** Найти запись inbox по id сессии и проекту. */
export function findConflict(inbox, { id, projectId } = {}) {
  const key = conflictKey({ id, projectId })
  const items = Array.isArray(inbox?.items) ? inbox.items : []
  return items.find(item => conflictKey(item) === key)
}

/**
 * Снимок inbox для `/state` и панели: открытые записи + счётчики.
 * `badgeIds` — id сессий, которым положен красный индикатор (pullOnly не
 * красит строку, но конфликт остаётся в списке с пометкой `pullOnly`).
 */
export function conflictsSnapshot(inbox, config, { limit = 50 } = {}) {
  const items = Array.isArray(inbox?.items) ? inbox.items : []
  const open = openConflicts(inbox)
  const resolved = items.filter(item => item?.status === 'resolved')
  const badgeIds = filterConflictsForBadge(open, config?.projects)
  const visible = open
    .slice()
    .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
    .slice(0, limit)
  return {
    open: open.length,
    resolved: resolved.length,
    total: items.length,
    badgeIds,
    items: visible.map(item => ({
      id: item.id,
      // Человеческое название сессии подставляется host-слоем из лога/зеркала;
      // в inbox его может не быть (создан старыми версиями).
      title: typeof item.title === 'string' ? item.title : '',
      projectId: item.projectId ?? '',
      kind: item.kind ?? 'divergence',
      message: item.message ?? '',
      ownerDevice: item.ownerDevice ?? '',
      pullOnly: item.pullOnly === true,
      at: item.at ?? null,
      localTail: Number(item.localTail ?? 0) || 0,
      remoteTail: Number(item.remoteTail ?? 0) || 0,
      forkExists: typeof item.forkExists === 'string' ? item.forkExists : '',
      ...conflictExtrasOf(item),
    })),
  }
}

/**
 * Обновить last-run после разрешения конфликта: бейдж строки строится по
 * открытым конфликтам inbox, а не по «сырому» числу прошлого приёма.
 */
export async function syncConflictBadge(home, config) {
  const inbox = await readConflicts(home)
  const open = openConflicts(inbox)
  const badgeIds = filterConflictsForBadge(open, config?.projects)
  const current = await readLastRun(home)
  if (current === null || current === undefined || typeof current !== 'object') {
    return { badgeIds, open: open.length }
  }
  // Детали в last-run тоже чистим: /sessions строит бейдж по conflictDetails,
  // когда они есть, и закрытый конфликт иначе продолжал бы красить строку.
  const details = open.map(item => ({
    id: item.id,
    projectId: item.projectId ?? '',
    kind: item.kind,
    ownerDevice: item.ownerDevice,
    ruleSource: item.ruleSource,
    message: item.message,
    localTail: item.localTail,
    remoteTail: item.remoteTail,
    forkExists: item.forkExists,
    ...conflictExtrasOf(item),
  }))
  const next = {
    ...current,
    conflictIds: badgeIds,
    conflictDetails: details,
    conflictsOpen: open.length,
  }
  try {
    await writeFile(join(home, 'dsh-sync', LAST_RUN_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    // last-run — вспомогательные данные
  }
  return { badgeIds, open: open.length }
}

/**
 * Проверить запрос на разрешение конфликта (без записи).
 * @returns {{ok:true, item:object} | {ok:false, code:string, message:string}}
 */
export function validateResolutionRequest(inbox, { id, projectId, resolution } = {}) {
  const sessionId = typeof id === 'string' ? id.trim() : ''
  if (sessionId === '') return { ok: false, code: 'bad-request', message: 'нужен id сессии конфликта' }
  const project = typeof projectId === 'string' ? projectId : ''
  const choice = typeof resolution === 'string' ? resolution.trim() : ''
  if (!CONFLICT_RESOLUTIONS.includes(choice)) {
    return { ok: false, code: 'bad-resolution', message: `неизвестное разрешение «${choice}»: допустимо ${CONFLICT_RESOLUTIONS.join(', ')}` }
  }
  const item = findConflict(inbox, { id: sessionId, projectId: project })
  if (item === undefined) {
    return { ok: false, code: 'not-found', message: `конфликт не найден: ${sessionId}${project === '' ? '' : ` (${project})`}` }
  }
  if (item.status !== 'open' && item.status !== 'resolved') {
    return { ok: false, code: 'bad-status', message: `неизвестный статус конфликта: ${String(item.status)}` }
  }
  return { ok: true, item }
}

/**
 * Закрыть конфликт выбранным разрешением. Идемпотентно: повторный вызов для
 * уже закрытого конфликта возвращает `alreadyResolved: true` и не меняет выбор.
 *
 * @returns {{ok:true, item:object, alreadyResolved:boolean} | {ok:false, code:string, message:string}}
 */
export async function markConflictResolved(home, { id, projectId, resolution, note = '', now = new Date().toISOString() } = {}) {
  const inbox = await readConflicts(home)
  const validated = validateResolutionRequest(inbox, { id, projectId, resolution })
  if (validated.ok !== true) return validated
  const item = validated.item
  if (item.status === 'resolved') {
    return { ok: true, item, alreadyResolved: true }
  }
  item.status = 'resolved'
  item.resolution = resolution
  item.resolvedAt = now
  item.resolutionNote = sanitizeConflictMessage(note)
  await writeConflicts(home, inbox)
  return { ok: true, item, alreadyResolved: false }
}

/** Вернуть свободный текст ошибки в запись, оставив её открытой. */
export async function noteConflictError(home, { id, projectId, message } = {}) {
  try {
    const inbox = await readConflicts(home)
    const item = findConflict(inbox, { id, projectId })
    if (item === undefined) return false
    item.lastError = sanitizeConflictMessage(message)
    item.lastErrorAt = new Date().toISOString()
    await writeConflicts(home, inbox)
    return true
  } catch {
    return false
  }
}
