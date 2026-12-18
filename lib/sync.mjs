/**
 * push/pull: перенос сессий между локальным стором и git-зеркалом.
 *
 * Модель слияния опирается на append-only природу лога: хвост после заголовка
 * у обеих сторон начинается с общих байт, поэтому «один хвост — префикс
 * другого» означает, что одна сторона просто дописала события. Полное
 * расхождение (обе дописали своё) не склеивается: удалённая версия
 * импортируется отдельной сессией, локальная остаётся нетронутой.
 */
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LOG_NAME, canonicalize, isLocked, listLocalSessions, listMirrorSessions, listMirrorSessionsCached, localSessionDir, mirrorLogPath, remapTo, sessionsOfProject, splitLog, withLazyLogBytes } from './store.mjs'
import { MAGIC, decodeSegment, decompressZstd, encodeSegment, isForkLog } from './format.mjs'
import { git } from './git.mjs'
import { createRemote } from './remote.mjs'
import { mergeDevice, readMeta, readMirrorFormat, writeMeta, writeProtocol } from './mirror-meta.mjs'
import { pullAttachments, pushAttachments } from './attachments.mjs'
import { markSynced, readLedger, writeLedger } from './ledger.mjs'
import { backfillLedgerProvenance, provenanceEntryOf, readProvenance, recordPushProvenance } from './provenance.mjs'
import {
  DELETED_AT_FILE,
  QUARANTINE_DAYS,
  QUARANTINE_DIR,
  RESTORED_RETENTION_DAYS,
  SESSION_SIDECAR_FILE,
  addTombstone,
  dropTombstone,
  isActiveTombstone,
  markExpired,
  markRestored,
  mergePendingManualTombstones,
  mergeMissingTombstones,
  pendingManualTombstones,
  snapshotActiveTombstones,
  snapshotTombstones,
  findMirrorQuarantine,
  quarantinePath,
  readTombstones,
  tombstoneKeyOf,
  tombstoneOf,
  writeTombstones,
} from './tombstones.mjs'
import { repairLog } from './repair.mjs'
import { projectionSnapshotFromLog, writeProjectionCacheAfterWrite } from './projection-cache.mjs'
import { appendSessionTitleEvent, makeForkTitle } from './fork-title.mjs'
import { appendLogTail, appendPlan, writeLogAtomic } from './append-write.mjs'
import { computeSessionIdentity, duplicateGroups, findDuplicateAmongLogs, writeCatalog } from './catalog.mjs'
import { createNeutralizer } from './neutralize.mjs'
import { appendJournal, pullProfile, pushProfile } from './profile.mjs'
import { pullWorkspace, pushWorkspace, restoreWorkspaceSessionIds, snapshotWorkspaceStore } from './workspace.mjs'
import { pushSessionMeta, reconcileSessionMetaBaselines } from './session-meta.mjs'
import { MODE_LOCAL, applyWorkspaceDefaults, canonicalSessionKey, idForms, isDeclaredLocalOnly, isLocalSession, normalizeSessionId, publishLocalOnly, readLocalOnly, readSessionModes, resolveGroupModes, sameSessionId, setSessionMode } from './session-modes.mjs'
import { orderParentsFirst, rootOf } from './session-groups.mjs'
// Хелперы, общие с планом «Проверить»: один экземпляр, чтобы план и действие
// не разъезжались (аудит 23, п. 6).
import { compareVersions, describeLogDivergence, groupsOf, headerOf, logRelation, mergeChildren, pullProjects, pushProjects, selectedProjects } from './plan-utils.mjs'
import {
  CHILDREN_REASON,
  ORPHAN_REASON,
  PRUNE_MAX_COUNT,
  PRUNE_MAX_RATIO,
  chooseCanonical,
  deletionGuardViolation,
  deletionReasonsOf,
  deletionRootOf,
  deletionsBlockedMessage,
  expandDeletionIds,
  logNewerThanTombstone,
  missingChildren,
  orphanChildren,
  planDeletions,
  quarantineLocalCopy,
  rankCandidates,
  supersededQuarantineDir,
} from './deletions.mjs'
import {
  LIMIT_RULE_HINT,
  OWNER_RULE_MESSAGE,
  PROTECTED_RULE_LABEL,
  RULES_PROFILE_RELATIVE,
  mergeRulesFromProfile,
  mergeSessionRules,
  normalizeRuleId,
  overLimitOf,
  readRulesProfile,
  readSessionRules,
  resolveRulesForSessions,
  ruleFields,
  rulesCounts,
  writeRulesProfile,
} from './session-rules.mjs'
import { readSyncState, writeSyncState } from './sync-state.mjs'
import { ACTIONABLE_SKIP_REASONS, actionableTotalOf, createSkipTracker, emptySkipCounts } from './skip-reasons.mjs'
import { deletionsConfig, isPullOnlyProject, projectEntries } from './config.mjs'
import { LOG_FORMAT } from './frames.mjs'
import { logHashOf, quarantineIncomingLog, readMirrorLogHash } from './verify.mjs'
import { BLANK_MAX_LOG_BYTES, isBlankSession, normalizeBlankQuarantineHours } from './blank.mjs'
import { ConflictResolveError } from './conflicts.mjs'
import { applyLedgerDeletions, ledgerDeletedPredicate, mergeLedgerIntoTombstones, readSyncLedger } from './ledger-sync.mjs'
import { readDeletionLedger } from './deletion-ledger.mjs'
import { applyPermanentDelete } from './permanent-delete.mjs'

function tailOf(bytes) {
  return splitLog(bytes).tail
}

/**
 * Окно «свежей» ручной метки: она ещё может быть не закоммичена в зеркало.
 * Совпадает с окном `pendingManualTombstones` (tombstones.mjs).
 */
const PENDING_MANUAL_WINDOW_MS = 15 * 60_000

// --- защита от массового удаления ------------------------------------------

/** Пороги массового удаления: общие для плана и подтверждённого действия. */
export { PRUNE_MAX_COUNT, PRUNE_MAX_RATIO } from './deletions.mjs'
/** Папка карантина и срок хранения — общие для движка и панели «Удалённые». */
export { QUARANTINE_DAYS, QUARANTINE_DIR }
/** Формат лога сессий, который умеет читать эта сборка плагина. */
export { LOG_FORMAT }
/** Сравнение версий — общее с планом; реэкспорт сохраняет публичный API. */
export { compareVersions }

/**
 * Версия DSH, в котором работает эта сборка плагина. Ищется в окружении
 * (DSH_SYNC_DSH_VERSION ставит host-часть дочернему процессу, DSH_VERSION —
 * сам DSH), затем в package.json из DSH_INSTALL_DIR (внутри app.asar читается
 * только в host-процессе Electron).
 */
export async function detectDshVersion() {
  const env = [process.env.DSH_SYNC_DSH_VERSION, process.env.DSH_VERSION].find(value => typeof value === 'string' && value.trim() !== '')
  if (env !== undefined) return env.trim()
  const dir = process.env.DSH_INSTALL_DIR
  if (typeof dir === 'string' && dir !== '') {
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
      if (typeof manifest?.version === 'string' && manifest.version !== '') return manifest.version
    } catch {
      // не удалось прочитать — версию не знаем
    }
  }
  return undefined
}

/**
 * Время сессии для сверки с меткой удаления.
 *
 * Заголовок лога даёт `createdAt` (момент создания) и, если есть, `updatedAt`;
 * для локального файла сюда же добавляется время последней записи (mtime) —
 * это и есть «когда сессию реально дописали». undefined — времени нет.
 */
export function sessionTimestamp(session) {
  const values = []
  const put = (value) => {
    const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
    if (Number.isFinite(ms)) values.push(ms)
  }
  put(session?.createdAt)
  put(session?.updatedAt)
  if (Number.isFinite(session?.mtimeMs)) values.push(session.mtimeMs)
  return values.length === 0 ? undefined : Math.max(...values)
}

/**
 * Время локальной сессии: заголовок плюс mtime файла лога.
 * @param session — сессия из listLocalSessions.
 */
async function localSessionTimestamp(session) {
  const headerTime = sessionTimestamp(session)
  if (typeof session?.path !== 'string' || session.path === '') return headerTime
  try {
    const fileTime = (await stat(session.path)).mtimeMs
    if (!Number.isFinite(fileTime)) return headerTime
    return headerTime === undefined ? fileTime : Math.max(headerTime, fileTime)
  } catch {
    return headerTime
  }
}

/**
 * Метка удаления сильнее копии, когда сессия не новее самой метки.
 *
 * Присутствие файла ничего не доказывает: устройство могло просто не успеть
 * применить чужую метку. Снимаем/обходим метку только если сессия реально
 * новее времени удаления. Причина `made-local` — обещание, что сессия живёт
 * только на этом устройстве: такую метку не снимаем никогда, иначе она
 * «воскресла» бы из зеркала.
 *
 * @param tombstone — запись из tombstones.sessions.
 * @param sessionTime — время сессии в мс (sessionTimestamp).
 */
/**
 * Метка удаления с учётом двух форм id: новые сессии хранятся без префикса
 * `session-`, старые метки/каталоги — с ним. Ищем обе формы.
 * @param {object} tombstones
 * @param {string} sessionId
 * @returns {object|undefined}
 */
export function tombstoneForSession(tombstones, sessionId) {
  return tombstoneOf(tombstones, sessionId)
}

/**
 * Существующий локальный каталог сессии: новые сессии лежат под raw-uuid,
 * legacy — под `session-<uuid>`. Поиск идёт по обеим формам, иначе удаление по
 * метке «не находит» локальную копию и она остаётся жить.
 */
function findLocalSessionDirAny(home, projectPath, sessionId) {
  if (typeof projectPath !== 'string' || projectPath === '') return undefined
  for (const form of idForms(sessionId)) {
    const dir = localSessionDir(home, projectPath, form)
    if (existsSync(dir)) return dir
  }
  return undefined
}

/** Канонический набор id: сравнения raw/prefixed без ложных промахов. */
function canonicalIdSet(ids) {
  const result = new Set()
  for (const id of ids ?? []) {
    const canonical = canonicalSessionKey(id)
    if (canonical !== '') result.add(canonical)
  }
  return result
}

/** Найти локальную сессию в карте id → сессия с учётом форм id. */
function localSessionOf(localById, sessionId) {
  if (!(localById instanceof Map)) return undefined
  if (localById.has(sessionId)) return localById.get(sessionId)
  for (const [id, session] of localById) {
    if (sameSessionId(id, sessionId)) return session
  }
  return undefined
}

/**
 * Шов rename для зеркального карантина: тесту нужен EACCES без реальной ФС.
 * Один на процесс — тесты обязаны вернуть настоящий rename в finally.
 */
let mirrorQuarantineRename = rename

/** @param {(from: string, to: string) => Promise<void>} fn */
export function __setMirrorQuarantineRenameForTest(fn) {
  mirrorQuarantineRename = typeof fn === 'function' ? fn : rename
}

/** Вернуть настоящий rename. */
export function __resetMirrorQuarantineRenameForTest() {
  mirrorQuarantineRename = rename
}

export function tombstoneBlocksSession(tombstone, sessionTime) {
  if (tombstone === undefined || tombstone === null || !isActiveTombstone(tombstone)) return false
  if (tombstone.reason === 'made-local') return true
  // Явное удаление владельцем не снимается «более новой» копией: иначе
  // восстановление из архива (sessions.rar) возвращало удалённые сессии.
  // Снять такую метку можно только явно: dsh-sync restore <id>.
  if (tombstone.reason === 'manual' && tombstone.by === 'owner') return true
  const markAt = Date.parse(String(tombstone.at ?? ''))
  if (!Number.isFinite(markAt)) return true
  if (!Number.isFinite(sessionTime)) return true
  // Метка хранит время с точностью до миллисекунды: сессия, созданная в ту же
  // миллисекунду, уже не «старее метки» (иначе повторное создание в том же
  // тике не сняло бы метку).
  return sessionTime < markAt
}

/** Можно ли снять метку: сессия новее метки и это не `made-local`. */
export function canDropTombstone(tombstone, sessionTime) {
  return tombstone !== undefined && tombstone !== null
    && isActiveTombstone(tombstone)
    && !tombstoneBlocksSession(tombstone, sessionTime)
}

/** Человекочитаемое сообщение о блокировке из-за более нового формата зеркала. */
function newerFormatMessage(mirrorFormat) {
  return `зеркало использует более новый формат логов (v${mirrorFormat}, поддерживается v${LOG_FORMAT}) — отправка заблокирована, обновите DSH`
}

function newerFormatGuardMessage(mirrorFormat) {
  return `зеркало в более новом формате (v${mirrorFormat}) — отправка пропущена, обновите DSH`
}

/**
 * Сводка заблокированной отправки: в зеркало более нового формата писать
 * нельзя, но панель должна увидеть причину и список удержанных сессий.
 */
async function blockedPushSummary({ home, config, project, mirrorFormat, sessions: provided }) {
  // Режимы читаем без материализации умолчаний: блокировка ничего не меняет.
  const sessionModes = await readSessionModes(home)
  const local = provided === undefined ? await listLocalSessions(home) : []
  const guarded = new Map()
  for (const [, entry] of pushProjects(config, project)) {
    const allSessions = provided ?? sessionsOfProject(local, entry.path)
    for (const session of allSessions) {
      if (isLocalSession(sessionModes, session.id)) continue
      guarded.set(session.id, { id: session.id, message: newerFormatGuardMessage(mirrorFormat) })
    }
  }
  const message = newerFormatMessage(mirrorFormat)
  // Причина пропуска одна — защита зеркала: формат новее. Панель не должна
  // показывать «отправлено 0» без объяснения.
  const skipTracker = createSkipTracker({ limit: 100 })
  for (const session of guarded.values()) skipTracker.note('guarded', session.id, '')
  const skipReasons = skipTracker.summary()
  return {
    ok: false,
    errorKind: 'format',
    format: mirrorFormat,
    supportedFormat: LOG_FORMAT,
    message,
    warning: message,
    projects: [],
    pushed: 0,
    removed: 0,
    skipped: 0,
    localSkipped: 0,
    localMirrorProtected: 0,
    sessions: 0,
    subagents: 0,
    childrenMissing: [],
    guarded: [...guarded.values()],
    skipReasons,
    skippedDetails: skipReasons.details,
    byProject: [],
    unsent: skipReasons.actionableTotal,
    considered: skipReasons.actionableTotal,
  }
}

/**
 * Вычистить из карантина записи старше QUARANTINE_DAYS. Возраст берётся из
 * `deleted-at.json`, который кладётся рядом при переносе: время файловой
 * системы ненадёжно (rename сохраняет старую дату, облако меняет её как хочет).
 *
 * Истёкшая пометка удаления остаётся действующей (чтобы старое устройство не
 * «воскресило» сессию), но получает reason=expired: восстановить её уже нельзя.
 *
 * @returns {Promise<string[]>} id сессий, чей карантин вычищен.
 */
async function purgeExpiredQuarantine(repoDir, projectId, tombstones) {
  const root = join(repoDir, 'sessions', projectId, QUARANTINE_DIR)
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const deadline = Date.now() - QUARANTINE_DAYS * 24 * 60 * 60_000
  const purged = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    let at
    try {
      at = Date.parse(JSON.parse(await readFile(join(dir, DELETED_AT_FILE), 'utf8')).at)
    } catch {
      at = Number.NaN // без отметки возраста не трогаем
    }
    if (Number.isFinite(at) && at < deadline) {
      await rm(dir, { recursive: true, force: true })
      let purgedId = entry.name
      for (const sessionId of Object.keys(tombstones?.sessions ?? {})) {
        if (encodeSegment(sessionId) !== entry.name) continue
        markExpired(tombstones, sessionId, { by: 'sync' })
        purgedId = sessionId
      }
      purged.push(purgedId)
    }
  }
  return purged
}

/**
 * Можно ли перезаписать зеркальный лог локальным. Возвращает причину отказа
 * или undefined, если запись безопасна. Локальный лог короче зеркального или
 * расходится с ним — писать нельзя: это потеряло бы события, которые зеркало
 * уже раздало другим устройствам.
 */
function guardPush(existing, canonical, id) {
  try {
    // Читаемость проверяем отдельно: сообщение о битом логе важнее общей
    // формулировки «логи разошлись», которую вернёт logRelation.
    tailOf(existing)
    tailOf(canonical)
  } catch (error) {
    return { id, message: `зеркальный лог не читается — не перезаписываем (${error instanceof Error ? error.message : String(error)})` }
  }
  // Семантика та же, что у плана: поток событий без seq и ссылок на seq.
  // Перезапись зеркала безопасна, если оно — префикс локального потока (или
  // совпадает по смыслу при другой нумерации/сжатии).
  const relation = logRelation(canonical, existing)
  if (relation === 'same' || relation === 'localAhead') return undefined
  if (relation === 'cloudAhead') {
    return { id, message: 'локальный лог короче зеркального — отправка пропущена (в зеркале больше событий)' }
  }
  return { id, message: 'логи разошлись — зеркало не перезаписываем, чтобы не потерять события' }
}

/**
 * Режимы с учётом объявлений «локальная навсегда» из зеркала. Возвращает
 * копию: домашние настройки (`session-modes.json`) не переписываются. Нужно
 * для прямого push/pull в обход host-подготовки (`prepareLocalOnlyState`):
 * объявление — обещание всем устройствам, даже если на этом режим не записан.
 */
function withLocalOnlyModes(modes, declarations) {
  const ids = Object.keys(declarations?.sessions ?? {})
    .map(normalizeSessionId)
    .filter(id => id !== '')
  if (ids.length === 0) return modes
  const sessions = { ...(modes?.sessions ?? {}) }
  for (const id of ids) sessions[id] = MODE_LOCAL
  return { ...(modes ?? {}), sessions }
}

/**
 * Найти уже существующий в проекте форк указанного источника. Форк — лог с
 * `parentSession` источника и БЕЗ `origin: 'subagent'`; id сравниваются в обеих
 * формах (raw/prefixed). Обычные копии/субагенты сюда не попадают.
 */
function findExistingFork(sessions, sourceId) {
  for (const session of sessions ?? []) {
    let header = session?.header
    if (header === undefined) {
      try {
        header = headerOf(session?.bytes)
      } catch {
        header = undefined
      }
    }
    if (header === null || typeof header !== 'object') continue
    if (header.origin === 'subagent') continue
    const parent = typeof header.parentSession === 'string' ? header.parentSession.trim() : ''
    if (parent === '') continue
    if (sameSessionId(parent, sourceId)) return session
  }
  return undefined
}

/**
 * Отрезать недописанный хвост: DSH может дописывать сессию в момент чтения, и
 * незавершённый кадр нельзя отправлять другим устройствам — иначе они получат
 * обрезанную историю.
 */
export function sanitizeLog(bytes) {
  const { frameEnd, plain } = splitLog(bytes)
  const tail = bytes.subarray(frameEnd)
  if (tail.length === 0) return { bytes, dropped: 0 }

  if (plain) {
    const lastNewline = tail.lastIndexOf(0x0a)
    if (lastNewline === -1) return { bytes: bytes.subarray(0, frameEnd), dropped: tail.length }
    if (lastNewline === tail.length - 1) return { bytes, dropped: 0 }
    return { bytes: bytes.subarray(0, frameEnd + lastNewline + 1), dropped: tail.length - lastNewline - 1 }
  }

  let lastStart = -1
  for (let i = tail.length - 4; i >= 0; i--) {
    if (tail[i] === 0x28 && tail[i + 1] === 0xb5 && tail[i + 2] === 0x2f && tail[i + 3] === 0xfd) {
      lastStart = i
      break
    }
  }
  if (lastStart < 0) return { bytes, dropped: 0 }

  let complete = false
  try {
    complete = decompressZstd(tail.subarray(lastStart), 8 * 1024 * 1024).length > 0
  } catch {
    complete = false
  }
  if (complete) return { bytes, dropped: 0 }
  return { bytes: bytes.subarray(0, frameEnd + lastStart), dropped: tail.length - lastStart }
}

/**
 * Совпадает ли лог по смыслу: заголовок (без учёта порядка ключей) и хвост.
 * Байты заголовка сравнивать нельзя: разные сборки Node сжимают один и тот же
 * JSON в разные zstd-кадры, и тогда каждый push создавал бы пустой коммит.
 */
function sameLog(a, b) {
  let left
  let right
  try {
    left = splitLog(a)
    right = splitLog(b)
  } catch {
    return false
  }
  if (!left.tail.equals(right.tail)) return false
  const normalize = (header) => JSON.stringify(Object.fromEntries(Object.keys(header).sort().map(key => [key, header[key]])))
  return normalize(left.header) === normalize(right.header)
}

function isPrefix(prefix, whole) {
  return whole.length >= prefix.length && whole.subarray(0, prefix.length).equals(prefix)
}

// `relationOf` (отношение хвостов) переехал в plan-utils.mjs: план и push
// считают его одной функцией.

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

async function dropCache(home, sessionId) {
  const file = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  if (existsSync(file)) await rm(file, { force: true })
}

/** Сколько места осталось на диске, где лежит путь (undefined — не проверить). */
async function freeBytesAt(path) {
  try {
    const info = await statfs(path)
    return Number(info.bavail) * Number(info.bsize)
  } catch {
    return undefined
  }
}

/** Суммарный размер каталогов бэкапов и список stamp-каталогов (старые первыми). */
async function backupsUsage(root) {
  const dirs = []
  let total = 0
  let entries = []
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return { dirs, total } }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    let bytes = 0
    const walk = async (current) => {
      let entries = []
      try { entries = await readdir(current, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) await walk(path)
        else { try { bytes += (await stat(path)).size } catch {} }
      }
    }
    await walk(dir)
    dirs.push({ name: entry.name, dir, bytes })
    total += bytes
  }
  dirs.sort((left, right) => left.name.localeCompare(right.name))
  return { dirs, total }
}

/** Удалить самые старые бэкапы, пока общий размер не станет меньше предела. */
async function rotateBackups(root, capBytes) {
  if (!Number.isFinite(capBytes) || capBytes <= 0) return 0
  const { dirs, total } = await backupsUsage(root)
  if (total <= capBytes) return 0
  let remaining = total
  let removed = 0
  for (const item of dirs) {
    if (remaining <= capBytes) break
    try { await rm(item.dir, { recursive: true, force: true }); remaining -= item.bytes; removed += 1 } catch {}
  }
  return removed
}

/** Предел бэкапов: конфиг gc.maxBackupGb (по умолчанию 5 ГБ). */
function backupCapBytes(config) {
  const raw = Number(config?.gc?.maxBackupGb)
  const gb = Number.isFinite(raw) && raw > 0 ? raw : 5
  return gb * 1024 ** 3
}

/** Минимум свободного места, чтобы вообще делать бэкап: gc.minFreeGb (по умолчанию 1 ГБ). */
function minFreeBytes(config) {
  const raw = Number(config?.gc?.minFreeGb)
  const gb = Number.isFinite(raw) && raw >= 0 ? raw : 1
  return gb * 1024 ** 3
}

async function backupLog(home, projectId, sessionId, bytes, config) {
  const root = join(home, 'dsh-sync', 'backups')
  const free = await freeBytesAt(root)
  if (free !== undefined && free < minFreeBytes(config)) return undefined
  await rotateBackups(root, backupCapBytes(config))
  const dir = join(root, stamp())
  const target = join(dir, projectId, `${sessionId}.zstd`)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, bytes)
  return target
}

// --- кросс-зеркальный выбор копии при импорте (инцидент 01.12) -------------
//
// 01.12 pull с pullOnly-алиасом импортировал из второго зеркала старую
// копию-префикс (41,06 МБ вместо 48,65 МБ). Локального файла тогда не было, и
// импорт брал единственную копию из текущего проекта. Теперь, если тот же
// session id лежит в нескольких проектах зеркала, принимается самая полная
// копия (больше событий и декодированных байт, при равенстве — свежее время).

/**
 * Полнота хвоста zstd-лога: сколько событий и байт после декомпрессии.
 * Один кадр — одно событие; недописанный последний кадр событием не считается.
 */
function zstdTailCompleteness(tail) {
  let events = 0
  let bytes = 0
  let offset = 0
  while (offset < tail.length) {
    let end = tail.indexOf(MAGIC, offset + MAGIC.length)
    if (end < 0) end = tail.length
    let decoded
    for (;;) {
      if (end <= offset) return { events, bytes }
      try {
        decoded = decompressZstd(tail.subarray(offset, end), 8 * 1024 * 1024)
        break
      } catch {
        // Ложное магическое число внутри данных или обрезанный хвост: ищем
        // следующую границу, последняя попытка — до конца файла.
        if (end >= tail.length) return { events, bytes }
        end = tail.indexOf(MAGIC, end + MAGIC.length)
        if (end < 0) end = tail.length
      }
    }
    events += 1
    bytes += decoded.length
    offset = end
  }
  return { events, bytes }
}

/**
 * Полнота лога для выбора копии: число событий и размер декодированного хвоста.
 * Заголовок не считается: при импорте он всё равно remap'ится на локальный путь.
 * Хвост append-only, поэтому у более полной копии событий и байт больше.
 * `header.events` — запасной счётчик, если кадры не читаются (старый лог).
 *
 * @returns {{events: number, bytes: number, readable: boolean}}
 */
export function logCompleteness(bytes) {
  const empty = { events: 0, bytes: 0, readable: false }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return empty
  let parsed
  try {
    parsed = splitLog(bytes)
  } catch {
    return empty
  }
  if (parsed.plain === true) {
    const lines = parsed.tail.toString('utf8').split('\n').filter(line => line.trim() !== '')
    return { events: lines.length, bytes: parsed.tail.length, readable: true }
  }
  const stats = zstdTailCompleteness(parsed.tail)
  const headerEvents = Number(parsed.header?.events)
  const fallback = Number.isFinite(headerEvents) && headerEvents > 0 ? headerEvents : 0
  return { events: stats.events > 0 ? stats.events : fallback, bytes: stats.bytes, readable: true }
}

/**
 * Отсортировать копии одного лога от самой полной к менее полным.
 *
 * Критерии (больше — полнее): событий, декодированных байт, время копии
 * (`time`/`mtimeMs`). Полное равенство оставляет текущую копию: она передана
 * первой, а сортировка стабильная.
 *
 * @param {Array<{projectId?: string, bytes: Buffer, size?: number, time?: number}>} candidates
 * @returns {Array<{candidate: object, score: {events: number, bytes: number, readable: boolean}}>}
 */
export function rankLogCopies(candidates) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter(candidate => candidate !== null && typeof candidate === 'object' && Buffer.isBuffer(candidate.bytes))
    .map((candidate, index) => ({ candidate, index, score: logCompleteness(candidate.bytes) }))
  list.sort((left, right) => {
    if (left.score.events !== right.score.events) return right.score.events - left.score.events
    if (left.score.bytes !== right.score.bytes) return right.score.bytes - left.score.bytes
    const leftTime = Number(left.candidate.time ?? left.candidate.mtimeMs) || 0
    const rightTime = Number(right.candidate.time ?? right.candidate.mtimeMs) || 0
    if (leftTime !== rightTime) return rightTime - leftTime
    return left.index - right.index
  })
  return list
}

/** Совпадают ли хвосты двух логов (содержимое сессии, без заголовка). */
function sameTail(a, b) {
  try {
    return tailOf(a).equals(tailOf(b))
  } catch {
    return false
  }
}

/**
 * Выбрать копию для импорта среди нескольких зеркальных проектов.
 *
 * Текущая копия (`projectId`) — всегда участник выбора: её байты импорт и так
 * читает. Чужие копии того же id подтягиваются через `lookupProject` (индекс
 * «другие зеркала» строится один раз за приём). Заголовок выбранной копии всё
 * равно remap'ится на локальный путь текущего entry.
 *
 * @returns {Promise<{projectId: string, bytes: Buffer, size: number, events: number, switched: boolean}>}
 */
async function resolveImportCopy({ projectId, remoteSession, otherProjectIds, lookupProject }) {
  const current = {
    projectId,
    bytes: remoteSession.bytes,
    size: remoteSession.size,
    time: Number(remoteSession.mtimeMs) || 0,
  }
  if (typeof lookupProject !== 'function' || !Array.isArray(otherProjectIds)) {
    return { ...current, events: 0, switched: false }
  }
  const candidates = [current]
  for (const otherId of otherProjectIds) {
    if (otherId === projectId) continue
    // eslint-disable-next-line no-await-in-loop -- зеркальных проектов единицы
    const sessions = await lookupProject(otherId)
    const match = sessions?.get?.(remoteSession.id)
    if (match === undefined) continue
    candidates.push({
      projectId: otherId,
      bytes: match.bytes,
      size: match.size,
      time: Number(match.mtimeMs) || 0,
    })
  }
  // Копий того же id в других зеркалах нет — это обычный импорт: не разбираем
  // лог ради метрики, лишняя работа на каждом импорте ни к чему.
  if (candidates.length === 1) {
    return { ...current, events: 0, switched: false }
  }
  const ranked = rankLogCopies(candidates)
  const best = ranked[0]
  if (best === undefined) {
    return { ...current, events: 0, switched: false }
  }
  // Копия с тем же хвостом — та же сессия, только заголовок проекта другой:
  // импортировать её «из чужого зеркала» незачем, берём текущую.
  const switched = best.candidate.projectId !== projectId && !sameTail(best.candidate.bytes, current.bytes)
  if (!switched) {
    const own = ranked.find(item => item.candidate === current)
    return { ...current, events: own?.score.events ?? 0, switched: false }
  }
  return {
    projectId: best.candidate.projectId,
    bytes: best.candidate.bytes,
    size: best.candidate.size ?? best.candidate.bytes.length,
    events: best.score.events,
    switched: true,
  }
}

// --- группы «родитель + субагенты» -----------------------------------------

/**
 * Связи в зеркале проекта. Читаются один раз за прогон: по ним видно, каких
 * субагентов нет локально (их нельзя удалять) и кто уйдёт вместе с родителем.
 */
async function mirrorGroups(repoDir, projectId) {
  if (!existsSync(join(repoDir, 'sessions', projectId))) {
    return { parentById: new Map(), childrenByParent: new Map(), sessions: [] }
  }
  const sessions = await listMirrorSessions(repoDir, projectId)
  return { ...groupsOf(sessions), sessions }
}

// --- удаление «везде»: каскад группы и повторное применение меток -----------

/** Сгруппировать id по корню группы: сколько групп и кто в них. */
function groupRoots(parentById, ids) {
  const roots = new Map()
  for (const id of ids ?? []) {
    const root = rootOf(parentById, id)
    const members = roots.get(root) ?? []
    if (!members.includes(id)) members.push(id)
    roots.set(root, members)
  }
  return roots
}

/**
 * Активные метки удаления, которые применяются на этом устройстве.
 *
 * `made-local` — обещание, что сессия живёт только здесь: по такой метке
 * локальные данные не удаляются, и она никогда не снимается.
 */
function activeDeletionMarks(tombstones, skipSessionId = () => false) {
  const marks = new Map()
  for (const [sessionId, mark] of Object.entries(tombstones?.sessions ?? {})) {
    if (!isActiveTombstone(mark)) continue
    if (mark.reason === 'made-local') continue
    if (skipSessionId(sessionId)) continue
    // Ключ — нормализованный id: связи групп и сессии приходят в реальной форме
    // (raw у новых), а метки могли писаться в любой. Иначе метка «не находит»
    // свою копию и удаление не доезжает.
    const key = normalizeSessionId(sessionId)
    if (key === '' || marks.has(key)) continue
    marks.set(key, mark)
  }
  return marks
}

/**
 * Каскад удаления по группе: ребёнок наследует метку ближайшего удалённого
 * предка. Без этого старая метка только родителя оставляла бы детей сиротами.
 *
 * @returns {Map<string, string>} ребёнок → id предка, по чьей метке он удаляется
 */
function groupDeletionCascade(childrenByParent, marks, skip = () => false) {
  const owners = new Map()
  const claimed = new Set(marks.keys())
  const queue = [...marks.keys()]
  // Связи приходят в реальной форме (raw): приводим к канону, чтобы очередь
  // меток находила детей того же id.
  const childrenCanon = new Map()
  for (const [parent, list] of childrenByParent ?? []) {
    const parentKey = normalizeSessionId(parent)
    if (parentKey === '') continue
    const children = childrenCanon.get(parentKey) ?? []
    for (const child of list ?? []) {
      const childKey = normalizeSessionId(child)
      if (childKey !== '' && !children.includes(childKey)) children.push(childKey)
    }
    childrenCanon.set(parentKey, children)
  }
  while (queue.length > 0) {
    const parentId = queue.shift()
    const owner = marks.has(parentId) ? parentId : owners.get(parentId)
    for (const childId of childrenCanon.get(parentId) ?? []) {
      if (claimed.has(childId) || skip(childId)) continue
      claimed.add(childId)
      owners.set(childId, owner)
      queue.push(childId)
    }
  }
  return owners
}

/** Дописать сообщение в warning сводки, не теряя прежние. */
function addWarning(summary, message) {
  if (typeof message !== 'string' || message === '') return
  summary.warning = summary.warning === undefined ? message : `${summary.warning}; ${message}`
}

/**
 * Слить в сводку неудачные переносы локальных копий в карантин.
 *
 * Такая сессия НЕ удалена: копия осталась на месте, метка удаления осталась, а
 * следующий проход попробует снова. Считать её удалённой нельзя — панель и
 * журнал показывают правду, а не «всё прошло».
 *
 * @returns сколько неудач добавлено.
 */
function mergeQuarantineFailures(summary, applied) {
  const failed = Array.isArray(applied?.quarantineFailed) ? applied.quarantineFailed : []
  if (failed.length === 0) return 0
  summary.quarantineFailed = (summary.quarantineFailed ?? 0) + failed.length
  summary.quarantineFailedIds = [
    ...new Set([...(summary.quarantineFailedIds ?? []), ...failed.map(item => item.id)]),
  ].slice(0, 100)
  summary.quarantineFailedDetails = [...(summary.quarantineFailedDetails ?? []), ...failed].slice(0, 100)
  addWarning(
    summary,
    `не удалось перенести в карантин: ${failed.length} (копии оставлены на месте, повтор при следующей синхронизации)`,
  )
  return failed.length
}

/**
 * Слить сведения о заблокированном автоудалении (по проектам) в одно поле
 * сводки: панель и last-run видят и общий счётчик, и причину.
 */
function mergeDeletionsBlocked(accumulated, blocked, projectId) {
  const next = accumulated ?? {
    count: 0,
    ids: [],
    reason: blocked.reason,
    reasons: [],
    projects: [],
  }
  next.count += Number(blocked.count) || 0
  next.ids = [...new Set([...next.ids, ...(blocked.ids ?? [])])].slice(0, 100)
  if (!next.reasons.includes(blocked.reason)) next.reasons.push(blocked.reason)
  if (next.reason !== blocked.reason) next.reason = next.reasons.length === 1 ? next.reasons[0] : 'mixed'
  next.projects.push({
    id: projectId,
    count: Number(blocked.count) || 0,
    reason: blocked.reason,
    details: blocked.details,
  })
  // Подробности оставляем и на верхнем уровне (по первой/самой большой пачке):
  // панель показывает лимиты, не разбирая projects.
  next.details ??= blocked.details
  next.message = deletionsBlockedMessage(next.count)
  return next
}

/** Слить pendingDeletions по проектам: сколько ждёт подтверждения и почему. */
function mergePendingDeletions(accumulated, pending) {
  if (pending === undefined) return accumulated
  const next = accumulated ?? { count: 0, ids: [], reasons: [] }
  next.count += Number(pending.count) || 0
  next.ids = [...new Set([...next.ids, ...(pending.ids ?? [])])].slice(0, 100)
  next.reasons = [...new Set([...next.reasons, ...(pending.reasons ?? [])])].sort()
  return next
}

// --- правила сессий: поля сводки для UI -------------------------------------

/** Пустая сводка правил: одинаковая форма у push и pull. */
function emptyRuleSummary() {
  return {
    count: 0,
    protected: 0,
    ownerBlocked: 0,
    overLimit: 0,
    localSkipped: 0,
    autoLocal: 0,
    forbidFork: 0,
    notified: 0,
    // P1-2C: сколько владельцев назначено автоназначением в этом/последнем
    // запуске (host-часть дописывает поле в last-run после миграции).
    ownerAssigned: 0,
    protectedIds: [],
    ownerBlockedIds: [],
    overLimitIds: [],
    localSkippedIds: [],
    autoLocalIds: [],
    forbidForkIds: [],
    foreignAppendIds: [],
    notifications: [],
    skipped: [],
    sources: { session: 0, parent: 0, match: 0, default: 0 },
    ownerMessage: OWNER_RULE_MESSAGE,
    ownerBlockedCode: 'rule-owner',
    localSkipCode: 'rule-local',
    protectedMessage: PROTECTED_RULE_LABEL,
    limitHint: LIMIT_RULE_HINT,
  }
}

/** Добавить id в список без дублей и с ограничением длины. */
function pushUnique(list, value, limit = 100) {
  if (typeof value !== 'string' || value === '') return
  if (list.includes(value) || list.length >= limit) return
  list.push(value)
}

/** Добавить короткое сообщение правила (для подсказки в панели). */
function pushRuleMessage(bucket, message, limit = 20) {
  if (typeof message !== 'string' || message === '') return
  if (bucket.notifications.length >= limit || bucket.notifications.includes(message)) return
  bucket.notifications.push(message)
}

/**
 * Записать поля правила в сводку (protected/ownerBlocked/overLimit/ruleSource)
 * и вернуть их. В отчёт попадают только сессии с осмысленным правилом: без
 * правила поля не нужны и не раздувают summary.
 */
function noteRuleField(summary, rule, { bytes, deviceId } = {}) {
  if (rule === undefined || rule === null) return undefined
  const field = ruleFields(rule, { bytes, deviceId })
  if (field.ruleSource === 'default' && !field.overLimit && !field.ownerBlocked) return field
  const bucket = summary.rules
  bucket.count += 1
  bucket.sources[field.ruleSource] = (bucket.sources[field.ruleSource] ?? 0) + 1
  if (field.protected) bucket.protected += 1
  if (field.ownerBlocked) {
    bucket.ownerBlocked += 1
    pushUnique(bucket.ownerBlockedIds, field.id)
  }
  if (field.overLimit) {
    bucket.overLimit += 1
    pushUnique(bucket.overLimitIds, field.id)
    pushRuleMessage(bucket, field.message)
  }
  if (field.forbidFork) {
    bucket.forbidFork += 1
    pushUnique(bucket.forbidForkIds, field.id)
  }
  summary.ruleFields.push(field)
  return field
}

/** Отметить защиту правилом в плане удаления (строка «защищена правилом»). */
function noteProtectedRules(summary, rows) {
  const list = Array.isArray(rows) ? rows : []
  if (list.length === 0) return
  summary.rules.protected += list.length
  for (const row of list) pushUnique(summary.rules.protectedIds, row.id)
}

/**
 * Применить активные метки к локальным копиям: каждая сессия уходит в
 * отдельный каталог локального архива `dsh-sync/deleted/<stamp>/<id>/`.
 *
 * Это и есть повторное применение метки после приёма или сброса домашнего
 * каталога: иначе «воскресшая» копия жила бы до ручной чистки. Группа
 * удаляется целиком: метка родителя уносит и субагентов.
 *
 * Предохранители M7 (инцидент 25.11):
 *   - лог новее метки больше чем на минуту — сессию (и её группу) не удаляем, а
 *     метку помечаем reason=restored, чтобы повторный проход не пытался снова;
 *   - больше maxAutoRemove независимых удалений, метка старше
 *     maxTombstoneAgeDays или autoApply=false — не удаляем ничего, отдаём
 *     deletionsBlocked для сводки и last-run (удаление — только «Применить
 *     удаления»).
 *
 * @returns {{ deleted: number, deletedIds: string[], deletedDetails: object[],
 *   childrenDeleted: number, childrenDeletedIds: string[],
 *   groupsDeleted: number, roots: string[], reasons: string[], by: string[],
 *   revivedIds: string[], revivedDetails: object[],
 *   restoredMarks: Map<string, object>, tombstonesChanged: boolean,
 *   deletionsBlocked?: object, pendingDeletions?: {count: number, ids: string[], reasons: string[]} }}
 */
async function applyLocalTombstones({
  home,
  config,
  projectPath,
  groups,
  localModes,
  tombstones,
  now = Date.now(),
  dryRun = false,
  // «Применить удаления»: подтверждение обходит массовый предохранитель, но не
  // «воскрешение», не restored и не локальные режимы.
  bypassGuard = false,
  // Ограничить проход конкретными id (подтверждённое удаление по запросу).
  onlyIds = undefined,
  // Удалять только сессии со своей меткой: унаследованный каскад группы в
  // подтверждённом проходе оставляем плану зеркала (как было до M7).
  ownMarksOnly = false,
}) {
  const result = {
    deleted: 0,
    deletedIds: [],
    deletedDetails: [],
    childrenDeleted: 0,
    childrenDeletedIds: [],
    groupsDeleted: 0,
    roots: [],
    reasons: [],
    by: [],
    quarantineDirs: [],
    // Сессии, которые не удалось перенести в карантин (rename не прошёл даже
    // после повторов): копии оставлены на месте, метка осталась — повтор при
    // следующем проходе. Безвозвратного удаления при сбое rename больше нет.
    quarantineFailed: [],
    quarantineFailedIds: [],
    // «Воскрешение»: сессии, чей лог новее метки (восстановили или продолжили).
    revivedIds: [],
    revivedDetails: [],
    // Метки, которые в этом проходе стали restored: pull запишет их после
    // fetch+reset, иначе сброс дерева зеркала стёр бы защиту.
    restoredMarks: new Map(),
    tombstonesChanged: false,
    deletionsBlocked: undefined,
    pendingDeletions: undefined,
  }
  const skip = sessionId => localModes?.localIds?.has(normalizeSessionId(sessionId)) === true
  const marks = activeDeletionMarks(tombstones, skip)
  if (marks.size === 0) return result
  const owners = groupDeletionCascade(groups?.childrenByParent, marks, skip)
  const onlyCanon = onlyIds === undefined ? undefined : canonicalIdSet(onlyIds)

  // 1. Собрать кандидатов: у кого реально есть локальная копия. Для каждой
  //    сессии запоминаем метку-корень операции (группа — одна операция).
  const plans = []
  const candidates = new Set()
  const rootBySession = new Map()
  for (const sessionId of [...marks.keys(), ...owners.keys()]) {
    if (skip(sessionId)) continue
    const hasOwnMark = marks.has(sessionId)
    const ownerId = hasOwnMark ? sessionId : owners.get(sessionId)
    const mark = marks.get(ownerId)
    if (mark === undefined) continue
    // Локальная копия может лежать в другой форме id (raw/prefixed).
    const dir = findLocalSessionDirAny(home, projectPath, sessionId)
    if (dir === undefined) continue
    if (onlyCanon !== undefined) {
      // Подтверждённый запрос по id: берём только его группу, чужие метки не трогаем.
      const requested = onlyCanon.has(canonicalSessionKey(sessionId))
        || onlyCanon.has(canonicalSessionKey(ownerId))
        || onlyCanon.has(canonicalSessionKey(deletionRootOf(marks, ownerId)))
      if (!requested) continue
    }
    let mtimeMs
    try {
      mtimeMs = (await stat(join(dir, LOG_NAME))).mtimeMs
    } catch {
      // Лог не прочитался как файл: время неизвестно, защита не сработает.
    }
    const root = deletionRootOf(marks, ownerId)
    candidates.add(sessionId)
    rootBySession.set(sessionId, root)
    plans.push({ sessionId, mark, ownerId, hasOwnMark, childTombstone: !hasOwnMark || (typeof mark.parent === 'string' && mark.parent !== ''), dir, mtimeMs, root })
  }
  if (plans.length === 0) return result

  // 2. «Воскрешение»: лог новее метки — это восстановленная/продолженная сессия.
  //    Защищаем всю операцию целиком: иначе метка родителя удалила бы группу, из
  //    которой вернули только одного ребёнка. По умолчанию выключено: mtime не
  //    доказывает продолжение (копирование/распаковка меняет mtime) и молча
  //    отменяло бы удаление. Возврат — только явной кнопкой restore.
  const autoRestore = config?.deletions?.autoRestore === true
  const revivedRoots = new Set()
  for (const plan of plans) {
    if (!autoRestore) break
    if (!logNewerThanTombstone(marks.get(plan.root), plan.mtimeMs)) continue
    revivedRoots.add(plan.root)
    result.revivedIds.push(plan.sessionId)
    result.revivedDetails.push({
      id: plan.sessionId,
      root: plan.root,
      reason: typeof plan.mark.reason === 'string' ? plan.mark.reason : 'manual',
      markAt: typeof plan.mark.at === 'string' ? plan.mark.at : '',
      logMtime: new Date(plan.mtimeMs).toISOString(),
    })
  }
  if (revivedRoots.size > 0 && !dryRun) {
    for (const rootId of revivedRoots) {
      const entry = tombstoneOf(tombstones, rootId)
      if (entry === undefined || !isActiveTombstone(entry)) continue
      markRestored(tombstones, rootId, { by: 'sync', at: now, device: config.deviceId })
      const key = tombstoneKeyOf(tombstones, rootId)
      if (key !== undefined) result.restoredMarks.set(key, { ...tombstones.sessions[key] })
      result.tombstonesChanged = true
    }
  }
  result.revivedIds = [...new Set(result.revivedIds)].slice(0, 100)

  // 3. Массовый предохранитель: считается по независимым операциям удаления.
  //    Подтверждённое удаление (bypassGuard) его обходит — это и есть ручное
  //    подтверждение «Применить удаления». «Воскрешение» выше обходится нельзя.
  const autoCandidates = [...candidates].filter((sessionId) => {
    if (revivedRoots.has(rootBySession.get(sessionId))) return false
    if (ownMarksOnly !== true) return true
    return plans.find(plan => plan.sessionId === sessionId)?.hasOwnMark === true
  })
  if (autoCandidates.length > 0 && bypassGuard !== true) {
    const violation = deletionGuardViolation({
      candidates: autoCandidates,
      rootBySession,
      marks,
      settings: deletionsConfig(config),
      now,
    })
    if (violation !== undefined) {
      result.deletionsBlocked = { ...violation, details: { ...violation.details, projectPath } }
      result.pendingDeletions = {
        count: autoCandidates.length,
        ids: [...autoCandidates].sort().slice(0, 100),
        reasons: deletionReasonsOf(autoCandidates, marks),
      }
      // Ничего не удаляем: ни одну метку из пачки, даже «свежую».
      return result
    }
  }

  // 4. Удаление разрешено: переносим в локальный архив только не-восставших.
  const roots = new Set()
  for (const plan of plans) {
    const { sessionId, mark, childTombstone, dir } = plan
    if (revivedRoots.has(plan.root)) continue
    if (ownMarksOnly === true && plan.hasOwnMark !== true) continue
    const reason = childTombstone
      ? CHILDREN_REASON
      : (typeof mark.reason === 'string' && mark.reason !== '' ? mark.reason : 'manual')
    const parent = childTombstone ? (owners.get(sessionId) ?? mark.parent ?? '') : ''
    const moved = await quarantineLocalCopy({
      home,
      sessionDir: dir,
      sessionId,
      reason,
      parent,
      by: typeof mark.by === 'string' && mark.by !== '' ? mark.by : 'sync',
      deviceId: config.deviceId,
      now,
      dryRun,
    })
    // Сбой rename — не удаление: копия осталась, метка осталась, повторим.
    // Считать такую сессию удалённой нельзя: панель и журнал должны видеть
    // правду, а следующий проход попробует снова.
    if (moved.quarantined !== true && dryRun !== true) {
      result.quarantineFailed.push({
        id: sessionId,
        reason,
        code: typeof moved.code === 'string' ? moved.code : 'rename-failed',
        message: typeof moved.message === 'string' ? moved.message : 'не удалось перенести сессию в карантин',
      })
      result.quarantineFailedIds.push(sessionId)
      continue
    }
    result.deleted += 1
    result.deletedIds.push(sessionId)
    roots.add(rootOf(groups?.parentById, sessionId))
    if (moved.quarantined === true) result.quarantineDirs.push(moved.dir)
    if (childTombstone) {
      result.childrenDeleted += 1
      result.childrenDeletedIds.push(sessionId)
    }
    if (typeof mark.by === 'string' && mark.by !== '') result.by.push(mark.by)
    result.reasons.push(reason)
    result.deletedDetails.push({
      id: sessionId,
      reason,
      by: mark.by,
      ...(childTombstone ? { parent, inherited: !plan.hasOwnMark } : {}),
    })
  }
  result.groupsDeleted = roots.size
  result.roots = [...roots]
  result.childrenDeletedIds = result.childrenDeletedIds.slice(0, 100)
  result.quarantineFailedIds = result.quarantineFailedIds.slice(0, 100)
  result.reasons = [...new Set(result.reasons)]
  result.by = [...new Set(result.by)]
  return result
}

/**
 * Записать метки reason=restored после приёма/повторного применения.
 *
 * Пишем отдельным проходом ПОСЛЕ fetch+reset (в pull он сбрасывает дерево
 * зеркала): иначе защита от повторного автоудаления терялась бы сразу же.
 * Уже неактивную метку не трогаем, отсутствующую — создаём: запись остаётся
 * историей до ближайшей отправки, которая вычищает снятые метки.
 *
 * @param restored карта id метки-корня → запись (как после markRestored).
 * @returns {{ written: number, error?: string, backup?: string }} сколько меток
 *   записано; `error` — запись не удалась (вызывающий обязан показать warning:
 *   молча терять метки нельзя).
 */
async function persistRestoredMarks({ config, restored, now = Date.now() }) {
  if (!(restored instanceof Map) || restored.size === 0) return { written: 0 }
  let data
  try {
    data = await readTombstones(config.repoDir)
  } catch (error) {
    return { written: 0, error: error instanceof Error ? error.message : String(error) }
  }
  if (data.unreadable === true) return { written: 0, error: data.error ?? 'tombstones.json не читается' }
  let written = 0
  for (const sessionId of restored.keys()) {
    // Метка могла быть записана в другой форме id — ищем по обеим.
    const key = tombstoneKeyOf(data, sessionId)
    const entry = key === undefined ? undefined : data.sessions[key]
    if (entry !== undefined && !isActiveTombstone(entry)) continue
    if (entry !== undefined) {
      markRestored(data, sessionId, { by: 'sync', at: now, device: config.deviceId })
    } else {
      // Новую метку пишем в реальной форме id (raw у новых сессий).
      const idForm = canonicalSessionKey(sessionId) || normalizeSessionId(sessionId)
      addTombstone(data, idForm, config.deviceId, { reason: 'restored', by: 'sync', at: now })
    }
    written += 1
  }
  if (written > 0) {
    try {
      const result = await writeTombstones(config.repoDir, data)
      return { written, backup: result.backup }
    } catch (error) {
      // Запись — страховка для следующего прохода; приём уже выполнен, но о
      // неудаче надо сказать, а не проглотить: иначе защита от повторного
      // автоудаления молча пропала бы.
      return { written, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { written }
}

/**
 * Повторно применить активные метки удаления к локальным копиям (reconcile).
 *
 * Нужен после сброса/восстановления домашнего каталога и как самостоятельное
 * действие: метка уже принята, а копия сессии появилась позже. `made-local` не
 * трогаем — сессия обещана только этому устройству. Предохранители M7 те же,
 * что и в pull: «воскрешение» и массовая пачка ждут подтверждения.
 *
 * @returns сводка: deleted/deletedIds/groupsDeleted/childrenDeleted/reasons/by,
 *   revivedIds, deletionsBlocked, pendingDeletions, warning.
 */
export async function reconcileLocalDeletions({ home, config, project, dryRun = false, now = Date.now() }) {
  const local = await listLocalSessions(home)
  const modes = (await applyWorkspaceDefaults(home)).modes
  const tombstones = await readTombstones(config.repoDir)
  const beforeGroups = groupsOf(local)
  const ledgerApply = await applyLedgerDeletions({ home, config, now, dryRun })
  const summary = {
    ok: true,
    action: 'reconcile',
    deleted: 0,
    deletedIds: [],
    deletedDetails: [],
    groupsDeleted: 0,
    childrenDeleted: 0,
    childrenDeletedIds: [],
    reasons: [],
    by: [],
    projects: [],
    // M7: что не удалено и почему.
    revivedIds: [],
    revivedDetails: [],
    deletionsBlocked: undefined,
    pendingDeletions: undefined,
    restoredMarks: new Map(),
  }
  if (ledgerApply.ok !== true && ledgerApply.code === 'ledger/corrupt') {
    summary.ok = false
    summary.code = 'ledger/corrupt'
    summary.message = 'журнал удалений повреждён — повторное применение остановлено'
    return summary
  }
  if (ledgerApply.deletedIds.length > 0) {
    const cascade = new Set(ledgerApply.deletedIds.filter(id => beforeGroups.parentById.has(id)))
    summary.deleted += ledgerApply.deletedIds.length
    summary.deletedIds.push(...ledgerApply.deletedIds)
    for (const id of ledgerApply.deletedIds) {
      const child = cascade.has(id)
      summary.deletedDetails.push({ id, reason: child ? 'children' : 'manual', by: 'owner', ...(child ? { parent: beforeGroups.parentById.get(id) ?? '' } : {}) })
      if (child) summary.childrenDeletedIds.push(id)
    }
    summary.childrenDeleted += cascade.size
    summary.groupsDeleted += new Set(ledgerApply.deletedIds.map(id => rootOf(beforeGroups.parentById, id))).size
    summary.reasons.push('manual', 'children')
    summary.by.push('owner')
  }
  for (const [projectId, entry] of selectedProjects(config, project)) {
    const projectLocal = sessionsOfProject(local, entry.path)
    const groups = groupsOf(projectLocal)
    const localModes = resolveGroupModes(modes, projectLocal, groups)
    const deleted = await applyLocalTombstones({
      home,
      config,
      projectPath: entry.path,
      groups,
      localModes,
      tombstones,
      now,
      dryRun,
    })
    // M7: что осталось живым и почему — независимо от того, было ли удаление.
    for (const [sessionId, entryMark] of deleted.restoredMarks ?? []) summary.restoredMarks.set(sessionId, entryMark)
    if (deleted.revivedIds.length > 0) {
      summary.revivedIds = [...new Set([...summary.revivedIds, ...deleted.revivedIds])].slice(0, 100)
      summary.revivedDetails = [...summary.revivedDetails, ...deleted.revivedDetails].slice(0, 100)
    }
    if (deleted.deletionsBlocked !== undefined) {
      summary.deletionsBlocked = mergeDeletionsBlocked(summary.deletionsBlocked, deleted.deletionsBlocked, projectId)
      summary.pendingDeletions = mergePendingDeletions(summary.pendingDeletions, deleted.pendingDeletions)
    }
    mergeQuarantineFailures(summary, deleted)
    if (deleted.deleted === 0) continue
    summary.deleted += deleted.deleted
    summary.deletedIds.push(...deleted.deletedIds)
    summary.deletedDetails.push(...deleted.deletedDetails)
    summary.groupsDeleted += deleted.groupsDeleted
    summary.childrenDeleted += deleted.childrenDeleted
    summary.childrenDeletedIds.push(...deleted.childrenDeletedIds)
    summary.reasons.push(...deleted.reasons)
    summary.by.push(...deleted.by)
    summary.projects.push({ id: projectId, deleted: deleted.deleted, groupsDeleted: deleted.groupsDeleted })
  }
  summary.deletedIds = summary.deletedIds.slice(0, 100)
  summary.childrenDeletedIds = summary.childrenDeletedIds.slice(0, 100)
  summary.reasons = [...new Set(summary.reasons)]
  summary.by = [...new Set(summary.by)]
  // Метки restored пишем отдельно (Map в отчёт не отдаём: это служебные данные).
  const restoredMarks = summary.restoredMarks instanceof Map ? summary.restoredMarks : new Map()
  delete summary.restoredMarks
  if (!dryRun && restoredMarks.size > 0) {
    const persisted = await persistRestoredMarks({ config, restored: restoredMarks, now })
    summary.restoredMarksWritten = persisted.written
    if (persisted.error !== undefined) {
      // Метки не записались — повторим следующим проходом, но не молча.
      summary.tombstonesError = persisted.error
      addWarning(summary, `метки restored не записаны: ${persisted.error}`)
    }
  }
  if (summary.deletionsBlocked !== undefined) {
    addWarning(summary, deletionsBlockedMessage(summary.deletionsBlocked.count))
  } else if (summary.revivedIds.length > 0) {
    addWarning(summary, `метки удаления сняты (лог новее метки): ${summary.revivedIds.length}`)
  }
  summary.message = summary.deleted > 0
    ? `повторно применены метки удаления: ${summary.deleted}`
    : (summary.deletionsBlocked !== undefined
      ? 'автоудаление остановлено предохранителем — нужно подтверждение'
      : 'удалять нечего: активных меток нет или копий уже нет')
  return summary
}


// --- дубли: импорт без копий и корзина «Дубли» (M1) ------------------------

/** Заголовок лога родителя: ссылка `parentSession` — часть идентичности копии. */
function parentOf(bytes) {
  const value = headerOf(bytes)?.parentSession
  return typeof value === 'string' ? value : ''
}

/**
 * Настоящая ли это копия сессии с другим id (а не просто похожая сессия).
 *
 * Совпадения по `lineageKey` мало: у группы «родитель + субагенты» линия одна,
 * а сессии разные, и лог ребёнка после нормализации id может совпасть с логом
 * внука. Поэтому требуем одинаковый `contentHash` и ту же ссылку на родителя:
 * у копии одной сессии эти поля совпадают, у разных детей — нет.
 *
 * @param {object} localSession локальная сессия с `bytes`
 * @param {object} identity идентичность приезжающей сессии
 * @param {string} projectId проект для нормализации пути
 * @returns {boolean}
 */
function sameSessionCopy(localSession, identity, remoteBytes, projectId) {
  // Байты читаются один раз: у локального лога ленивое свойство без кеша.
  let localBytes
  try {
    localBytes = localSession?.bytes
  } catch {
    return false
  }
  if (localBytes === undefined || localBytes === null) return false
  // Форк — ветка: ни приезжающий форк, ни локальный форк не считаются копией
  // для склейки. Форк исключается из дедупликации отдельным правилом.
  if (identity?.isFork === true || isForkLog(remoteBytes) || isForkLog(localBytes)) return false
  let local
  try {
    local = computeSessionIdentity({ bytes: localBytes, projectId, title: localSession.title })
  } catch {
    return false
  }
  if (local.contentHash !== identity.contentHash) return false
  if (local.lineageKey !== identity.lineageKey) return false
  return parentOf(localBytes) === parentOf(remoteBytes)
}

/** Сколько групп дублей отдаём подробно (счётчики при этом полные). */
export const DUPLICATE_REPORT_GROUP_LIMIT = 100

/**
 * Карантинные копии зеркала проекта: удалённые (`_deleted/<id>/`) и
 * проигравшие восстановление (`_deleted/<id>.superseded-<время>/`).
 *
 * @returns {Promise<Array<{id: string, cwd?: string, createdAt?: number,
 *   path: string, dir: string, bytes: Buffer, size: number,
 *   side: 'quarantine', quarantined: true}>>}
 */
export async function listQuarantineSessions(repoDir, projectId) {
  const root = join(repoDir, 'sessions', projectId, QUARANTINE_DIR)
  const result = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const path = join(dir, LOG_NAME)
    if (!existsSync(path)) continue
    let bytes
    try {
      bytes = await readFile(path)
    } catch {
      continue
    }
    const header = headerOf(bytes)
    if (header === undefined) continue
    result.push({
      id: header.id,
      cwd: header.cwd,
      createdAt: header.createdAt,
      path,
      dir,
      bytes,
      size: bytes.length,
      side: 'quarantine',
      quarantined: true,
    })
  }
  return result
}

/**
 * «Найти дубли»: группы копий одной сессии среди локального стора, зеркала и
 * карантина. Только чтение — ничего не пишет, не удаляет и не отправляет.
 *
 * Канонический id каждой группы выбирается детерминированно
 * (`rankCandidates` + `chooseCanonical`): больше событий → больше размер →
 * больше детей → раньше создана → меньше id. Если у победителя детей нет, а у
 * копии есть, канонической становится копия с детьми — субагенты не теряются.
 *
 * @param {object} options
 * @param {string} options.home каталог DSH
 * @param {object} options.config настройки синхронизации
 * @param {string} [options.project] фильтр проекта
 * @returns {Promise<object>} отчёт: группы, счётчики и сообщение
 */
export async function collectDuplicateGroups({ home, config, project } = {}) {
  const started = Date.now()
  const local = await listLocalSessions(home)
  const tombstones = await readTombstones(config.repoDir)
  const groups = []
  let totalSessions = 0
  let totalBytes = 0
  let duplicates = 0
  for (const [projectId, entry] of selectedProjects(config, project)) {
    const projectLocal = sessionsOfProject(local, entry?.path ?? '')
    const mirror = existsSync(join(config.repoDir, 'sessions', projectId))
      ? await listMirrorSessions(config.repoDir, projectId)
      : []
    const quarantine = await listQuarantineSessions(config.repoDir, projectId)
    if (projectLocal.length + mirror.length + quarantine.length < 2) continue
    const candidates = [
      // Локальные логи: bytes читаются лениво (без кеша), иначе отчёт о дублях
      // материализовал бы все логи проекта в памяти.
      ...projectLocal.map(session => withLazyLogBytes({
        id: session.id,
        side: 'local',
        sizeBytes: Number(session.size ?? 0) || 0,
        createdAt: session.createdAt,
        isFork: session.isFork === true,
      }, session)),
      ...mirror.map(session => ({
        id: session.id,
        side: 'mirror',
        bytes: session.bytes,
        sizeBytes: Number(session.size ?? 0) || 0,
        createdAt: typeof session.header?.createdAt === 'number' ? session.header.createdAt : undefined,
      })),
      ...quarantine.map(session => ({
        id: session.id,
        side: 'quarantine',
        bytes: session.bytes,
        sizeBytes: session.size,
        createdAt: session.createdAt,
      })),
    ]
    if (candidates.length < 2) continue
    const localGroups = groupsOf(projectLocal)
    const mirrorView = { ...groupsOf(mirror), sessions: mirror }
    const childrenById = mergeChildren(localGroups, mirrorView)
    for (const group of duplicateGroups(candidates, { projectId })) {
      if (group.sessions.length < 2) continue
      const ranked = rankCandidates(group.sessions, childrenById)
      // Канонической не может быть копия из карантина, когда есть живая: иначе
      // действие оставило бы «удалённую» копию, а видимую сессию убрало.
      // Исключение — карантинная копия с детьми: при восстановлении субагенты
      // должны остаться при ней (канонический id с детьми).
      const isLive = (candidate) => (Array.isArray(candidate.sides) ? candidate.sides : [candidate.side])
        .some(side => side === 'local' || side === 'mirror')
      const liveRanked = ranked.filter(isLive)
      const globalWinner = ranked[0]
      const liveWinner = liveRanked[0]
      let poolWinner = globalWinner
      if (liveWinner !== undefined && !isLive(globalWinner)) {
        const childCount = (candidate) => (childrenById.get(candidate.id) ?? []).length
        if (childCount(globalWinner) <= childCount(liveWinner)) poolWinner = liveWinner
      }
      const canonical = chooseCanonical(poolWinner, ranked, { childrenById, tombstones })
      const groupBytes = ranked.reduce((total, candidate) => total + (Number(candidate.sizeBytes ?? 0) || 0), 0)
      const sessions = ranked.map(candidate => ({
        id: candidate.id,
        side: candidate.sides !== undefined && candidate.sides.length > 1 ? 'both' : (candidate.side ?? ''),
        sides: Array.isArray(candidate.sides) ? candidate.sides : (candidate.side === undefined ? [] : [candidate.side]),
        sizeBytes: Number(candidate.sizeBytes ?? 0) || 0,
        events: Number(candidate.events ?? 0) || 0,
        live: isLive(candidate),
        canonical: candidate.id === canonical.canonicalId,
      }))
      const losers = sessions.filter(item => item.canonical !== true)
      // В карантин уходят только живые копии: карантинные уже убраны, их не
      // считаем в числе лишних для действия.
      const liveLosers = losers.filter(item => item.live === true).map(item => item.id)
      const alreadyQuarantined = losers.filter(item => item.live !== true).length
      const record = {
        projectId,
        match: group.match,
        canonicalId: canonical.canonicalId,
        winnerId: canonical.winnerId,
        children: canonical.children,
        supersededIds: losers.map(item => item.id),
        liveSupersededIds: liveLosers,
        alreadyQuarantined,
        sessions,
        sizeBytes: groupBytes,
      }
      const events = ranked.reduce((total, candidate) => total + (Number(candidate.events ?? 0) || 0), 0)
      if (events > 0) record.events = events
      if (group.contentHash !== undefined) record.contentHash = group.contentHash
      if (group.lineageKey !== undefined && group.lineageKey !== '') record.lineageKey = group.lineageKey
      groups.push(record)
      totalSessions += sessions.length
      totalBytes += groupBytes
      duplicates += liveLosers.length
    }
  }
  groups.sort((left, right) => (left.projectId === right.projectId
    ? left.canonicalId.localeCompare(right.canonicalId)
    : left.projectId.localeCompare(right.projectId)))
  const limited = groups.slice(0, DUPLICATE_REPORT_GROUP_LIMIT)
  return {
    ok: true,
    action: 'duplicates',
    readOnly: true,
    mode: 'read-only',
    at: new Date().toISOString(),
    durationMs: Date.now() - started,
    // count — групп; duplicates — лишних копий, которые уйдут в карантин.
    count: groups.length,
    groups: limited,
    truncated: groups.length > limited.length,
    duplicates,
    sessions: totalSessions,
    bytes: totalBytes,
    reasons: duplicates > 0 ? ['duplicate'] : [],
    message: duplicates > 0
      ? `Найдено дублей: ${duplicates} (групп: ${groups.length}). Лишние копии можно убрать в карантин на 30 дней, каноническая останется.`
      : groups.length > 0
        ? `Групп с копиями: ${groups.length}, но лишние копии уже в карантине — убирать нечего.`
        : 'Дублей нет: копий одной сессии с разными id не найдено.',
  }
}

/**
 * Перенести копии сессий в карантин с указанной причиной.
 *
 * Зеркальная копия уезжает в `sessions/<проект>/_deleted/<id>/`, локальная — в
 * `~/.dsh/dsh-sync/deleted/<время>/<id>/`, и ставится метка с причиной
 * (`duplicate` для лишних копий, `superseded` для проигравших восстановление).
 * Ничего не удаляется безвозвратно.
 *
 * @returns {Promise<{moved: number, movedIds: string[], skipped: Array<{id: string, reason: string}>, bytes: number}>}
 */
export async function quarantineSessionCopies({
  home,
  config,
  projectId,
  projectPath = '',
  ids = [],
  reason = 'duplicate',
  by = 'sync',
  tombstones,
} = {}) {
  const data = tombstones ?? await readTombstones(config.repoDir)
  const summary = { moved: 0, movedIds: [], skipped: [], bytes: 0 }
  const archiveStamp = stamp()
  const seen = new Set()
  for (const raw of ids) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const sessionId = raw.trim()
    if (seen.has(sessionId)) continue
    seen.add(sessionId)
    // Копия в зеркале/локально может лежать в другой форме id (raw/prefixed).
    const mirrorName = idForms(sessionId)
      .map(form => encodeSegment(form))
      .find(name => existsSync(join(config.repoDir, 'sessions', projectId, name, LOG_NAME)))
    const mirrorDir = mirrorName === undefined ? '' : join(config.repoDir, 'sessions', projectId, mirrorName)
    const mirrorLog = join(mirrorDir, LOG_NAME)
    const hasMirror = mirrorName !== undefined
    const localDir = findLocalSessionDirAny(home, projectPath, sessionId) ?? ''
    const hasLocal = localDir !== ''
    if (!hasMirror && !hasLocal) {
      summary.skipped.push({ id: sessionId, reason: 'not-found' })
      continue
    }
    let size = 0
    let title = ''
    let movedAny = false
    if (hasMirror) {
      try {
        size = (await stat(mirrorLog)).size
      } catch {
        size = 0
      }
      try {
        const sidecar = JSON.parse(await readFile(join(mirrorDir, SESSION_SIDECAR_FILE), 'utf8'))
        if (typeof sidecar?.title === 'string') title = sidecar.title.trim()
      } catch {
        title = ''
      }
      // Карантин сохраняет реальное имя копии (raw у новых сессий).
      const target = quarantinePath(config.repoDir, projectId, sessionId, mirrorName)
      try {
        await mkdir(dirname(target), { recursive: true })
        // В карантине могла остаться копия этого же id: не затираем её молча,
        // а переносим лишнюю рядом с меткой `.superseded-`.
        if (existsSync(join(target, LOG_NAME))) {
          await rename(target, supersededQuarantineDir(config.repoDir, projectId, mirrorName))
        }
        await rename(mirrorDir, target)
        const deletedAt = {
          at: new Date().toISOString(),
          reason,
          by,
          device: config.deviceId,
          keptFor: 'restore',
        }
        if (title !== '') deletedAt.title = title
        if (size > 0) deletedAt.size = size
        await writeFile(join(target, DELETED_AT_FILE), `${JSON.stringify(deletedAt)}\n`, 'utf8')
        movedAny = true
      } catch {
        summary.skipped.push({ id: sessionId, reason: 'mirror-rename-failed' })
      }
    }
    if (hasLocal) {
      // Архив хранит копию под тем же именем, что и источник (raw у новых).
      const archive = join(home, 'dsh-sync', 'deleted', archiveStamp, basename(localDir))
      try {
        await mkdir(dirname(archive), { recursive: true })
        await rename(localDir, archive)
        movedAny = true
      } catch {
        summary.skipped.push({ id: sessionId, reason: 'local-rename-failed' })
      }
      await dropCache(home, sessionId)
    }
    if (!movedAny) continue
    addTombstone(data, sessionId, config.deviceId, { reason, by, ...(size > 0 ? { size } : {}), ...(title !== '' ? { title } : {}) })
    summary.moved += 1
    summary.movedIds.push(sessionId)
    summary.bytes += size
  }
  return summary
}

/**
 * «Убрать дубли в карантин»: лишние копии групп уходят в карантин с причиной
 * `duplicate`, каноническая копия каждой группы остаётся нетронутой.
 *
 * Требует явного подтверждения. Сначала зеркало по возможности обновляется, но
 * сетевой сбой локальное действие не отменяет: файлы переносятся, метки
 * пишутся, а отправка повторится из очереди (это делает host-часть).
 *
 * @param {object} options
 * @param {string[]} [options.ids] ограничить действие группами/копиями
 * @param {boolean} [options.confirm] должно быть true
 */
export async function quarantineDuplicates({ home, config, project, ids, confirm = false, message } = {}) {
  if (confirm !== true) {
    return {
      ok: false,
      code: 'confirm-required',
      action: 'duplicates',
      message: 'убрать дубли в карантин можно только с подтверждением (confirm:true): каноническая копия останется',
    }
  }
  if (config.backend === 'git' && (config.remote ?? '').length === 0) {
    throw new Error('не задан адрес репозитория — укажите его в настройках плагина или нажмите «Создать репозиторий»')
  }
  const report = await collectDuplicateGroups({ home, config, project })
  const requested = Array.isArray(ids)
    ? new Set(ids.filter(id => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))
    : undefined
  const tombstones = await readTombstones(config.repoDir)
  const summary = {
    ok: true,
    action: 'duplicates',
    confirmed: true,
    mode: 'manual',
    groups: 0,
    quarantined: 0,
    quarantinedIds: [],
    kept: 0,
    keptIds: [],
    skipped: [],
    bytes: 0,
    reasons: ['duplicate'],
    by: ['sync'],
  }
  for (const group of report.groups) {
    const projectId = group.projectId
    const projectPath = typeof config.projects?.[projectId]?.path === 'string' ? config.projects[projectId].path : ''
    // Действие трогает только живые копии: карантинные уже убраны.
    const losers = (group.liveSupersededIds ?? group.supersededIds ?? [])
      .filter(id => requested === undefined || requested.has(id) || requested.has(group.canonicalId))
    if (losers.length === 0) {
      if (requested === undefined || group.sessions.some(item => requested.has(item.id))) {
        summary.kept += 1
        summary.keptIds.push(group.canonicalId)
      }
      continue
    }
    const moved = await quarantineSessionCopies({
      home,
      config,
      projectId,
      projectPath,
      ids: losers,
      reason: 'duplicate',
      by: 'sync',
      tombstones,
    })
    summary.bytes += moved.bytes
    if (moved.moved > 0) {
      summary.groups += 1
      summary.quarantined += moved.moved
      summary.quarantinedIds.push(...moved.movedIds)
      summary.kept += 1
      summary.keptIds.push(group.canonicalId)
    }
    for (const item of moved.skipped) summary.skipped.push({ ...item, projectId })
  }
  // Файл меток трогаем только когда что-то реально убрали: пустой карантин не
  // должен менять зеркало.
  if (summary.quarantined > 0) {
    try {
      const written = await writeTombstones(config.repoDir, tombstones)
      if (written.wasCorrupt === true) {
        summary.tombstonesWereCorrupt = true
        summary.tombstonesBackup = written.backup
      }
    } catch (error) {
      // Без меток перенесённые копии на другом устройстве остались бы живыми,
      // а так файл цел и действие можно повторить — не глотаем ошибку.
      throw new Error(`не удалось записать tombstones.json после переноса дублей: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  summary.message = summary.quarantined > 0
    ? `в карантин убрано лишних копий: ${summary.quarantined}; канонических оставлено: ${summary.kept}`
    : 'убирать нечего: лишних копий не найдено (канонические не тронуты)'
  // Очередь/повтор отправки — забота вызывающей стороны: локальные файлы уже
  // перенесены, метки записаны, коммит можно повторить.
  return summary
}

/**
 * Состояние движка: какие сессии это устройство отправляло, плюс служебные
 * отметки (например, `secondary.initialized` для резервного канала). Само
 * чтение/запись живёт в `sync-state.mjs`: тот же файл нужен плану «Проверить»,
 * а ему не нужно тянуть весь движок синхронизации.
 */
export { readSyncState, writeSyncState }

const readState = readSyncState
const writeState = writeSyncState

export async function push({ home, config, project, prune = true, message, sessions: provided, dshVersion, appendOptions }) {
  // Для git-бэкенда без адреса репозитория пушить некуда: лучше сказать об этом
  // прямо, чем падать на «origin does not appear to be a git repository».
  if (config.backend === 'git' && (config.remote ?? '').length === 0) {
    throw new Error('не задан адрес репозитория — укажите его в настройках плагина или нажмите «Создать репозиторий»')
  }
  // Свежие ручные пометки читаем ДО синхронизации дерева зеркала: панельное
  // удаление пишет tombstones.json сразу, а fetch+reset затёр бы незакоммиченное.
  const initialTombstones = await readTombstones(config.repoDir)
  if (initialTombstones.unreadable === true) {
    throw new Error(`не удалось прочитать tombstones.json перед отправкой: ${initialTombstones.error ?? 'read error'}`)
  }
  const pendingManual = pendingManualTombstones(initialTombstones)
  // P1-4: в снимке не только активные удаления, но и свежие restored — иначе
  // stale-push другого устройства стирал бы восстановление и сессия удалялась.
  const preservedTombstones = snapshotTombstones(initialTombstones)
  const remote = await createRemote(config)
  await remote.sync()

  // Ledger применяется и перед push: удалённая сессия не должна уехать в
  // зеркало даже если её файл ещё лежит локально (старая копия/рассинхрон).
  const ledgerApplied = await applyLedgerDeletions({ home, config, now: Date.now() })
  if (ledgerApplied.ok !== true && ledgerApplied.code === 'ledger/corrupt') {
    throw new Error('журнал удалений повреждён — отправка остановлена')
  }
  const pushLedger = await readSyncLedger({ home, repoDir: config.repoDir })

  // Зеркало — производная домашних реестров. После fetch+reset возвращаем в
  // него объявления «локальная навсегда» из дома: иначе в зеркале останется
  // устаревший набор с другого устройства — и снова размножит локальные режимы
  // (инцидент 25.11: 11 фантомных объявлений). Ошибка не блокирует отправку.
  try {
    await publishLocalOnly({ home, repoDir: config.repoDir })
  } catch {
    // объявления не критичны для отправки сессий
  }
  // Объявления «локальная навсегда» из зеркала (после слияния с домашними):
  // другое устройство могло объявить сессию локальной, а прямой push без
  // host-подготовки обязан это уважать — иначе она снова уедет в облако.
  const localOnlyDeclarations = await readLocalOnly(config.repoDir)

  // Зеркало в более новом формате логов: старая сборка не понимает новый формат
  // и не должна писать туда (иначе данные на другом устройстве испортятся).
  // Формат читается из фактических метаданных зеркала после fetch: projects.json
  // → dsh.format, а у старых зеркал — projects.version.
  let meta = await readMeta(config.repoDir)
  const mirrorFormat = readMirrorFormat(meta)
  if (mirrorFormat !== undefined && mirrorFormat > LOG_FORMAT) {
    return blockedPushSummary({ home, config, project, mirrorFormat, sessions: provided })
  }

  // Правила сессий (задача 22): protect/ownerDevice/maxMb/syncMode. Перед
  // отправкой вливаем копию правил из зеркала профиля — правила, заданные на
  // другом устройстве, не теряются. Ошибка правил не блокирует отправку.
  let rulesStore = await readSessionRules(home)
  let ruleConflicts = []
  if (config.profile?.enabled !== false) {
    try {
      const mergedRules = await mergeRulesFromProfile({ home, repoDir: config.repoDir })
      rulesStore = mergedRules.rules
      ruleConflicts = mergedRules.conflicts ?? []
    } catch {
      // файл правил в зеркале может быть недоступен — работаем с локальными
    }
  }

  const local = provided === undefined ? await listLocalSessions(home) : []
  // Режимы «локальная / облачная» — настройка этого устройства: локальные
  // сессии не отправляются, не попадают в состояние и не дают надгробий.
  // Новые сессии сначала получают умолчание своего рабочего пространства.
  // Режимы для фильтрации: домашние + зеркальные объявления (в памяти, без
  // перезаписи session-modes.json). Это закрывает дыру L2, когда push вызван
  // напрямую, без prepareLocalOnlyState.
  const modes = withLocalOnlyModes((await applyWorkspaceDefaults(home)).modes, localOnlyDeclarations)
  const state = await readState(home)
  const summary = {
    projects: [],
    pushed: 0,
    removed: 0,
    skipped: 0,
    // P2-дельта (append-only): сколько логов дописано хвостом, сколько байт
    // при этом записано и сколько сэкономлено относительно полной перезаписи.
    // `appendFallbacks` — хвост дописать не удалось (файл изменился/ошибка),
    // лог записан целиком; контракт summary не меняется, поля добавляются.
    appendUsed: 0,
    appendedBytes: 0,
    appendSavedBytes: 0,
    appendFallbacks: 0,
    localSkipped: 0,
    // Локальные сессии, у которых в зеркале осталась копия: prune их не
    // трогает, и это считается отдельно — панель показывает, что копии живы.
    localMirrorProtected: 0,
    // Журнал: сколько сессий и субагентов обменяно и каких детей не хватает
    // локально (подробности — в истории, см. history.mjs).
    sessions: 0,
    subagents: 0,
    childrenMissing: [],
    // Группы «родитель + субагенты»: сколько групп уехало, сколько в них детей
    // и сколько детей уехало без родителя (сирота в источнике — не удаляем).
    groups: 0,
    children: 0,
    orphans: 0,
    // Правила сессий: поля для UI (protected/ownerBlocked/overLimit/ruleSource)
    // и счётчики удержаний (чужой владелец, «только локальная», лимит размера).
    ruleFields: [],
    rules: emptyRuleSummary(),
    // P1-4: пустые сессии (только заголовок, без названия и переписки) в
    // зеркало не отправляются. `ids` — что именно пропущено, `hours` — через
    // сколько часов локальная копия уходит в авто-карантин (0 — выключено).
    blank: {
      skipped: 0,
      quarantined: 0,
      ids: [],
      hours: normalizeBlankQuarantineHours(config.blankQuarantineHours),
    },
    // Активная метка удаления сильнее старой локальной копии: такую сессию
    // не отправляем, иначе push воскрешал бы её в зеркале после удаления.
    tombstone: {
      skipped: 0,
      ids: [],
    },
  }
  // Время этой отправки: им же помечаем происхождение версий в ledger и в
  // общем индексе зеркала. Фиксируем один раз, чтобы метки не разъехались.
  const provenanceAt = new Date().toISOString()
  // Id пустых сессий этого прогона: не отмечаем их в ledger как отправленные.
  const blankIdsAll = new Set()
  const tombstones = await readTombstones(config.repoDir)
  let tombstonesDirty = false
  // Ledger — самостоятельный источник истины; не переносим его обратно в
  // пользовательский tombstones.json (иначе файл «Удалённые» воскресает).
  if (tombstones.unreadable === true) {
    // Файл не читается: писать поверх нельзя, иначе потеряем единственную копию.
    throw new Error(`не удалось прочитать tombstones.json перед отправкой: ${tombstones.error ?? 'read error'}`)
  }
  if (tombstones.corrupt === true) {
    // Битый файл не коммитим: перед записью writeTombstones сделает бэкап, а в
    // зеркало уйдёт валидный файл. Метки из битого прочитать нельзя — говорим
    // об этом в отчёте, а не чиним молча.
    tombstonesDirty = true
    summary.tombstonesCorrupt = { message: tombstones.error ?? 'tombstones.json повреждён' }
    addWarning(summary, 'tombstones.json повреждён: метки не прочитаны, файл будет заменён (копия — в бэкапе)')
  }
  // Старая модель tombstones отменена: ledger — единственный источник истины.
  // Не переносим legacy-пометки обратно в tombstones.json.
  // P1-4: снятые пометки (reason=restored) — исторический след: сессия
  // возвращена, удаление больше не действует. НЕ удаляем их сразу: другой
  // устройство со stale-push иначе воскресит удаление. Храним не меньше
  // RESTORED_RETENTION_DAYS дней, чистим только совсем старые.
  const restoredThreshold = Date.now() - RESTORED_RETENTION_DAYS * 24 * 60 * 60_000
  for (const [sessionId, tombstone] of Object.entries(tombstones.sessions)) {
    if (isActiveTombstone(tombstone)) continue
    const restoredAt = Date.parse(String(tombstone?.restoredAt ?? tombstone?.at ?? ''))
    if (Number.isFinite(restoredAt) && restoredAt >= restoredThreshold) continue
    delete tombstones.sessions[sessionId]
    tombstonesDirty = true
  }
  const localVersion = dshVersion ?? await detectDshVersion()

  // Сводка плана и счётчик отложенных удалений — в журнал последнего запуска:
  // панель показывает «удалений: N (ждёт подтверждения)», ничего не удаляя.
  const planCounts = { onlyLocal: 0, onlyCloud: 0, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0 }
  let skippedDeletions
  let planDeletionCount = 0
  let knownTotal = 0
  let overCountAny = false
  let overRatioAny = false
  let needsGroupConfirmAny = false
  // M7: pendingDeletions — что именно ждёт подтверждения и по какой причине.
  const pendingDeletionIds = []
  const pendingDeletionReasons = new Set()

  // P0-3: проекты для отправки — только writable. PullOnly-пространства
  // принимаются, но не отправляются: иначе push обходил бы пометку и слал
  // локальные сессии во второе зеркало того же пути. Два writable на один
  // путь — понятная ошибка конфигурации (validateProjects).
  const pushTargets = pushProjects(config, project)
  const pullOnlySkipped = selectedProjects(config, project, 'all')
    .map(([id]) => id)
    .filter(id => !pushTargets.some(([targetId]) => targetId === id))
  if (pullOnlySkipped.length > 0) summary.pullOnlySkipped = pullOnlySkipped

  // Задача 45: одна сводка причин на запуск. `byProject` — те же счётчики по
  // проектам: панель показывает «отправлено X из N · пропущено …», а не
  // пугающее «отправлено 0».
  const skipTracker = createSkipTracker({ limit: 100 })
  const byProject = []

  for (const [projectId, entry] of pushTargets) {
    const allSessionsRaw = provided ?? sessionsOfProject(local, entry.path)
    // Ledger сильнее локального файла: id из журнала (и его субагенты) не
    // отправляются, даже если копия ещё не удалена.
    const pushGone = ledgerDeletedPredicate(pushLedger, allSessionsRaw)
    const allSessions = allSessionsRaw.filter(session => !pushGone(session))
    if (allSessions.length !== allSessionsRaw.length) {
      summary.ledgerSkipped = (summary.ledgerSkipped ?? 0) + (allSessionsRaw.length - allSessions.length)
    }
    // Единица обмена — группа «родитель + субагенты»: режим «локальная»
    // наследуется детьми, иначе субагент уехал бы в зеркало без родителя.
    const localGroups = groupsOf(allSessions)
    const modeView = resolveGroupModes(modes, allSessions, localGroups)
    const sessions = allSessions.filter(session => !modeView.localIds.has(normalizeSessionId(session.id)))
    const localIds = new Set([...modeView.localIds].map(normalizeSessionId))
    // Причины пропусков проекта: «локальная» (своя настройка) и «ждёт
    // родителя» (ребёнок удержан локальным родителем) — разные объяснения.
    const projectSkipCounts = emptySkipCounts()
    const noteSkip = (code, sessionId) => {
      if (!skipTracker.note(code, sessionId, projectId)) return false
      projectSkipCounts[code] += 1
      return true
    }
    summary.localSkipped += localIds.size
    for (const sessionId of localIds) {
      // Своя настройка «локальная» или наследование от локального родителя:
      // причина нужна, чтобы «пропущено N» было понятным.
      noteSkip(isLocalSession(modes, sessionId) ? 'local' : 'parentMissing', sessionId)
    }
    if (modeView.forcedChildren.length > 0) {
      summary.localForced = modeView.forcedChildren.slice(0, 50)
      summary.localForcedCount = modeView.forcedChildren.length
    }
    const current = new Set(sessions.map(session => session.id))
    const pushedBefore = summary.pushed
    const previous = new Set(state.projects[projectId] ?? [])
    // Локальные сессии по id: нужны, чтобы сравнить время сессии с меткой
    // удаления (метка сильнее простого присутствия файла).
    const localById = new Map(allSessions.map(session => [session.id, session]))
    // Если удаление остановлено порогом, состояние проекта не обновляем:
    // иначе следующий (подтверждённый) прогон не увидит кандидатов.
    let deferState = false
    // Источник (локальный стор) для группы: сирота — ребёнок, чьего родителя
    // здесь нет. Его отправляем, но не удаляем ни здесь, ни из зеркала.
    const sourceIds = new Set(allSessions.map(session => session.id))
    const localOrphans = new Set(orphanChildren({
      parentById: localGroups.parentById,
      present: sourceIds,
      tombstones,
    }).map(item => item.id))
    const pushRoots = new Set()
    const pushedChildren = new Set()
    const pushedOrphans = new Set()
    // Правила проекта: наследование считается по локальным группам, чтобы
    // субагент без своего правила вёл себя как родитель (в т.ч. ownerDevice).
    const resolvedRules = resolveRulesForSessions({
      rules: rulesStore,
      sessions: allSessions,
      groups: localGroups,
      workspaceId: projectId,
      deviceId: config.deviceId,
    })

    for (const session of sessions) {
      // Поля правила — в отчёт сразу: панель показывает бейджи даже у
      // сессий, которые правило удержало от отправки.
      const rule = resolvedRules.get(normalizeRuleId(session.id))
      const ruleField = noteRuleField(summary, rule, {
        bytes: Number.isFinite(session.size) ? session.size : undefined,
        deviceId: config.deviceId,
      })
      // «Только владелец»: чужое устройство сессию не отправляет, иначе правило
      // ownerDevice обходилось бы обычным push. Причина — rule-owner.
      if (ruleField?.ownerBlocked === true) {
        noteSkip('ownerBlocked', session.id)
        if (summary.rules.skipped.length < 100) {
          summary.rules.skipped.push({
            id: session.id,
            reason: 'rule-owner',
            ownerDevice: rule.ownerDevice,
            message: OWNER_RULE_MESSAGE,
          })
        }
        continue
      }
      // archive: правило объявило сессию локальной — в зеркало она не уходит.
      if (rule?.syncMode === 'local') {
        summary.rules.localSkipped += 1
        noteSkip('ruleLocal', session.id)
        pushUnique(summary.rules.localSkippedIds, session.id)
        if (summary.rules.skipped.length < 100) {
          summary.rules.skipped.push({ id: session.id, reason: 'rule-local', message: 'правило: только локальная' })
        }
        continue
      }
      try {
        const source = session.bytes
          ?? (session.path !== undefined
            ? await readFile(session.path)
            : await readFile(join(localSessionDir(home, entry.path, session.id), 'session.v4.jsonl.zstd')))
        const blockedMark = tombstoneForSession(tombstones, session.id)
        if (blockedMark !== undefined && isActiveTombstone(blockedMark)
          && tombstoneBlocksSession(blockedMark, await localSessionTimestamp(session))) {
          summary.tombstone.skipped += 1
          noteSkip('tombstone', session.id)
          if (summary.tombstone.ids.length < 100) summary.tombstone.ids.push(session.id)
          continue
        }
        // P1-4: пустые сессии в зеркало не отправляются никогда — независимо от
        // проекта и правил. Иначе «Без названия» размножалась между
        // устройствами и возвращалась приёмом.
        if (isBlankSession({ bytes: source })) {
          summary.blank.skipped += 1
          noteSkip('blank', session.id)
          blankIdsAll.add(session.id)
          if (summary.blank.ids.length < 100) summary.blank.ids.push(session.id)
          continue
        }
        // maxMb: лог перерос лимит правила — строка в отчёте и предложение
        // перевести в локальные. Авто-переключение — только при autoLocal.
        const ruleLimit = overLimitOf(rule, source.length)
        if (ruleLimit.overLimit && ruleField?.overLimit !== true) {
          if (ruleField !== undefined) {
            Object.assign(ruleField, {
              overLimit: true,
              bytes: ruleLimit.bytes,
              mb: ruleLimit.mb,
              message: ruleLimit.message,
              suggestion: ruleLimit.suggestion,
            })
          }
          summary.rules.overLimit += 1
          pushUnique(summary.rules.overLimitIds, session.id)
          pushRuleMessage(summary.rules, ruleLimit.message)
        }
        if (ruleLimit.overLimit && rule?.autoLocal === true) {
          try {
            await setSessionMode(home, [session.id], 'local', { groups: localGroups })
            summary.rules.autoLocal += 1
            pushUnique(summary.rules.autoLocalIds, session.id)
            pushRuleMessage(summary.rules, `${session.id}: ${ruleLimit.message} — переведена в локальные`)
            continue
          } catch (error) {
            addWarning(summary, `не удалось перевести сессию в локальные: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const safe = sanitizeLog(source)
        if (safe.dropped > 0) {
          summary.truncated = (summary.truncated ?? 0) + 1
        }
        const canonical = canonicalize(safe.bytes, projectId)
        const target = mirrorLogPath(config.repoDir, projectId, session.id)
        await mkdir(dirname(target), { recursive: true })
        const existed = existsSync(target)
        let existing
        if (existed) {
          // Уже лежит то же самое (возможно, сжатое другой сборкой Node) —
          // не перезаписываем, иначе каждый push делает пустой коммит.
          existing = await readFile(target)
          // Сводка плана для журнала: что было бы сделано с этой сессией.
          // Аргументы — «локальный, зеркальный»: общая с планом функция.
          planCounts[logRelation(canonical, existing)] += 1
          if (sameLog(existing, canonical)) {
            summary.skipped += 1
            noteSkip('same', session.id)
            continue
          }
          // Зеркало могло уехать вперёд (другое устройство дописало события):
          // короткий или разошедшийся локальный лог не перезаписывает его.
          const guarded = guardPush(existing, canonical, session.id)
          if (guarded !== undefined) {
            noteSkip('guarded', session.id)
            summary.guarded ??= []
            summary.guarded.push(guarded)
            continue
          }
        }
        // P2-дельта: если зеркальный лог — байт-префикс канонизированного
        // локального, дописываем только хвост. Итог байт-в-байт равен полной
        // записи; иначе (первая запись, смена заголовка, развилка) — полная
        // атомарная запись через tmp+rename.
        const plan = appendPlan(existing, canonical)
        // Между первым чтением зеркала и записью другое устройство могло
        // дописать этот же лог (folder/общий диск). Перед полной перезаписью
        // перечитываем цель и ещё раз применяем guardPush: чужой хвост не
        // затираем, отправка этой сессии уходит в guarded.
        const stillSafeToWrite = async () => {
          let current
          try {
            current = await readFile(target)
          } catch {
            return true
          }
          const blocked = guardPush(current, canonical, session.id)
          if (blocked === undefined) return true
          noteSkip('guarded', session.id)
          summary.guarded ??= []
          if (!summary.guarded.some(entry => entry.id === blocked.id)) summary.guarded.push(blocked)
          return false
        }
        if (plan.append) {
          const appended = await appendLogTail(target, plan.prefixLength, plan.tail, appendOptions)
          if (appended.ok) {
            summary.appendUsed += 1
            summary.appendedBytes += appended.appendedBytes
            summary.appendSavedBytes += plan.savedBytes
          } else {
            // Хвост не дописан (файл изменился/обрыв): полная запись.
            summary.appendFallbacks += 1
            if (!await stillSafeToWrite()) continue
            await writeLogAtomic(target, canonical)
          }
        } else {
          if (!await stillSafeToWrite()) continue
          await writeLogAtomic(target, canonical)
        }
        if (!existed) planCounts.onlyLocal += 1
        summary.pushed += 1
        summary.pushedIds ??= new Set()
        summary.pushedIds.add(session.id)
        // Субагент уехал в том же прогоне, что и родитель.
        if (localGroups.parentById.has(session.id)) {
          summary.subagents += 1
          pushedChildren.add(session.id)
        }
        pushRoots.add(rootOf(localGroups.parentById, session.id))
        if (localOrphans.has(session.id)) pushedOrphans.add(session.id)
        // Сессия снова существует — её «надгробие» можно снять, но только если
        // сессия реально новее метки. Присутствие копии само по себе ничего не
        // доказывает: устройство могло просто не успеть применить удаление.
        // По умолчанию авто-снятие выключено: mtime легко подделать копированием/
        // распаковкой, и это молча отменяло бы удаление. Явное восстановление —
        // отдельная кнопка.
        const mark = tombstoneForSession(tombstones, session.id)
        if (config?.deletions?.autoRestore === true && mark !== undefined && canDropTombstone(mark, await localSessionTimestamp(session))) {
          if (dropTombstone(tombstones, session.id)) tombstonesDirty = true
        }
      } catch (error) {
        // Один нечитаемый лог не должен останавливать остальные сессии.
        noteSkip('failure', session.id)
        summary.failures ??= []
        summary.failures.push({
          id: session.id,
          path: session.path ?? '',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // Связи в зеркале после отправки: по ним видны субагенты, которых локально
    // нет. Их нельзя удалять из зеркала и нельзя создавать им надгробия —
    // иначе другое устройство потеряло бы детей живого родителя.
    let mirrorView
    try {
      mirrorView = await mirrorGroups(config.repoDir, projectId)
    } catch {
      mirrorView = { parentById: new Map(), childrenByParent: new Map(), sessions: [] }
    }
    const childrenMissing = missingChildren({ allSessions, mirrorView, current, localIds, tombstones })
    if (childrenMissing.length > 0) {
      summary.childrenMissingCount = (summary.childrenMissingCount ?? 0) + childrenMissing.length
      summary.childrenMissing = [...new Set([...(summary.childrenMissing ?? []), ...childrenMissing])].slice(0, 50)
    }
    summary.sessions += summary.pushed - pushedBefore
    // Счётчики групп: группа — верхний родитель; одиночная сессия тоже группа
    // размера 1, поэтому groups = число разных корней среди отправленного.
    summary.groups += pushRoots.size
    summary.children += pushedChildren.size
    if (pushedOrphans.size > 0) {
      summary.orphans += pushedOrphans.size
      summary.orphanIds = [...new Set([...(summary.orphanIds ?? []), ...pushedOrphans])].slice(0, 100)
    }

    // Сессии, которые есть только в зеркале: в план идут как «только в облаке»
    // (кроме копий сессий в режиме «локальная» — они защищены).
    for (const mirrorSession of mirrorView.sessions) {
      if (current.has(mirrorSession.id)) continue
      if (localIds.has(normalizeSessionId(mirrorSession.id))) continue
      planCounts.onlyCloud += 1
    }

    // push никогда не удаляет из зеркала: удаление — отдельное подтверждённое
    // действие («Применить удаления»). Здесь только считаем, что было бы
    // удалено, и не обновляем состояние проекта, чтобы кандидаты не потерялись
    // до подтверждения.
    if (prune) {
      let deletion
      try {
        deletion = planDeletions({
          home,
          config,
          projectId,
          projectPath: entry.path,
          previous,
          current,
          localIds,
          tombstones,
          mirrorView,
          childrenMissing,
          rules: rulesStore,
        })
      } catch (error) {
        deletion = undefined
        summary.deletionError = error instanceof Error ? error.message : String(error)
      }
      if (deletion !== undefined) {
        // Сессия снова существует — её «надгробие» можно снять, если сессия
        // новее метки (см. H3: присутствие копии слабее метки).
        for (const sessionId of deletion.staleTombstones) {
          const mark = tombstoneForSession(tombstones, sessionId)
          if (mark === undefined) continue
          const sessionInfo = localSessionOf(localById, sessionId)
          if (!canDropTombstone(mark, await localSessionTimestamp(sessionInfo))) continue
          if (dropTombstone(tombstones, sessionId)) tombstonesDirty = true
        }
        if (deletion.warning !== undefined) {
          summary.warning = summary.warning === undefined ? deletion.warning : `${summary.warning}; ${deletion.warning}`
        }
        // Защищённые правилом сессии в план удаления не попадают, но в плане
        // остаётся строка «защищена правилом» — иначе исчезновение кандидата
        // выглядело бы ошибкой.
        const protectedRows = deletion.protectedByRule ?? []
        if (protectedRows.length > 0) {
          noteProtectedRules(summary, protectedRows)
          skippedDeletions ??= {
            removed: 0,
            ids: [],
            groups: [],
            subagents: 0,
            projects: [],
            reason: 'удаление ждёт подтверждения — «Применить удаления» в карточке «Проверка»',
          }
          skippedDeletions.protectedByRule = [
            ...(skippedDeletions.protectedByRule ?? []),
            ...protectedRows,
          ].slice(0, 100)
          skippedDeletions.protectedMessage = PROTECTED_RULE_LABEL
        }
        // Локальные сессии в режиме «локальная», у которых в зеркале осталась
        // копия: удаление их не трогает, и это считается отдельно.
        if (deletion.protectedLocalMirror.size > 0) {
          summary.localMirrorProtected += deletion.protectedLocalMirror.size
          summary.localMirrorProtectedIds = [
            ...new Set([...(summary.localMirrorProtectedIds ?? []), ...deletion.protectedLocalMirror]),
          ].slice(0, 100)
        }
        if (deletion.orphansProtected.length > 0) summary.orphansProtected = deletion.orphansProtected
        if (deletion.planned.size > 0) {
          deferState = true
          const groupChildCount = deletion.groups.reduce((total, group) => total + group.children.length, 0)
          planDeletionCount += deletion.planned.size
          knownTotal += deletion.known
          if (deletion.overCount) overCountAny = true
          if (deletion.overRatio) overRatioAny = true
          if (deletion.needsGroupConfirm) needsGroupConfirmAny = true
          skippedDeletions ??= {
            removed: 0,
            ids: [],
            groups: [],
            subagents: 0,
            projects: [],
            reason: 'удаление ждёт подтверждения — «Применить удаления» в карточке «Проверка»',
          }
          skippedDeletions.removed += deletion.planned.size
          skippedDeletions.ids.push(...[...deletion.planned].sort())
          skippedDeletions.groups.push(...deletion.groups)
          skippedDeletions.subagents += groupChildCount
          skippedDeletions.projects.push({ id: projectId, removed: deletion.planned.size })
          // M7: причины и полный список для pendingDeletions.
          for (const sessionId of deletion.planned) {
            pendingDeletionIds.push(sessionId)
            const mark = tombstoneForSession(tombstones, sessionId)
            pendingDeletionReasons.add(
              isActiveTombstone(mark) && typeof mark.reason === 'string' && mark.reason !== '' ? mark.reason : 'prune',
            )
          }
          const parts = []
          if (deletion.needsGroupConfirm) parts.push(`удаление родителя затронет субагентов: ${groupChildCount}`)
          if (deletion.overCount || deletion.overRatio) {
            parts.push(`удаление ${deletion.planned.size} сессий превышает порог (${PRUNE_MAX_COUNT} сессий или ${Math.round(PRUNE_MAX_RATIO * 100)}% известных)`)
          }
          parts.push('удаление выполняется только по подтверждению')
          const note = parts.join('; ')
          summary.warning = summary.warning === undefined ? note : `${summary.warning}; ${note}`
        }
      }

      // Карантину — 30 дней: записи старше вычищаются при следующем прогоне.
      try {
        const purged = await purgeExpiredQuarantine(config.repoDir, projectId, tombstones)
        if (purged.length > 0) {
          summary.quarantinePurged = purged.length
          summary.quarantinePurgedIds = purged.slice(0, 100)
          tombstonesDirty = true
        }
      } catch {
        // очистка необязательна
      }
    }

    if (!deferState) state.projects[projectId] = [...current]
    meta = mergeDevice(meta, {
      projectId,
      title: entry.title ?? projectId,
      deviceId: config.deviceId,
      path: entry.path,
    })
    // Отметка версии/формата: по ней другая сборка понимает, совместима ли она
    // с зеркалом. Более новый формат не понижаем, более новую версию не
    // затираем — иначе старое приложение «спрятало» бы предупреждение.
    if (mirrorFormat === undefined || mirrorFormat <= LOG_FORMAT) {
      const existingVersion = typeof meta?.dsh?.version === 'string' ? meta.dsh.version : ''
      const keepNewer = existingVersion !== '' && localVersion !== undefined && compareVersions(existingVersion, localVersion) > 0
      meta.dsh = { version: keepNewer ? existingVersion : (localVersion ?? ''), format: LOG_FORMAT }
    }
    summary.projects.push({ id: projectId, path: entry.path, sessions: sessions.length })
    // Задача 45: по проекту — сколько отправлено, сколько пропущено и почему.
    // «Рассмотрено» = отправлено + объяснимые пропуски (совпавшие копии не
    // входят: они уже на месте, это не потеря).
    const projectPushed = summary.pushed - pushedBefore
    const projectUnsent = actionableTotalOf(projectSkipCounts)
    byProject.push({
      id: projectId,
      pullOnly: false,
      pushed: projectPushed,
      skipped: projectUnsent + projectSkipCounts.same + projectSkipCounts.duplicate,
      unsent: projectUnsent,
      considered: projectPushed + projectUnsent,
      skipReasons: projectSkipCounts,
    })

    // Человекочитаемое описание зеркала: описание сессий, индекс проекта.
    try {
      await writeCatalog(config.repoDir, new Map([[projectId, sessions.map(s => ({ id: s.id, changed: summary.pushedIds?.has(s.id) === true }))]]), { projectPath: entry.path })
    } catch (error) {
      const catalogError = `описание зеркала не обновлено: ${error instanceof Error ? error.message : String(error)}`
      summary.warning = summary.warning === undefined ? catalogError : `${summary.warning}; ${catalogError}`
    }

    // Отметить отправленное как синхронизированное (кроме тех, что не прочитались).
    const failedIds = new Set((summary.failures ?? []).map(failure => failure.id))
    for (const guarded of summary.guarded ?? []) failedIds.add(guarded.id)
    const ledger = await readLedger(home)
    for (const session of sessions) {
      if (failedIds.has(session.id)) continue
      // Пустая сессия в зеркало не уходила — «синхронизированной» её не метим.
      if (blankIdsAll.has(session.id)) continue
      const path = session.path ?? join(localSessionDir(home, entry.path, session.id), 'session.v4.jsonl.zstd')
      try {
        // Происхождение пишем только для реально отправленных в этом проходе:
        // у остальных сессий прежний источник не затираем.
        const provenance = summary.pushedIds?.has(session.id) === true
          ? { direction: 'push', deviceId: config.deviceId, at: provenanceAt }
          : undefined
        markSynced(ledger, session.id, await stat(path), provenance)
      } catch {
        // файла нет — не отмечаем
      }
    }
    await writeLedger(home, ledger)
  }

  // Задача 45: «только приём» (pull-only) — эти сессии не отправляются по
  // правилу проекта. Считаем те, что локально есть, а в зеркале этого проекта
  // нет: панель покажет «пропущено N: pull-only родитель», а не «отправлено 0»
  // без объяснений. Уже отправленные в writable-проект не считаем дважды.
  for (const [projectId, entry] of selectedProjects(config, project, 'all')) {
    if (!isPullOnlyProject(entry)) continue
    const projectSkipCounts = emptySkipCounts()
    try {
      const projectSessions = sessionsOfProject(provided ?? local, entry?.path ?? '')
      const mirrorIds = new Set()
      try {
        const mirrorSessions = await listMirrorSessionsCached(config.repoDir, projectId)
        for (const session of mirrorSessions) mirrorIds.add(session.id)
      } catch {
        // нет каталога проекта в зеркале — все локальные кандидаты «только приём»
      }
      for (const session of projectSessions) {
        if (summary.pushedIds?.has(session.id) === true) continue
        if (isLocalSession(modes, session.id)) {
          if (skipTracker.note('local', session.id, projectId)) projectSkipCounts.local += 1
          continue
        }
        if (mirrorIds.has(session.id)) continue
        const known = skipTracker.reasonsOf(session.id)
        if (known.includes('blank') || known.includes('failure')) continue
        let blank = false
        try {
          const bytes = session.bytes
            ?? await readFile(session.path ?? join(localSessionDir(home, entry.path, session.id), LOG_NAME))
          blank = isBlankSession({ bytes })
        } catch {
          blank = false
        }
        if (blank) {
          if (skipTracker.note('blank', session.id, projectId)) projectSkipCounts.blank += 1
          continue
        }
        if (skipTracker.note('pullOnly', session.id, projectId)) projectSkipCounts.pullOnly += 1
      }
    } catch {
      // причина по проекту — вспомогательная информация, push её не отменяет
    }
    const projectUnsent = actionableTotalOf(projectSkipCounts)
    byProject.push({
      id: projectId,
      pullOnly: true,
      pushed: 0,
      skipped: projectUnsent,
      unsent: projectUnsent,
      considered: projectUnsent,
      skipReasons: projectSkipCounts,
    })
  }

  // Задача 45: итог причин. `actionableTotal` — «пропущено N» без совпавших
  // копий; `total` — все причины, включая «уже на месте».
  summary.skipReasons = skipTracker.summary()
  summary.skippedDetails = summary.skipReasons.details
  summary.byProject = byProject
  summary.unsent = summary.skipReasons.actionableTotal
  summary.considered = summary.pushed + summary.unsent

  // Сводка плана: сколько сессий в каждой корзине и сколько удалений отложено.
  summary.plan = { counts: planCounts, deletions: planDeletionCount }
  // Совместимое числовое поле: старым читателям summary достаточно одной цифры,
  // новые берут подробности из `summary.blank` (ids/hours/quarantined).
  summary.blankSkipped = summary.blank.skipped
  // Правила сессий идут отдельным блоком: панель показывает «защищено правилом»,
  // «только владелец» и «перерос лимит» без разбора текста warning.
  summary.plan.rules = {
    protected: summary.rules.protected,
    ownerBlocked: summary.rules.ownerBlocked,
    overLimit: summary.rules.overLimit,
    localSkipped: summary.rules.localSkipped,
    protectedIds: summary.rules.protectedIds.slice(0, 50),
    ownerBlockedIds: summary.rules.ownerBlockedIds.slice(0, 50),
    overLimitIds: summary.rules.overLimitIds.slice(0, 50),
    localSkippedIds: summary.rules.localSkippedIds.slice(0, 50),
    protectedMessage: PROTECTED_RULE_LABEL,
    ownerMessage: OWNER_RULE_MESSAGE,
    ownerReason: 'rule-owner',
    localSkipReason: 'rule-local',
    limitHint: LIMIT_RULE_HINT,
    skipped: summary.rules.skipped.slice(0, 50),
  }
  if (skippedDeletions !== undefined) {
    const ids = [...new Set(skippedDeletions.ids)]
    summary.skippedDeletions = {
      ...skippedDeletions,
      ids: ids.slice(0, 100),
      groups: skippedDeletions.groups.slice(0, 20),
      maxCount: PRUNE_MAX_COUNT,
      maxRatio: PRUNE_MAX_RATIO,
      known: knownTotal,
      overCount: overCountAny,
      overRatio: overRatioAny,
      needsConfirmation: overCountAny || overRatioAny || needsGroupConfirmAny,
    }
    // Прежнее поле панель использовала для кнопки подтверждения удаления:
    // оставляем его совместимым по форме, но само удаление теперь идёт
    // отдельным маршрутом /api/dsh-sync/prune.
    summary.requireConfirmation = {
      removed: summary.skippedDeletions.removed,
      known: knownTotal,
      maxCount: PRUNE_MAX_COUNT,
      maxRatio: PRUNE_MAX_RATIO,
      ids: ids.slice(0, 50),
      groups: summary.skippedDeletions.groups,
      size: summary.skippedDeletions.removed,
      subagents: summary.skippedDeletions.subagents,
    }
    // M7: единый список «что удалилось бы» — для панели и last-run.
    // Формат существующих полей не меняется, pendingDeletions добавляется рядом.
    const pendingIds = [...new Set(pendingDeletionIds)]
    summary.pendingDeletions = {
      count: pendingIds.length,
      ids: pendingIds.slice(0, 100),
      reasons: [...pendingDeletionReasons].sort(),
    }
    summary.plan.pendingDeletions = summary.pendingDeletions
  }

  await writeMeta(config.repoDir, meta)
  // Явный протокол зеркала: ledger + snapshot-история. Старый клиент (1.2.x)
  // увидит dsh.format=5 и заблокирует отправку, а не будет писать в новое
  // зеркало по старым правилам.
  try {
    await writeProtocol(config.repoDir)
  } catch {
    // протокол — метаданные; сбой записи не должен отменять отправку
  }
  await writeState(home, state)

  if (config.attachments) {
    const attachments = await pushAttachments({ home, repoDir: config.repoDir, retentionDays: config.attachmentsRetentionDays ?? 30 })
    summary.attachments = attachments
  }

  // Профильный слой и привязка рабочих пространств: отдельные файлы зеркала,
  // сбой любого из них не должен отменять отправку сессий.
  const neutralizer = createNeutralizer({ home: homedir(), dshHome: home })
  if (config.profile?.enabled !== false) {
    try {
      summary.profile = await pushProfile({ home, config, repoDir: config.repoDir, neutralizer })
    } catch (error) {
      summary.profileError = error instanceof Error ? error.message : String(error)
    }
  }
  if (config.workspace?.enabled !== false) {
    try {
      summary.workspace = await pushWorkspace({ home, config, repoDir: config.repoDir, neutralizer })
    } catch (error) {
      summary.workspaceError = error instanceof Error ? error.message : String(error)
    }
  }
  // Названия — отдельный LWW-журнал по устройствам. Ошибка метаданных не
  // отменяет отправку сессий и не превращает переименование в развилку лога.
  try {
    summary.sessionMeta = await pushSessionMeta({ home, repoDir: config.repoDir, deviceId: config.deviceId ?? '' })
  } catch (error) {
    summary.sessionMetaError = error instanceof Error ? error.message : String(error)
  }

  // Копия правил сессий в зеркало профиля: второе устройство увидит их при
  // pull. Файл пишется после pushProfile — в манифест профиля он не входит и
  // применяется отдельным слиянием (mergeRulesFromProfile).
  if (config.profile?.enabled !== false && rulesStore.updatedAt !== '') {
    try {
      await writeRulesProfile({ repoDir: config.repoDir, rules: rulesStore })
      summary.rulesProfile = { synced: true, counts: rulesCounts(rulesStore) }
    } catch (error) {
      summary.rulesProfile = { synced: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  if (ruleConflicts.length > 0) {
    summary.ruleConflicts = ruleConflicts.slice(0, 50)
    if (config.profile?.enabled !== false) {
      try {
        const entries = ruleConflicts.map(conflict => ({
          file: RULES_PROFILE_RELATIVE,
          reason: `правило сессии: ${conflict.kind ?? 'session-rule'} ${conflict.id ?? ''} — свежее побеждает`,
          kind: 'session-rules',
          id: conflict.id,
          winner: conflict.winner,
          // Слияние правил детерминировано: более свежее правило уже применено.
          // Без resolution такая запись навсегда висела бы в статусе как
          // «активный конфликт», хотя выбора от пользователя не требуется.
          resolution: conflict.winner === 'incoming'
            ? 'применено: победила более свежая версия правила из зеркала'
            : 'применено: победила более свежая локальная версия правила',
        }))
        summary.ruleConflictsJournal = await appendJournal(config.repoDir, entries, config.deviceId)
      } catch {
        // журнал профиля необязателен: конфликты уже записаны локально
      }
    }
  }

  if ((summary.truncated ?? 0) > 0) {
    const truncateWarning = `недописанные хвосты обрезаны: ${summary.truncated}`
    summary.warning = summary.warning === undefined ? truncateWarning : `${summary.warning}; ${truncateWarning}`
  }

  if ((summary.guarded ?? []).length > 0) {
    const guardWarning = `зеркало не перезаписано: ${summary.guarded.length} (${summary.guarded[0].id}: ${summary.guarded[0].message})`
    summary.warning = summary.warning === undefined ? guardWarning : `${summary.warning}; ${guardWarning}`
  }

  if (tombstonesDirty) {
    let written
    try {
      written = await writeTombstones(config.repoDir, tombstones, { home })
    } catch (error) {
      // Метки не записались: коммит без них отправил бы удаления без надгробий
      // (на другом устройстве сессии вернулись бы), поэтому отправку
      // останавливаем. Старый файл цел, повторим позже — ничего не потеряно.
      const failure = error instanceof Error ? error.message : String(error)
      summary.ok = false
      summary.errorKind = 'tombstones-write'
      summary.message = `отправка остановлена: ${failure}`
      summary.warning = summary.message
      return summary
    }
    if (written.wasCorrupt === true || summary.tombstonesCorrupt !== undefined) {
      summary.tombstonesBackup = written.backup
      summary.tombstonesWereCorrupt = true
    }
  }

  // Общий индекс происхождения: какой устройство отправило последнюю версию
  // каждой изменённой сессии. До коммита, чтобы он уехал вместе с логами;
  // сбой индекса не отменяет саму отправку.
  if ((summary.pushedIds?.size ?? 0) > 0) {
    try {
      await recordPushProvenance(config.repoDir, {
        deviceId: config.deviceId,
        ids: [...summary.pushedIds],
        at: provenanceAt,
      })
    } catch (error) {
      addWarning(summary, `происхождение версий не записано: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const result = await remote.commit(message ?? `dsh-sync: push from ${config.deviceId} (${new Date().toISOString()})`)
  summary.committed = result.committed
  summary.pushedToRemote = result.pushed
  if (Array.isArray(result.logConflicts) && result.logConflicts.length > 0) {
    const message = `лог сессии одновременно изменился на другом устройстве: ${result.logConflicts.length} — не отправлен, разрешите конфликт`
    summary.warning = summary.warning === undefined ? message : `${summary.warning}; ${message}`
    summary.conflicts = (summary.conflicts ?? 0) + result.logConflicts.length
    summary.logMergeConflicts = result.logConflicts
    summary.conflictDetails ??= []
    summary.guarded ??= []
    for (const item of result.logConflicts) {
      const parts = String(item?.path ?? '').split('/')
      const projectId = parts[1] ?? ''
      const id = parts[2] ?? ''
      if (id === '') continue
      if (!summary.guarded.some(entry => entry.id === id)) {
        summary.guarded.push({ id, message: 'лог сессии одновременно изменился на другом устройстве — версия из зеркала сохранена, разрешите конфликт' })
      }
      if (!summary.conflictDetails.some(entry => entry.id === id && entry.kind === 'git-merge-conflict')) {
        summary.conflictDetails.push({ id, projectId, kind: 'git-merge-conflict', message })
      }
    }
  }
  // Журнал причин: дети в составе групп и сироты, уехавшие без родителя.
  summary.reasonCounts = {
    children: summary.children ?? 0,
    orphan: summary.orphans ?? 0,
  }
  return summary
}

/**
 * Перенести подтверждённые сессии из зеркала в карантин.
 *
 * Удаление — ручное действие владельца: у каждой метки reason=manual (или
 * children для субагента, ушедшего вместе с родителем) и by=owner. Название и
 * удаление — ручное действие владельца: у каждой метки reason=manual (или
 * children для субагента, ушедшего вместе с родителем) и by=owner. Название и
 * объём берутся до переноса, чтобы панель «Удалённые» показывала их без
 * чтения логов.
 *
 * P1-5: если rename в карантин не удался (EACCES/занятый каталог), копия НЕ
 * удаляется: она остаётся на месте, попадает в `quarantineFailed`, а метка
 * сохраняется — следующий проход повторит перенос. Раньше здесь был `rm`, и
 * сбой rename безвозвратно уничтожал сессию.
 *
 * @returns {Promise<boolean>} были ли изменения в надгробиях.
 */
async function quarantinePlanned({ config, projectId, planned, groupChildren, missing, tombstones, summary }) {
  const reasons = new Set()
  const removedDetails = []
  // Подтверждение владельца: reason=manual/by=owner, размер пачки — size.
  const manualBatch = true
  for (const sessionId of planned) {
    // Копия в зеркале может лежать в raw- или prefixed-форме id.
    const dirName = idForms(sessionId)
      .map(form => encodeSegment(form))
      .find(name => existsSync(join(config.repoDir, 'sessions', projectId, name)))
    const dir = dirName === undefined ? '' : join(config.repoDir, 'sessions', projectId, dirName)
    if (dir === '' || !existsSync(dir)) continue
    const groupParent = groupChildren.get(sessionId)
    const isGroupChild = groupParent !== undefined && planned.has(groupParent)
    const humanReason = isGroupChild
      ? 'удалено вместе с родителем'
      : missing.includes(sessionId) ? 'удалено локально' : 'отметка другого устройства'
    reasons.add(humanReason)
    const existing = tombstoneForSession(tombstones, sessionId)
    const fromTombstone = existing !== undefined
    // Пометку, уже записанную устройством (например, удаление из панели с
    // reason=manual/by=owner), не перезаписываем — сохраняем причину.
    let reasonCode
    let byCode
    if (fromTombstone) {
      reasonCode = existing.reason ?? 'manual'
      byCode = existing.by ?? 'owner'
    } else if (isGroupChild) {
      reasonCode = CHILDREN_REASON
      byCode = 'owner'
    } else {
      reasonCode = 'manual'
      byCode = 'owner'
    }
    const meta = { reason: reasonCode, by: byCode }
    if (isGroupChild) meta.parent = groupParent
    if (!fromTombstone) meta.size = planned.size
    if (isGroupChild && meta.size === undefined) meta.size = planned.size
    // Название и объём берём до переноса: панель «Удалённые» показывает
    // название, а не только идентификатор.
    try {
      const sidecar = JSON.parse(await readFile(join(dir, SESSION_SIDECAR_FILE), 'utf8'))
      if (typeof sidecar?.title === 'string' && sidecar.title.trim() !== '') meta.title = sidecar.title.trim()
    } catch {
      // описания может не быть — покажем идентификатор
    }
    try {
      meta.bytes = (await stat(join(dir, LOG_NAME))).size
    } catch {
      // размер необязателен
    }
    // Карантин вместо удаления: 30 дней в sessions/<проект>/_deleted/<имя id>/.
    // Имя — реальная форма каталога (raw у новых сессий).
    const target = quarantinePath(config.repoDir, projectId, sessionId, dirName)
    const replaced = existsSync(target)
    await mkdir(dirname(target), { recursive: true })
    let quarantined = false
    let renameError
    try {
      await mirrorQuarantineRename(dir, target)
      quarantined = true
    } catch (error) {
      renameError = error
      // В карантине могла остаться старая копия того же id: переносим её в
      // `.superseded-*` (восстановима), а не удаляем, и повторяем rename.
      if (existsSync(target)) {
        try {
          await mirrorQuarantineRename(target, supersededQuarantineDir(config.repoDir, projectId, dirName))
          await mirrorQuarantineRename(dir, target)
          quarantined = true
        } catch (again) {
          renameError = again
        }
      }
    }
    if (quarantined) {
      const deletedAt = {
        at: new Date().toISOString(),
        reason: meta.reason,
        reasonLabel: humanReason,
        by: meta.by,
        device: config.deviceId,
      }
      if (meta.title !== undefined) deletedAt.title = meta.title
      if (meta.size !== undefined) deletedAt.size = meta.size
      if (meta.parent !== undefined) deletedAt.parent = meta.parent
      await writeFile(join(target, DELETED_AT_FILE), `${JSON.stringify(deletedAt)}\n`, 'utf8')
    } else {
      // P1-5: rename не прошёл — копию НЕ удаляем. Она остаётся на месте,
      // метка сохраняется, следующий проход повторит перенос.
      const code = typeof renameError?.code === 'string' ? renameError.code : 'rename-failed'
      summary.quarantineFailed = (summary.quarantineFailed ?? 0) + 1
      summary.quarantineFailedIds ??= []
      summary.quarantineFailedIds.push(sessionId)
      addWarning(
        summary,
        `не удалось перенести в карантин: ${(summary.quarantineFailedIds ?? []).length} (копии оставлены на месте, повтор при следующей синхронизации)`,
      )
      summary.quarantineFailedDetails ??= []
      if (summary.quarantineFailedDetails.length < 100) {
        summary.quarantineFailedDetails.push({ id: sessionId, reason: reasonCode, code, message: `rename в карантин не удался (${code})` })
      }
      continue
    }
    if (fromTombstone) {
      // Дополняем исходную метку недостающими сведениями для панели.
      if (existing.title === undefined && meta.title !== undefined) existing.title = meta.title
      if (existing.bytes === undefined && meta.bytes !== undefined) existing.bytes = meta.bytes
      if (existing.size === undefined && isGroupChild) existing.size = planned.size
      if (replaced) existing.replaced = true
    } else {
      if (replaced) meta.replaced = true
      addTombstone(tombstones, sessionId, config.deviceId, meta)
    }
    summary.removed += 1
    summary.removedIds ??= []
    summary.removedIds.push(sessionId)
    removedDetails.push({ id: sessionId, reason: reasonCode, by: byCode })
    if (isGroupChild) {
      summary.childrenQuarantined = (summary.childrenQuarantined ?? 0) + 1
      summary.childrenQuarantinedIds ??= []
      summary.childrenQuarantinedIds.push(sessionId)
      summary.childrenQuarantinedIds = summary.childrenQuarantinedIds.slice(0, 100)
    }
    if (replaced) {
      summary.replaced = (summary.replaced ?? 0) + 1
      summary.replacedIds ??= []
      summary.replacedIds.push(sessionId)
    }
  }
  if (reasons.size > 0) summary.removedReason = [...reasons].join(', ')
  if (removedDetails.length > 0) {
    summary.removedDetails = removedDetails
    summary.removedReasons = [...new Set(removedDetails.map(item => item.reason))]
    summary.removedBy = [...new Set(removedDetails.map(item => item.by))]
  }
  return removedDetails.length > 0
}

/**
 * «Применить удаления»: перенести в карантин сессии, которые план показал как
 * удалённые. Это единственный путь удаления из зеркала — push ничего не удаляет.
 *
 * Требуется явное подтверждение (`confirm: true`). Старые защиты prune
 * сохраняются: защищённые субагенты живых родителей, осиротевшие копии и
 * локальные сессии не удаляются, пороги массового удаления попадают в отчёт
 * (`overCount`/`overRatio`), а метки получают reason=manual/by=owner.
 *
 * @param home каталог DSH
 * @param config настройки синхронизации
 * @param project фильтр проекта (id) или undefined — все
 * @param confirm должно быть true, иначе возвращается код подтверждения
 * @param ids необязательный список id из плана: удалить только их
 */
/**
 * «Применить удаления» на ledger-модели: план даёт кандидатов, движок
 * permanent-delete физически удаляет копии (без карантина/надгробий/бэкапов),
 * пишет ledger первым и коммитит snapshot-зеркало. Отчёт сохраняет прежние
 * поля (removed/removedIds/reasons/groupsDeleted/children) + layers/overall/jobId.
 */
async function applyPruneViaLedger({ home, config, project, ids }) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  await readSyncLedger({ home, repoDir })
  try {
    const remote = await createRemote(config)
    await remote.sync()
  } catch (error) {
    return {
      ok: false,
      action: 'prune',
      confirmed: true,
      code: 'prune/sync-failed',
      removed: 0,
      removedIds: [],
      removedDetails: [],
      reasons: [],
      by: [],
      groups: 0,
      message: `не удалось обновить зеркало перед удалением: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const { buildPlan } = await import('./plan.mjs')
  const plan = await buildPlan({ home, config, project })
  const requested = Array.isArray(ids) && ids.length > 0
    ? new Set(ids.filter(id => typeof id === 'string' && id.trim() !== '').map(id => canonicalSessionKey(id)))
    : undefined
  const groups = plan.groups ?? []
  let candidates = (plan.deletions ?? []).map(item => item.id)
  if (requested !== undefined) {
    const include = new Set(requested)
    for (const group of groups) {
      const members = [group.parent, ...(group.children ?? [])].map(canonicalSessionKey).filter(Boolean)
      if (members.some(id => requested.has(id))) for (const id of members) include.add(id)
    }
    candidates = candidates.filter(id => include.has(canonicalSessionKey(id)))
  }
  // local-only сессии не удаляются «везде» (их облачную копию снимает только
  // явное «сделать облачной»); считаем их защищёнными.
  const localOnly = []
  for (const dir of [join(home, 'dsh-sync'), repoDir].filter(Boolean)) {
    try {
      const data = await readLocalOnly(dir)
      for (const id of candidates) {
        if (isDeclaredLocalOnly(data, id)) localOnly.push(id)
      }
    } catch { /* ignore */ }
  }
  const localOnlySet = new Set(localOnly.map(canonicalSessionKey))
  candidates = candidates.filter(id => !localOnlySet.has(canonicalSessionKey(id)))
  if (requested !== undefined && [...requested].some(id => localOnlySet.has(id))) {
    return {
      ...base,
      ok: false,
      status: 409,
      code: 'delete/local-only-disabled',
      message: 'сессия объявлена «локальная навсегда» — удаление везде недоступно',
      removed: 0,
      alreadyDeleted: false,
      overall: 'failed',
    }
  }
  const orphansProtected = (plan.projects ?? []).reduce((sum, projectPlan) => sum + (projectPlan?.protected?.orphansProtected ?? 0), 0)
  const protectedRows = Array.isArray(plan.protectedByRule) ? plan.protectedByRule : []
  const protectedIds = [...new Set(protectedRows.map(row => row.id))]
  const base = {
    ok: true,
    action: 'prune',
    confirmed: true,
    mode: 'manual',
    removed: 0,
    removedIds: [],
    removedDetails: [],
    reasons: [],
    by: [],
    groups: groups.length,
    groupsDeleted: 0,
    children: 0,
    orphans: orphansProtected,
    protected: protectedIds.length,
    protectedIds,
    protectedByRule: protectedRows,
    protectedMessage: PROTECTED_RULE_LABEL,
    blocked: false,
    blockedProjects: [],
    revivedIds: [],
    revivedDetails: [],
    restoredSkipped: 0,
    restoredSkippedIds: [],
    localRemoved: 0,
    localRemovedIds: [],
    localRemovedDetails: [],
    localChildrenRemoved: 0,
    localMirrorProtected: localOnly.length,
    guard: { bypassed: true },
    projects: [],
  }
  if (candidates.length === 0) {
    return {
      ...base,
      alreadyDeleted: true,
      overall: 'done',
      jobId: '',
      reasons: orphansProtected > 0 ? ['orphan'] : [],
      reasonCounts: { children: 0, orphan: orphansProtected },
      layers: { ledger: { status: 'skipped' }, local: { status: 'skipped' }, mirror: { status: 'skipped' }, primary: { status: 'skipped' }, secondary: { status: 'skipped' }, attachments: { status: 'skipped' }, history: { status: 'skipped' } },
      message: 'удалять нечего: кандидатов нет или они защищены',
    }
  }
  const rootByMember = new Map()
  for (const group of groups) {
    const root = canonicalSessionKey(group.parent)
    for (const member of [group.parent, ...(group.children ?? [])]) {
      const key = canonicalSessionKey(member)
      if (key !== '') rootByMember.set(key, root)
    }
  }
  const engineRequested = requested !== undefined
    ? [...new Set([...requested].map((key) => {
      const root = rootByMember.get(key)
      return root !== undefined && root !== key && requested.has(root) ? root : key
    }))]
    : [...new Set(candidates.map(id => rootByMember.get(canonicalSessionKey(id)) ?? canonicalSessionKey(id)))]
  const report = await applyPermanentDelete({
    home,
    config,
    ids: engineRequested,
    confirm: true,
    lock: false,
    commit: true,
    syncMirror: true,
    attachmentCandidates: [],
    deviceId: config.deviceId,
    // Сетевой резерв не держит синхронизацию/панельное удаление: его
    // выгрузка уходит в отдельный процесс, а здесь слой помечается «в фоне».
    by: 'owner',
  })
  const engineIds = report.ids ?? candidates
  const removedSessionIds = (report.removedIds ?? []).filter(id => engineIds.some(candidate => canonicalSessionKey(candidate) === canonicalSessionKey(id)))
  const itemOf = new Map((plan.deletions ?? []).map(item => [canonicalSessionKey(item.id), item]))
  const removedDetails = removedSessionIds.map((id) => {
    const item = itemOf.get(canonicalSessionKey(id))
    const child = item?.groupChild === true || (groups.some(group => (group.children ?? []).some(childId => canonicalSessionKey(childId) === canonicalSessionKey(id))))
    return {
      id,
      reason: child ? 'children' : (item?.reason === 'manual' || item?.reason === 'prune' ? 'manual' : (item?.reason ?? 'manual')),
      by: 'owner',
      ...(child ? { parent: item?.parent ?? groups.find(group => (group.children ?? []).some(childId => canonicalSessionKey(childId) === canonicalSessionKey(id)))?.parent ?? '' } : {}),
    }
  })
  const rootOfId = (id) => {
    for (const group of groups) {
      const members = [group.parent, ...(group.children ?? [])].map(canonicalSessionKey)
      if (members.includes(canonicalSessionKey(id))) return canonicalSessionKey(group.parent)
    }
    return canonicalSessionKey(id)
  }
  const childrenRemoved = removedDetails.filter(item => item.reason === 'children').length
  const rootsRemoved = new Set(removedDetails.map(item => rootOfId(item.id)))
  const localRemovedIds = removedSessionIds.filter(id => (report.locality?.localRemoved ?? 0) > 0)
  return {
    ...base,
    ok: report.ok === true,
    removed: removedSessionIds.length,
    removedIds: removedSessionIds.slice(0, 100),
    removedDetails,
    reasons: [...new Set([...removedDetails.map(item => item.reason), ...(orphansProtected > 0 ? ['orphan'] : [])])],
    by: ['owner'],
    groupsDeleted: rootsRemoved.size,
    children: childrenRemoved,
    reasonCounts: { children: childrenRemoved, orphan: orphansProtected },
    localRemoved: report.locality?.localRemoved ?? 0,
    localRemovedIds: localRemovedIds.slice(0, 100),
    localRemovedDetails: removedDetails.filter(item => localRemovedIds.includes(item.id)),
    localChildrenRemoved: removedDetails.filter(item => localRemovedIds.includes(item.id) && item.reason === 'children').length,
    committed: report.mirrorCommit?.committed === true,
    pushedToRemote: report.mirrorCommit?.pushed === true,
    layers: report.layers,
    overall: report.overall,
    jobId: report.jobId,
    alreadyDeleted: report.alreadyDeleted === true,
    pending: report.pending,
    pendingIds: report.pendingIds,
    failed: report.failed,
    skippedLocked: report.skippedLocked,
    warnings: report.warnings,
    git: report.git,
    message: report.ok === true
      ? `удалено безвозвратно: сессий ${removedSessionIds.length}`
      : `удаление не завершено (${report.overall}): сессий ${removedSessionIds.length}; повторите действие`,
    ...(report.ok === true ? {} : { warning: report.warnings?.at(-1) ?? 'удаление не завершено' }),
  }
}

export async function applyDeletions({ home, config, project, confirm = false, ids, message, dshVersion }) {
  if (confirm !== true) {
    return {
      ok: false,
      code: 'confirm-required',
      action: 'prune',
      message: 'удаление из зеркала выполняется только с подтверждением (confirm:true)',
    }
  }
  if (config.backend === 'git' && (config.remote ?? '').length === 0) {
    throw new Error('не задан адрес репозитория — укажите его в настройках плагина или нажмите «Создать репозиторий»')
  }
  void message
  void dshVersion
  return await applyPruneViaLedger({ home, config, project, ids })
  // Свежие ручные пометки — до синхронизации дерева зеркала (см. push).
  const initialTombstones = await readTombstones(config.repoDir)
  const pendingManual = pendingManualTombstones(initialTombstones)
  const preservedTombstones = snapshotTombstones(initialTombstones)
  const remote = await createRemote(config)
  await remote.sync()
  const local = await listLocalSessions(home)
  const modes = (await applyWorkspaceDefaults(home)).modes
  const state = await readSyncState(home)
  const tombstones = await readTombstones(config.repoDir)
  if (tombstones.unreadable === true) {
    throw new Error(`не удалось прочитать tombstones.json перед удалением: ${tombstones.error ?? 'read error'}`)
  }
  if (tombstones.corrupt === true) {
    // Удаление пишет метки поверх файла. Поверх битого файла писать нельзя:
    // неизвестные метки были бы потеряны. Пусть сначала push сохранит копию в
    // бэкап и заменит файл валидным — потом удаление можно повторить.
    return {
      ok: false,
      action: 'prune',
      confirmed: true,
      code: 'tombstones/corrupt',
      corrupt: true,
      removed: 0,
      removedIds: [],
      removedDetails: [],
      reasons: [],
      by: [],
      groups: 0,
      message: `tombstones.json повреждён — удаления не применяются, чтобы не потерять метки; сначала выполните отправку (она сохранит копию в бэкап и заменит файл): ${tombstones.error ?? 'parse error'}`,
    }
  }
  let tombstonesDirty = false
  // Старая модель tombstones отменена: не воскрешаем legacy-файл при pull.
  // Правила сессий: `protect` не даёт удалить сессию из зеркала. Копию из
  // профиля зеркала вливаем до плана — иначе prune на этом устройстве не знал
  // бы о защите, заданной на другом. Ошибка правил не блокирует удаление.
  let rulesStore = await readSessionRules(home)
  if (config.profile?.enabled !== false) {
    try {
      rulesStore = (await mergeRulesFromProfile({ home, repoDir: config.repoDir })).rules
    } catch {
      // работаем с локальными правилами
    }
  }
  const deletionsSettings = deletionsConfig(config)
  const summary = {
    ok: true,
    action: 'prune',
    confirmed: true,
    mode: 'manual',
    projects: [],
    removed: 0,
    removedIds: [],
    removedDetails: [],
    reasons: [],
    by: [],
    groups: 0,
    // Групповые счётчики удаления: сколько групп убрано, сколько в них детей и
    // сколько осиротевших копий защищено от удаления.
    groupsDeleted: 0,
    children: 0,
    orphans: 0,
    // Защита правилом: сессии не удалены, в отчёте строка «защищена правилом».
    protected: 0,
    protectedIds: [],
    protectedByRule: [],
    protectedMessage: PROTECTED_RULE_LABEL,
    // M7: подтверждённое удаление обходит массовый предохранитель, но не
    // «воскрешение»/restored и не локальные режимы. Эти поля показывают, что
    // именно было удержано и какой предохранитель пришлось обойти.
    blocked: false,
    blockedProjects: [],
    revivedIds: [],
    revivedDetails: [],
    restoredSkipped: 0,
    restoredSkippedIds: [],
    // Локальные копии, подтверждённо убранные в архив этим действием (то, что
    // остановил бы предохранитель автоудаления, если бы не подтверждение).
    localRemoved: 0,
    localRemovedIds: [],
    localRemovedDetails: [],
    localChildrenRemoved: 0,
    guard: {
      bypassed: true,
      autoApply: deletionsSettings.autoApply,
      maxAutoRemove: deletionsSettings.maxAutoRemove,
      maxTombstoneAgeDays: deletionsSettings.maxTombstoneAgeDays,
      wouldBlock: undefined,
    },
  }
  const requested = Array.isArray(ids)
    ? new Set(ids.filter(id => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))
    : undefined

  for (const [projectId, entry] of selectedProjects(config, project)) {
    const allSessions = sessionsOfProject(local, entry.path)
    const localGroups = groupsOf(allSessions)
    const modeView = resolveGroupModes(modes, allSessions, localGroups)
    const sessions = allSessions.filter(session => !modeView.localIds.has(normalizeSessionId(session.id)))
    const current = new Set(sessions.map(session => session.id))
    const localIds = new Set([...modeView.localIds].map(normalizeSessionId))
    const previous = new Set(state.projects[projectId] ?? [])
    let mirrorView
    try {
      mirrorView = await mirrorGroups(config.repoDir, projectId)
    } catch {
      mirrorView = { parentById: new Map(), childrenByParent: new Map(), sessions: [] }
    }
    const childrenMissing = missingChildren({ allSessions, mirrorView, current, localIds, tombstones })
    // Связи группы и запрошенные id: команда удаления присылает id родителя,
    // а метки и карантин нужны всей группе — потомки входят в запрос.
    const mergedParentById = new Map([...(mirrorView.parentById ?? []), ...(localGroups.parentById ?? [])])
    const expandedRequest = requested === undefined || requested.size === 0
      ? undefined
      : expandDeletionIds({ childrenByParent: mergeChildren(mirrorView, localGroups), ids: [...requested] })
    // M7: подтверждённое «Применить удаления» сначала дожимает локальные копии —
    // именно их останавливал предохранитель в pull. Массовый предохранитель
    // обойдён подтверждением, но «воскрешение», restored и локальные режимы
    // остаются защищёнными (bypassGuard не отключает их проверки).
    const localApplied = await applyLocalTombstones({
      home,
      config,
      projectPath: entry.path,
      groups: localGroups,
      localModes: modeView,
      tombstones,
      bypassGuard: true,
      ownMarksOnly: true,
      onlyIds: expandedRequest === undefined ? undefined : new Set(expandedRequest.ids),
    })
    if (localApplied.tombstonesChanged) tombstonesDirty = true
    // Сбой rename в карантин — копия осталась, удаление не считается выполненным.
    mergeQuarantineFailures(summary, localApplied)
    if (localApplied.deleted > 0) {
      // Локальной копии больше нет — план зеркала увидит её как удалённую.
      for (const sessionId of localApplied.deletedIds) current.delete(sessionId)
      summary.localRemoved += localApplied.deleted
      summary.localRemovedIds = [...summary.localRemovedIds, ...localApplied.deletedIds].slice(0, 100)
      summary.localRemovedDetails = [...summary.localRemovedDetails, ...localApplied.deletedDetails].slice(0, 100)
      summary.localChildrenRemoved += localApplied.childrenDeleted
    }
    if (localApplied.revivedIds.length > 0) {
      summary.revivedIds = [...new Set([...summary.revivedIds, ...localApplied.revivedIds])].slice(0, 100)
      summary.revivedDetails = [...summary.revivedDetails, ...localApplied.revivedDetails].slice(0, 100)
    }
    if (childrenMissing.length > 0) {
      summary.childrenMissing = [...new Set([...(summary.childrenMissing ?? []), ...childrenMissing])].slice(0, 50)
      summary.childrenMissingCount = (summary.childrenMissingCount ?? 0) + childrenMissing.length
    }
    // Локальные сессии по id — для сверки времени сессии с меткой удаления.
    const localById = new Map(allSessions.map(session => [session.id, session]))
    const stats = { id: projectId, path: entry.path, removed: 0, removedIds: [] }
    let deletion
    try {
      deletion = planDeletions({
        home,
        config,
        projectId,
        projectPath: entry.path,
        previous,
        current,
        localIds,
        tombstones,
        mirrorView,
        childrenMissing,
        rules: rulesStore,
      })
    } catch (error) {
      deletion = undefined
      stats.error = error instanceof Error ? error.message : String(error)
    }
    const removedBefore = summary.removed
    if (deletion !== undefined) {
      // Сессия снова существует — её «надгробие» можно снять, если сессия
      // новее метки (присутствие копии само по себе слабее метки).
      for (const sessionId of deletion.staleTombstones) {
        const mark = tombstoneForSession(tombstones, sessionId)
        if (mark === undefined) continue
        if (!canDropTombstone(mark, await localSessionTimestamp(localById.get(sessionId)))) continue
        if (dropTombstone(tombstones, sessionId)) tombstonesDirty = true
      }
      // Защищённые правилом сессии не удаляются: строка «защищена правилом» в
      // отчёте, иначе кандидат просто исчез бы из плана без объяснения.
      const protectedRows = deletion.protectedByRule ?? []
      if (protectedRows.length > 0) {
        summary.protected += protectedRows.length
        for (const row of protectedRows) pushUnique(summary.protectedIds, row.id)
        summary.protectedByRule = [...summary.protectedByRule, ...protectedRows].slice(0, 100)
        stats.protected = protectedRows.length
        addWarning(summary, `защищено правилом: ${protectedRows.length}`)
      }
      if (deletion.warning !== undefined) {
        summary.warning = summary.warning === undefined ? deletion.warning : `${summary.warning}; ${deletion.warning}`
      }
      // M7: план заблокирован (каталог сессий недоступен) — поле в отчёте.
      if (deletion.blocked === true) {
        summary.blocked = true
        summary.blockedProjects.push({ id: projectId, reason: 'catalog-unavailable', warning: deletion.warning })
      }
      if (deletion.protectedLocalMirror.size > 0) {
        summary.localMirrorProtected = (summary.localMirrorProtected ?? 0) + deletion.protectedLocalMirror.size
      }
      if (deletion.orphansProtected.length > 0) {
        summary.orphansProtected = deletion.orphansProtected
        // Осиротевшие копии в зеркале защищены от удаления — причина в журнале.
        summary.orphans = (summary.orphans ?? 0) + deletion.orphansProtected.length
        summary.orphanIds = [
          ...new Set([...(summary.orphanIds ?? []), ...deletion.orphansProtected]),
        ].slice(0, 100)
      }
      // Для отчёта: насколько пачка большая относительно порогов и известных.
      summary.known = (summary.known ?? 0) + deletion.known
      if (deletion.overCount) summary.overCount = true
      if (deletion.overRatio) summary.overRatio = true
      summary.groups += deletion.groups.length
      summary.subagents = (summary.subagents ?? 0)
        + deletion.groups.reduce((total, group) => total + group.children.length, 0)
      let planned = deletion.planned
      if (expandedRequest !== undefined) {
        // Запрос расширен до группы: удаление родителя уносит и субагентов,
        // иначе на другом устройстве остались бы сироты.
        const requestedIds = new Set(expandedRequest.ids)
        planned = new Set([...planned].filter(sessionId => requestedIds.has(sessionId)))
        if (expandedRequest.groups.length > 0) {
          summary.requestedGroups = expandedRequest.groups.slice(0, 20)
        }
      }
      // M7: какое автоудаление остановил бы предохранитель. Подтверждённое
      // действие его обходит, но факт остаётся в отчёте — панель объясняет,
      // почему удалять пришлось вручную.
      const guardMarks = activeDeletionMarks(tombstones)
      const guardRoots = new Map([...planned].map(sessionId => [sessionId, deletionRootOf(guardMarks, sessionId)]))
      const wouldBlock = deletionGuardViolation({
        candidates: [...planned],
        rootBySession: guardRoots,
        marks: guardMarks,
        settings: deletionsConfig(config),
      })
      if (wouldBlock !== undefined) {
        summary.guard.wouldBlock = { reason: wouldBlock.reason, count: wouldBlock.count, details: wouldBlock.details }
      }
      // Подтверждение не обходит «воскрешение» и снятые метки: сессию с логом
      // новее удаления (и метку restored) не трогаем даже по явному запросу.
      for (const sessionId of [...planned]) {
        const mark = tombstoneForSession(tombstones, sessionId)
        if (mark !== undefined && !isActiveTombstone(mark)) {
          planned.delete(sessionId)
          summary.restoredSkipped += 1
          pushUnique(summary.restoredSkippedIds, sessionId)
          continue
        }
        const localSession = current.has(sessionId) ? localById.get(sessionId) : undefined
        if (localSession === undefined) continue
        const sessionTime = await localSessionTimestamp(localSession)
        if (!logNewerThanTombstone(mark, sessionTime)) continue
        planned.delete(sessionId)
        pushUnique(summary.revivedIds, sessionId)
        summary.revivedDetails.push({
          id: sessionId,
          reason: 'newer-log',
          markAt: typeof mark?.at === 'string' ? mark.at : '',
          logMtime: new Date(sessionTime).toISOString(),
        })
        // Метку снимаем: иначе следующий pull снова попытался бы удалить сессию.
        if (mark !== undefined && isActiveTombstone(mark)) {
          markRestored(tombstones, sessionId, { by: 'sync', at: Date.now(), device: config.deviceId })
          tombstonesDirty = true
        }
      }
      summary.revivedDetails = summary.revivedDetails.slice(0, 100)
      if (planned.size > 0) {
        // Предупреждение для панели: у удаляемого родителя есть дети.
        const parentWithChildren = []
        for (const sessionId of deletion.missing) {
          for (const childId of mirrorView.childrenByParent.get(sessionId) ?? []) {
            if (!parentWithChildren.includes(childId)) parentWithChildren.push(childId)
          }
        }
        const removedChildren = [...deletion.groupChildren.keys()].filter(childId => planned.has(childId))
        if (parentWithChildren.length > 0 || removedChildren.length > 0) {
          summary.parentWithChildren = [...new Set([...parentWithChildren, ...removedChildren])].slice(0, 50)
          const suffix = removedChildren.length > 0
            ? ` (уходят вместе, в карантин: ${removedChildren.length})`
            : ' (их копии остаются в зеркале)'
          summary.warning = `удаляется родитель с субагентами: ${summary.parentWithChildren.length}${suffix}`
        }
        const before = summary.removed
        if (await quarantinePlanned({
          config,
          projectId,
          planned,
          groupChildren: deletion.groupChildren,
          missing: deletion.missing,
          tombstones,
          summary,
        })) {
          tombstonesDirty = true
        }
        stats.removed = summary.removed - before
      }
    }
    // Удалённые сессии больше не считаются отправленными этим устройством,
    // остальные кандидаты остаются в состоянии — иначе следующий план их
    // потеряет и удаление не доедет до подтверждения.
    const projectRemovedIds = (summary.removedIds ?? []).slice(removedBefore)
    const nextState = new Set(previous)
    for (const sessionId of projectRemovedIds) nextState.delete(sessionId)
    state.projects[projectId] = [...nextState]
    stats.removedIds = projectRemovedIds
    summary.projects.push(stats)
    // Групповые счётчики: сколько разных групп ушло в карантин и сколько в них
    // было субагентов. Причина `children` остаётся в removedDetails.
    if (projectRemovedIds.length > 0) {
      summary.groupsDeleted += new Set(projectRemovedIds.map(sessionId => rootOf(mergedParentById, sessionId))).size
      summary.children += projectRemovedIds.filter(sessionId => mergedParentById.has(sessionId)).length
    }

    // Карантину — 30 дней: записи старше вычищаются при следующем прогоне.
    try {
      const purged = await purgeExpiredQuarantine(config.repoDir, projectId, tombstones)
      if (purged.length > 0) {
        summary.quarantinePurged = (summary.quarantinePurged ?? 0) + purged.length
        summary.quarantinePurgedIds = [...(summary.quarantinePurgedIds ?? []), ...purged].slice(0, 100)
        tombstonesDirty = true
      }
    } catch {
      // очистка необязательна
    }
  }

  await writeState(home, state)
  if (tombstonesDirty) {
    try {
      const written = await writeTombstones(config.repoDir, tombstones, { home })
      if (written.wasCorrupt === true) {
        summary.tombstonesWereCorrupt = true
        summary.tombstonesBackup = written.backup
      }
    } catch (error) {
      // Без меток удаление из зеркала не доедет до других устройств, а коммит
      // без них выглядел бы как успех. Останавливаемся: старый файл цел,
      // действие можно повторить.
      const failure = error instanceof Error ? error.message : String(error)
      summary.ok = false
      summary.errorKind = 'tombstones-write'
      summary.message = `удаление остановлено: ${failure}`
      summary.warning = summary.message
      return summary
    }
  }
  const localDetails = summary.localRemovedDetails ?? []
  summary.reasons = [...new Set([
    ...summary.removedDetails.map(item => item.reason),
    ...localDetails.map(item => item.reason),
    ...(summary.orphans > 0 ? [ORPHAN_REASON] : []),
  ])]
  summary.by = [...new Set([
    ...summary.removedDetails.map(item => item.by),
    ...localDetails.map(item => item.by),
  ].filter(Boolean))]
  // Журнал причин: сколько детей ушло вместе с родителем и сколько сирот
  // защищено. Коды те же, что в removedDetails, — панель не разбирает текст.
  summary.reasonCounts = {
    children: summary.children ?? 0,
    orphan: summary.orphans ?? 0,
  }
  if (summary.removed === 0) {
    if ((summary.localRemoved ?? 0) > 0) {
      summary.message = `в локальный архив убрано сессий: ${summary.localRemoved}`
      return summary
    }
    summary.message = 'удалять нечего: кандидатов нет или они защищены'
    return summary
  }
  const result = await remote.commit(message ?? `dsh-sync: prune ${summary.removed} session(s) by owner (${config.deviceId})`, { logConflictPolicy: 'ours' })
  summary.committed = result.committed
  summary.pushedToRemote = result.pushed
  summary.message = `в карантин отправлено сессий: ${summary.removed}`
    + ((summary.localRemoved ?? 0) > 0 ? `; локально убрано: ${summary.localRemoved}` : '')
  return summary
}

export async function pull({ home, config, project, dryRun = false, dshVersion, appendOptions, skipRemoteSync = false }) {
  // Копии, созданные при развилке: их надо привязать к тому же рабочему
  // пространству, что и исходную сессию (см. pullWorkspace ниже).
  const forkAttach = []
  // Свежие ручные пометки — до синхронизации дерева зеркала (см. push).
  const initialTombstones = await readTombstones(config.repoDir)
  const pendingManual = pendingManualTombstones(initialTombstones)
  const preservedTombstones = snapshotTombstones(initialTombstones)
  // Полная сверка резерва уже синхронизировала кеш с облаком — повторный
  // обход WebDAV внутри приёма не нужен (он удваивал время и упирался в лимит).
  if (skipRemoteSync !== true) {
    const remote = await createRemote(config)
    const fetched = await remote.sync()
    if (fetched === false && config.remote) {
      // Пустой репозиторий (ещё нет ветки) — это не ошибка: принимать нечего.
      const probe = await git(config.repoDir, ['ls-remote', '--heads', config.remote], { allowFailure: true })
      if (probe.code !== 0 || probe.stdout.trim() !== '') {
        throw new Error('не удалось получить удалённую ветку (проверьте remote и доступ)')
      }
    }
  }

  // Ledger — источник истины об удалении: после fetch/reset безусловно
  // применяем его к локальным копиям и зеркалу (без карантина, без mtime).
  // Битая запись журнала останавливает приём: fail-closed.
  const ledgerApplied = await applyLedgerDeletions({ home, config, now: Date.now(), dryRun })
  if (ledgerApplied.ok !== true && ledgerApplied.code === 'ledger/corrupt') {
    throw new Error('журнал удалений повреждён — приём остановлен, ничего не удалено и не импортировано')
  }

  const local = await listLocalSessions(home)
  // Страховка workspace.json (инцидент 01.12): снимок «что привязано» до
  // приёма. После приёма id объединяются со снимком (только union, ничего не
  // удаляем). В dry-run файл не трогаем вообще — даже не читаем лишнего.
  const workspaceSnapshot = dryRun || config.workspace?.enabled === false
    ? undefined
    : await snapshotWorkspaceStore(home)
  // Умолчания рабочих пространств материализуются до решения «принимать или
  // пропустить»: иначе сессия из «локального» пространства приехала бы сюда.
  const modes = (await applyWorkspaceDefaults(home)).modes
  const summary = {
    projects: [],
    imported: 0,
    updated: 0,
    conflicts: 0,
    unchanged: 0,
    ahead: 0,
    locked: 0,
    // P2-дельта (append-only): сколько принятых логов дописано хвостом, сколько
    // байт записано и сколько сэкономлено относительно полной перезаписи.
    // `appendFallbacks` — хвост дописать не удалось, сработала полная запись.
    appendUsed: 0,
    appendedBytes: 0,
    appendSavedBytes: 0,
    appendFallbacks: 0,
    unknownProjects: [],
    localSkipped: 0,
    // Журнал: сколько сессий и субагентов принято и каких детей не хватает.
    sessions: 0,
    subagents: 0,
    childrenMissing: [],
    // Групповые счётчики приёма: сколько групп приехало, сколько в них детей,
    // сколько групп убрано по меткам и сколько детей осталось без родителя.
    groups: 0,
    children: 0,
    groupsDeleted: 0,
    childrenDeleted: 0,
    orphans: 0,
    childrenQuarantined: 0,
    // M7: «воскрешение» (лог новее метки) и остановленное автоудаление.
    revivedIds: [],
    revivedDetails: [],
    deletionsBlocked: undefined,
    pendingDeletions: undefined,
    // Правила сессий: что приём не стал применять молча (ownerDevice,
    // forbidFork), что объявлено локальным и что переросло лимит maxMb.
    ruleFields: [],
    rules: emptyRuleSummary(),
    // P1-4: пустые копии из зеркала не импортируются — не создаём новую
    // «Без названия» локально. `ids` — что именно пропущено.
    blank: {
      skipped: 0,
      quarantined: 0,
      ids: [],
      hours: normalizeBlankQuarantineHours(config.blankQuarantineHours),
    },
  }
  summary.ledger = {
    deleted: ledgerApplied.deleted,
    deletedIds: ledgerApplied.deletedIds.slice(0, 100),
    cascadeIds: ledgerApplied.cascadeIds.slice(0, 100),
    mirrorDeleted: ledgerApplied.mirrorDeleted.length,
    ...(ledgerApplied.ok === true ? {} : { code: ledgerApplied.code ?? 'ledger/apply-failed', failed: ledgerApplied.failed.slice(0, 20) }),
  }
  const meta = await readMeta(config.repoDir)
  // Индекс, кто отправил последнюю версию каждой сессии (ADR: provenance).
  // Старое зеркало без файла читается как пустой индекс.
  const provenance = await readProvenance(config.repoDir)
  const pulledByDevice = new Map()
  const ledger = await readLedger(home)
  // Индекс происхождения мог появиться после обновления плагина: дополняем
  // старые синхронизированные записи, чтобы метки были видны и у прежних
  // сессий, а не только у пришедших после релиза.
  if (!dryRun) backfillLedgerProvenance(ledger, provenance, { ownDeviceId: config.deviceId })
  const state = await readState(home)
  const tombstones = await readTombstones(config.repoDir)
  const syncLedger = await readSyncLedger({ home, repoDir: config.repoDir, throwOnCorrupt: !dryRun })
  // Ledger не дублируется в tombstones.json: старая модель отменена.
  // Объявления «локальная навсегда» из зеркала текущего приёма. Нужны, чтобы
  // отличить действующее обещание made-local от осиротевшей метки, которую
  // могло вернуть старое устройство со своим устаревшим домашним реестром.
  const localOnlyDeclarations = await readLocalOnly(config.repoDir)
  // Объявления из зеркала действуют и при прямом pull без host-подготовки:
  // объявленную сессию не принимаем и не трогаем локальную копию.
  const effectiveModes = withLocalOnlyModes(modes, localOnlyDeclarations)
  let tombstonesDirty = false
  if (tombstones.unreadable === true) {
    throw new Error(`не удалось прочитать tombstones.json перед приёмом: ${tombstones.error ?? 'read error'}`)
  }
  if (tombstones.corrupt === true) {
    // Битый файл при приёме не коммитим и не считаем «пустым» молча: пишем
    // валидный файл (writeTombstones сначала сделает бэкап) и предупреждаем.
    tombstonesDirty = true
    summary.tombstonesCorrupt = { message: tombstones.error ?? 'tombstones.json повреждён' }
    addWarning(summary, 'tombstones.json повреждён: метки не прочитаны, файл будет заменён (копия — в бэкапе)')
  }
  // Вернуть в файл ручные пометки, которые fetch+reset мог затёрть: иначе
  // следующая отправка записала бы удаление как автоматическое (prune/sync).
  // Модель tombstones отменена: ledger — источник истины, файл не воскрешаем.
  const mergedManual = 0
  const mergedPreserved = 0
  if ((mergedManual > 0 || mergedPreserved > 0 || tombstonesDirty) && !dryRun) {
    try {
      const written = await writeTombstones(config.repoDir, tombstones, { home })
      if (written.wasCorrupt === true || summary.tombstonesCorrupt !== undefined) {
        summary.tombstonesWereCorrupt = true
        summary.tombstonesBackup = written.backup
      }
      tombstonesDirty = false
    } catch (error) {
      // Запись — страховка для следующей отправки; приём продолжается, но о
      // неудаче говорим: молча терять метки нельзя.
      summary.tombstonesError = error instanceof Error ? error.message : String(error)
      addWarning(summary, `tombstones.json не записан: ${summary.tombstonesError}`)
    }
  }
  summary.mirrorProjects = Object.entries(meta.projects ?? {}).map(([id, info]) => ({ id, title: info?.title ?? id }))

  // Сверка версий: зеркало в более новом формате логов старому приложению
  // отдавать нельзя — такие логи оно не прочитает (или прочитает неверно).
  // Формат берём из фактических метаданных: dsh.format или projects.version.
  const localVersion = dshVersion ?? await detectDshVersion()
  const mirrorFormat = readMirrorFormat(meta)
  if (mirrorFormat !== undefined && mirrorFormat > LOG_FORMAT) {
    summary.ok = false
    summary.errorKind = 'format'
    summary.format = mirrorFormat
    summary.supportedFormat = LOG_FORMAT
    summary.message = `зеркало использует более новый формат логов (v${mirrorFormat}, поддерживается v${LOG_FORMAT}) — приём пропущен, обновите DSH`
    summary.warning = summary.message
    return summary
  }
  const mirrorVersion = typeof meta?.dsh?.version === 'string' ? meta.dsh.version : ''
  if (mirrorVersion !== '' && localVersion !== undefined && compareVersions(mirrorVersion, localVersion) > 0) {
    summary.warning = `зеркало синхронизировалось более новой версией DSH (${mirrorVersion}, у вас ${localVersion}) — обновите DSH, чтобы не пропустить изменения`
  }

  // Правила сессий (задача 22): приём решает по ним, что нельзя перезаписывать
  // молча (ownerDevice, forbidFork), что объявлено локальным (syncMode) и что
  // переросло maxMb. Копию из зеркала профиля вливаем до решений: правило,
  // заданное на другом устройстве, должно действовать и здесь. На dry-run
  // ничего не пишем — только читаем и сливаем в памяти.
  let rulesStore = await readSessionRules(home)
  let ruleConflicts = []
  if (config.profile?.enabled !== false) {
    if (dryRun) {
      try {
        const incoming = await readRulesProfile({ repoDir: config.repoDir })
        if (incoming !== undefined) {
          const merged = mergeSessionRules(rulesStore, incoming)
          rulesStore = merged.rules
          ruleConflicts = merged.conflicts
        }
      } catch {
        // правила необязательны: приём продолжается с локальными
      }
    } else {
      try {
        const merged = await mergeRulesFromProfile({ home, repoDir: config.repoDir })
        rulesStore = merged.rules
        ruleConflicts = merged.conflicts ?? []
      } catch {
        // работаем с локальными правилами
      }
    }
  }

  const configured = new Set(Object.keys(config.projects))
  const mirrorRoot = join(config.repoDir, 'sessions')
  const projectDirs = existsSync(mirrorRoot) ? await readdir(mirrorRoot, { withFileTypes: true }) : []
  for (const entry of projectDirs) {
    if (entry.isDirectory() && !configured.has(entry.name)) summary.unknownProjects.push(entry.name)
  }
  // Копии удалённых сессий, снова появившиеся в зеркале: их вернём в карантин
  // после приёма (иначе «удаление везде» не доедет до других устройств).
  const resurrected = new Set()
  // Метки, ставшие restored из-за «воскрешения»: пишем их после fetch+reset,
  // иначе сброс дерева зеркала стёр бы защиту от повторного автоудаления.
  const restoredMarks = new Map()
  // Что остановил предохранитель: эти id не отправляем на автоматическое
  // «повторно применить метки» — иначе guard обходился бы внутри того же pull.
  const blockedDeletionIds = new Set()
  // Пути логов, записанных этим приёмом: два проекта могут смотреть на один
  // локальный bucket, и одна и та же сессия из двух зеркал не должна
  // импортироваться дважды (счётчики и журнал вводили бы в заблуждение).
  const writtenThisRun = new Set()
  // Индекс «другие зеркала» для кросс-зеркального выбора копии (инцидент
  // 01.12): «id сессии → запись» по каждому чужому проекту, лениво и один раз
  // за приём. В dry-run не строится — там ничего не пишем и выбор не нужен.
  const otherProjectIds = projectEntries(config).map(([id]) => id)
  const otherMirrorIndex = new Map()
  const lookupOtherMirror = (otherId) => {
    if (!otherMirrorIndex.has(otherId)) {
      otherMirrorIndex.set(
        otherId,
        listMirrorSessions(config.repoDir, otherId)
          .then(sessions => new Map(sessions.map(session => [session.id, session])))
          .catch(() => new Map()),
      )
    }
    return otherMirrorIndex.get(otherId)
  }

  // P0-4: проверка целостности импортируемого лога. sha256 байтов лога из
  // зеркала сверяется с `logHash` из зеркального `session.json`; при
  // расхождении копия не попадает в рабочий стор, а уходит в карантин проверки
  // (см. lib/verify.mjs) и попадает в summary.verify + предупреждение.
  // Нет logHash — старое зеркало: пропускаем без ошибки, как `dsh-sync verify`.
  const verifyStats = () => {
    summary.verify ??= { checked: 0, ok: 0, skipped: 0, mismatched: [], mismatchedCount: 0, warnings: [], quarantined: [] }
    return summary.verify
  }
  // Центр конфликтов: битая копия из зеркала — тоже конфликт (kind
  // 'integrity'), но локальные данные целы. В summary.conflicts (число
  // расхождений версий) не входит: у повреждения свой счётчик verify.
  const noteIntegrityConflict = (remoteSession, projectId, message) => {
    summary.conflictDetails ??= []
    if (summary.conflictDetails.some(item => item?.id === remoteSession.id && item?.projectId === projectId && item?.kind === 'integrity')) return
    summary.conflictDetails.push({
      id: remoteSession.id,
      projectId,
      kind: 'integrity',
      message,
      localTail: 0,
      remoteTail: Math.max(0, Number(remoteSession?.size ?? 0) || 0),
    })
  }
  const checkIncomingIntegrity = async (remoteSession, projectId) => {
    if (dryRun) return true
    const stats = verifyStats()
    let expected = ''
    try {
      expected = await readMirrorLogHash(config.repoDir, projectId, remoteSession.id)
    } catch {
      expected = ''
    }
    if (expected === '') {
      stats.skipped += 1
      return true
    }
    let bytes
    try {
      bytes = remoteSession.bytes
    } catch (error) {
      const message = `лог из зеркала не читается — сессия не принята: ${remoteSession.id} (${projectId}): ${error instanceof Error ? error.message : String(error)}`
      stats.mismatchedCount += 1
      if (stats.mismatched.length < 100) stats.mismatched.push({ id: remoteSession.id, projectId, expected, actual: '', unreachable: true })
      if (!stats.warnings.includes(message)) stats.warnings.push(message)
      noteIntegrityConflict(remoteSession, projectId, message)
      addWarning(summary, message)
      return false
    }
    const actual = logHashOf(bytes)
    stats.checked += 1
    if (actual === expected) {
      stats.ok += 1
      return true
    }
    const message = `лог из зеркала повреждён (нет совпадения с logHash) — сессия не принята: ${remoteSession.id} (${projectId})`
    stats.mismatchedCount += 1
    if (stats.mismatched.length < 100) {
      stats.mismatched.push({ id: remoteSession.id, projectId, expected, actual, size: bytes.length })
    }
    if (!stats.warnings.includes(message)) stats.warnings.push(message)
    noteIntegrityConflict(remoteSession, projectId, message)
    addWarning(summary, message)
    try {
      const dir = await quarantineIncomingLog({ home, projectId, sessionId: remoteSession.id, bytes, expected, actual })
      stats.quarantined.push({ id: remoteSession.id, projectId, dir })
    } catch (error) {
      addWarning(summary, `повреждённую копию не удалось положить в карантин проверки: ${error instanceof Error ? error.message : String(error)}`)
    }
    return false
  }

  for (const [projectId, entry] of pullProjects(config, project)) {
    const remoteSessionsAll = await listMirrorSessions(config.repoDir, projectId)
    // Ledger безусловен: удалённые id (и их субагенты) не импортируются,
    // даже если старая копия ещё лежит в зеркале другого устройства.
    const ledgerGone = ledgerDeletedPredicate(syncLedger, remoteSessionsAll)
    const remoteSessions = remoteSessionsAll.filter(session => !ledgerGone(session))
    if (remoteSessions.length !== remoteSessionsAll.length) {
      summary.ledgerSkipped = (summary.ledgerSkipped ?? 0) + (remoteSessionsAll.length - remoteSessions.length)
    }
    // Группы «родитель + субагенты»: приём идёт от родителей к детям, а
    // локальные режимы наследуются группой.
    const remoteGroups = groupsOf(remoteSessions)
    const orderedSessions = orderParentsFirst(remoteSessions, remoteGroups)
    const remoteModes = resolveGroupModes(effectiveModes, remoteSessions, remoteGroups)
    // Правила приёма: наследование идёт по связям зеркала, чтобы ребёнок без
    // своего правила вёл себя как родитель (в т.ч. ownerDevice и syncMode).
    const resolvedRules = resolveRulesForSessions({
      rules: rulesStore,
      sessions: remoteSessions,
      groups: remoteGroups,
      workspaceId: projectId,
      deviceId: config.deviceId,
    })
    const stats = {
      id: projectId,
      path: entry.path,
      imported: 0,
      updated: 0,
      conflicts: 0,
      unchanged: 0,
      ahead: 0,
      locked: 0,
      appendUsed: 0,
      appendedBytes: 0,
      appendSavedBytes: 0,
      appendFallbacks: 0,
      subagents: 0,
      childrenMissing: [],
      groups: 0,
      children: 0,
      orphans: 0,
      childrenQuarantined: 0,
      childrenQuarantinedIds: [],
    }

    // Сессии, которые это устройство раньше отправляло, но локально их уже нет:
    // их удалили, а отправка ещё не прошла. Импортировать обратно нельзя —
    // иначе удаление никогда не доедет, а сессия «воскреснет».
    const tracked = new Set(state.projects?.[projectId] ?? [])
    const projectLocal = sessionsOfProject(local, entry.path)
    const localIds = new Set(projectLocal.map(session => session.id))
    const localGroups = groupsOf(projectLocal)
    const localModes = resolveGroupModes(effectiveModes, projectLocal, localGroups)
    // Родители, которые уже приехали (или уже лежат локально): их субагентов
    // нельзя терять из-за ожидания удаления.
    const arrived = new Set()
    const remoteIds = new Set(remoteSessions.map(session => session.id))
    const isRemoteLocal = sessionId => remoteModes.localIds.has(normalizeSessionId(sessionId))
    // Свои метки и каскад по группе: ребёнок удалённого родителя не
    // импортируется — он уходит в карантин вместе с родителем (reason children).
    const deletionMarks = activeDeletionMarks(tombstones, isRemoteLocal)
    const inheritedDeletion = groupDeletionCascade(remoteGroups.childrenByParent, deletionMarks, isRemoteLocal)
    const importedRoots = new Set()
    const quarantineRoots = new Set()
    // «Воскрешение»: копия удалённой сессии снова лежит в зеркале — её вернут
    // в карантин отдельным подтверждённым проходом после приёма.
    const mirrorIds = remoteIds

    for (const remoteSession of orderedSessions) {
      try {
      const origin = provenanceEntryOf(provenance, remoteSession.id)
      // P1-4: пустая копия из зеркала не импортируется. Раньше она возвращалась
      // на устройство как «Без названия» и снова уезжала в push. Считаем такие
      // копии отдельно, чтобы панель объяснила пропуск, а не молчала.
      if (Number(remoteSession.size) <= BLANK_MAX_LOG_BYTES) {
        let blankCopy = false
        try {
          blankCopy = isBlankSession({ bytes: remoteSession.bytes })
        } catch {
          // нечитаемая копия обрабатывается обычным путём (ошибка в summary)
          blankCopy = false
        }
        if (blankCopy) {
          summary.blank.skipped += 1
          if (summary.blank.ids.length < 100) summary.blank.ids.push(remoteSession.id)
          stats.blankSkipped = (stats.blankSkipped ?? 0) + 1
          continue
        }
      }
      // Локальная сессия и дети локального родителя не принимаются из зеркала:
      // режим «локальная» — обещание, что данные живут только здесь.
      if (remoteModes.localIds.has(normalizeSessionId(remoteSession.id))) {
        stats.localSkipped = (stats.localSkipped ?? 0) + 1
        continue
      }
      // archive-пресет объявляет сессию локальной правилом: копия в зеркале на
      // этом устройстве не применяется (данные должны жить только здесь).
      const rule = resolvedRules.get(normalizeRuleId(remoteSession.id))
      if (rule?.syncMode === 'local') {
        stats.ruleLocalSkipped = (stats.ruleLocalSkipped ?? 0) + 1
        summary.rules.localSkipped += 1
        pushUnique(summary.rules.localSkippedIds, remoteSession.id)
        continue
      }
      const parentId = remoteGroups.parentById.get(remoteSession.id) ?? ''
      const parentInSource = parentId !== '' && mirrorIds.has(parentId)
      const parentHere = parentId !== '' && (arrived.has(parentId) || localIds.has(parentId))
      // Унаследованная метка родителя: импорт не нужен, ребёнок удалён группой.
      // Каскад хранит канонические id, поэтому ищем по канону.
      const inheritedOwner = inheritedDeletion.get(normalizeSessionId(remoteSession.id))
      if (inheritedOwner !== undefined) {
        stats.childrenQuarantined = (stats.childrenQuarantined ?? 0) + 1
        if (stats.childrenQuarantinedIds.length < 100) stats.childrenQuarantinedIds.push(remoteSession.id)
        quarantineRoots.add(rootOf(remoteGroups.parentById, inheritedOwner))
        summary.pendingDeletion = (summary.pendingDeletion ?? 0) + 1
        continue
      }
      if (tracked.has(remoteSession.id) && !localIds.has(remoteSession.id)) {
        // Исключение — субагент, чей родитель приехал или уже лежит локально:
        // иначе ребёнок «потерялся» бы, хотя родитель жив.
        if (!parentHere) {
          stats.pendingDeletion = (stats.pendingDeletion ?? 0) + 1
          continue
        }
      }
      // Метка удаления сильнее присутствия копии: принимать сессию можно,
      // только если она реально новее метки. `made-local` не воскресает никогда:
      // сессия обещана этому устройству и из зеркала обратно не приезжает.
      const mark = tombstoneForSession(tombstones, remoteSession.id)
      // Самовосстановление: made-local без объявления в local-only.json —
      // осиротевшая метка (например, старое устройство вернуло её после
      // «Сделать облачной»). Раз в зеркале есть сама облачная копия, а
      // действующего обещания нет, метка устарела и не должна блокировать приём.
      const orphanMadeLocal = mark?.reason === 'made-local'
        && localOnlyDeclarations.updatedAt !== ''
        && !isDeclaredLocalOnly(localOnlyDeclarations, remoteSession.id)
      if (orphanMadeLocal && !dryRun && dropTombstone(tombstones, remoteSession.id)) {
        tombstonesDirty = true
        summary.orphanMadeLocalDropped = (summary.orphanMadeLocalDropped ?? 0) + 1
      }
      if (mark !== undefined && isActiveTombstone(mark) && !orphanMadeLocal) {
        const remoteCreatedAt = typeof remoteSession.header?.createdAt === 'number'
          ? remoteSession.header.createdAt
          : headerOf(remoteSession.bytes)?.createdAt
        if (!canDropTombstone(mark, sessionTimestamp({ createdAt: remoteCreatedAt }))) {
          stats.pendingDeletion = (stats.pendingDeletion ?? 0) + 1
          // Метка субагента (children + parent): это удаление группы, а не
          // одиночная удержанная копия.
          if (typeof mark.parent === 'string' && mark.parent !== '') {
            stats.childrenQuarantined = (stats.childrenQuarantined ?? 0) + 1
            if (stats.childrenQuarantinedIds.length < 100) stats.childrenQuarantinedIds.push(remoteSession.id)
            quarantineRoots.add(rootOf(remoteGroups.parentById, mark.parent))
          }
          continue
        }
        // Сессия новее метки — удаление устарело, пометку снимаем.
        if (!dryRun && dropTombstone(tombstones, remoteSession.id)) tombstonesDirty = true
      }
      // Ребёнка не импортируем без родителя: порядок «сначала родитель, затем
      // дети» обязателен. Родителя нет в источнике — это сирота: импортируем и
      // помечаем orphan, чтобы её не удалили как потерянную.
      const orphan = parentId !== '' && !parentInSource && !parentHere
      if (parentId !== '' && !parentHere && parentInSource) {
        // Родитель есть в зеркале, но пока не приехал (занят/ошибка/ждёт
        // удаления): не создаём локальную сироту, повторим в следующий приём.
        stats.waitingParent = (stats.waitingParent ?? 0) + 1
        stats.waitingParentIds ??= []
        if (stats.waitingParentIds.length < 100) stats.waitingParentIds.push(remoteSession.id)
        continue
      }
      // Существующая локальная копия могла быть создана в другой форме id
      // (legacy prefixed): пишем в неё, а не плодим второй каталог.
      const localDir = findLocalSessionDirAny(home, entry.path, remoteSession.id)
        ?? localSessionDir(home, entry.path, remoteSession.id)
      const localPath = join(localDir, 'session.v4.jsonl.zstd')
      // Один путь — несколько зеркал (writable + pullOnly): сессия могла быть
      // записана этим же приёмом из другого проекта. Второй раз не пишем и не
      // считаем её принятой дважды — счётчики и журнал не должны раздуваться.
      if (writtenThisRun.has(localPath)) {
        stats.unchanged += 1
        arrived.add(remoteSession.id)
        continue
      }
      const localBytes = existsSync(localPath) ? await readFile(localPath) : undefined

      if (isLocked(localDir)) {
        stats.locked += 1
        continue
      }

      const write = async (bytes, options = {}) => {
        if (dryRun) return
        await mkdir(localDir, { recursive: true })
        // Бэкап перед ЛЮБОЙ перезаписью существующего локального лога
        // (инцидент 01.12): import-замена, fast-forward и всё остальное, что
        // пишет поверх. Копия нужна, даже если лог кажется «старым».
        const previous = existsSync(localPath) ? await readFile(localPath) : undefined
        if (previous !== undefined) {
          await backupLog(home, projectId, remoteSession.id, previous, config)
        }
        // P2-дельта: если удалённый лог после remap начинается с текущего
        // локального байт-в-байт, дописываем только хвост (бэкап уже сделан).
        // Итоговый файл обязан быть байт-в-байт равен полной записи; при любой
        // ошибке/расхождении длины — fallback на полную атомарную запись.
        const plan = appendPlan(previous, bytes)
        if (plan.append) {
          const appended = await appendLogTail(localPath, plan.prefixLength, plan.tail, appendOptions)
          if (appended.ok) {
            stats.appendUsed += 1
            stats.appendedBytes += appended.appendedBytes
            stats.appendSavedBytes += plan.savedBytes
          } else {
            stats.appendFallbacks += 1
            await writeLogAtomic(localPath, bytes)
          }
        } else {
          await writeLogAtomic(localPath, bytes)
        }
        writtenThisRun.add(localPath)
        // Кеш проекций DSH — источник названия для холодного списка. При
        // fast-forward старые строки остаются верными (лог только дописан),
        // поэтому сохраняем их и обновляем title/метаданные. При импорте или
        // замене лога оставляем только безопасные свёртки: иначе список снова
        // показывал бы «Без названия» до открытия сессии.
        const writtenHeader = headerOf(bytes)
        try {
          await writeProjectionCacheAfterWrite({
            home,
            sessionId: typeof writtenHeader?.id === 'string' && writtenHeader.id !== '' ? writtenHeader.id : remoteSession.id,
            bytes,
            header: writtenHeader,
            keepRows: options.keepRows === true && previous !== undefined,
          })
        } catch {
          // кеш производный: его сбой не должен отменять приём сессии
        }
        try {
          const fileStat = await stat(localPath)
          const pullAt = new Date().toISOString()
          markSynced(ledger, remoteSession.id, fileStat, origin === undefined
            ? null
            : { direction: 'pull', deviceId: origin.deviceId, at: pullAt, sourceAt: origin.at })
          if (origin !== undefined) {
            pulledByDevice.set(origin.deviceId, (pulledByDevice.get(origin.deviceId) ?? 0) + 1)
          }
        } catch {
          // не удалось отметить — не критично
        }
      }

      if (localBytes === undefined) {
        // Кросс-зеркальный выбор копии (инцидент 01.12): локального файла нет,
        // а тот же session id мог лежать в нескольких проектах зеркала.
        // Принимаем самую полную копию, а не первую попавшуюся. В dry-run
        // лишнего не читаем: ничего не пишем, а выбор копии не нужен.
        const incoming = dryRun
          ? { projectId, bytes: remoteSession.bytes, size: remoteSession.size, events: 0, switched: false }
          : await resolveImportCopy({ projectId, remoteSession, otherProjectIds, lookupProject: lookupOtherMirror })
        const incomingBytes = incoming.bytes
        // D2: дедупликация при импорте. Если копия этой сессии уже лежит
        // локально под другим id — вторую не создаём, в журнале причина
        // `duplicate`. Ошибка чтения лога не отменяет обычный импорт.
        // R3: форк — осознанная ветка, а не копия: его принимаем без проверки
        // на дубль, иначе ветка молча «склеится» с родителем.
        const incomingFork = isForkLog(incomingBytes)
        let duplicate
        try {
          if (!incomingFork) {
            const identity = computeSessionIdentity({ bytes: incomingBytes, projectId })
            const found = findDuplicateAmongLogs({
              sessions: projectLocal,
              identity,
              projectId,
              id: remoteSession.id,
            })
            if (found !== undefined) {
              const localCopy = projectLocal.find(session => session.id === found.id)
              if (localCopy !== undefined && sameSessionCopy(localCopy, identity, incomingBytes, projectId)) {
                duplicate = { id: found.id, match: 'contentHash' }
              }
            }
          }
        } catch {
          duplicate = undefined
        }
        if (duplicate !== undefined) {
          stats.duplicatesSkipped = (stats.duplicatesSkipped ?? 0) + 1
          stats.duplicateIds ??= []
          stats.duplicateIds.push(remoteSession.id)
          summary.duplicatesSkipped = (summary.duplicatesSkipped ?? 0) + 1
          summary.duplicateIds ??= []
          if (summary.duplicateIds.length < 100) {
            summary.duplicateIds.push({
              id: remoteSession.id,
              duplicateOf: duplicate.id,
              match: duplicate.match,
              projectId,
            })
          }
          summary.duplicateReasons = ['duplicate']
          // Копия родителя уже есть локально под другим id: его дети не
          // должны ждать вечно «неприехавшего» родителя.
          arrived.add(remoteSession.id)
          continue
        }
        // Поля правила — в отчёт: владелец/лимит видны и у принятой копии.
        // P0-4: сначала сверка sha256 с logHash — битая копия не импортируется.
        // Сверяем выбранную копию с хешем её же проекта: чужая копия проверяется
        // по собственному session.json, а не по хешу текущего проекта.
        if (!await checkIncomingIntegrity({ id: remoteSession.id, bytes: incomingBytes }, incoming.projectId)) {
          stats.verifyMismatched = (stats.verifyMismatched ?? 0) + 1
          continue
        }
        noteRuleField(summary, rule, { bytes: incoming.size, deviceId: config.deviceId })
        await write(remapTo(incomingBytes, entry.path))
        if (incoming.switched) {
          // Видно в панели и журнале: вместо копии текущего зеркала принята
          // более полная из другого — иначе «тихий» выбор выглядел бы как
          // обычный импорт.
          summary.crossMirrorChosen ??= []
          summary.crossMirrorChosen.push({
            id: remoteSession.id,
            fromProject: incoming.projectId,
            project: projectId,
            size: incoming.size,
            events: incoming.events,
          })
          summary.crossMirrorChosenCount = (summary.crossMirrorChosenCount ?? 0) + 1
          addWarning(
            summary,
            `копия сессии ${remoteSession.id} взята из зеркала «${incoming.projectId}»: там полнее `
            + `(${incoming.events} событий, ${incoming.size} байт), чем в «${projectId}»`,
          )
        }
        stats.imported += 1
        summary.importedIds ??= []
        summary.importedIds.push(remoteSession.id)
        arrived.add(remoteSession.id)
        importedRoots.add(rootOf(remoteGroups.parentById, remoteSession.id))
        if (orphan) {
          stats.orphans = (stats.orphans ?? 0) + 1
          stats.orphanIds ??= []
          if (stats.orphanIds.length < 100) stats.orphanIds.push(remoteSession.id)
        }
        if (remoteGroups.parentById.has(remoteSession.id)) stats.subagents += 1
        continue
      }

      let localTail
      let remoteTail
      try {
        localTail = tailOf(localBytes)
        remoteTail = tailOf(remoteSession.bytes)
      } catch (error) {
        // Это не конфликт версий, а нечитаемый лог: показываем причину.
        summary.errors ??= []
        summary.errors.push({ id: remoteSession.id, message: error instanceof Error ? error.message : String(error) })
        continue
      }

      // Сравнение потоков событий без seq и ссылок на seq: перенумерованный
      // (после ремонта/переупаковки) тот же поток — не развилка.
      const relation = logRelation(localBytes, remoteSession.bytes)
      if (relation === 'same') {
        stats.unchanged += 1
        continue
      }
      // ownerDevice защищает сессию от ЧУЖОЙ ЗАПИСИ (push/удаления), а не от
      // чтения. Семантика:
      //  - на устройстве-владельце любое удалённое изменение, которого владелец
      //    не делал, — конфликт (лог изменён не владельцем);
      //  - на не-владельце владелец авторитетен: его обновление принимаем даже
      //    при развилке (локальная чужая ветка уйдёт в бэкап перед записью),
      //    чтобы DSH JOB/HOME читались на второй машине.
      const localAhead = relation === 'localAhead'
      const remoteChanged = !localAhead
      const ownerDevice = rule?.ownerDevice
      const ownerRule = ownerDevice !== undefined && ownerDevice !== ''
      if (ownerRule && ownerDevice === config.deviceId && remoteChanged) {
        noteRuleField(summary, rule, { bytes: remoteSession.size, deviceId: config.deviceId })
        const message = `правило: лог изменён не владельцем — изменение не применено (${remoteSession.id})`
        stats.ruleConflicts = (stats.ruleConflicts ?? 0) + 1
        summary.conflicts += 1
        summary.rules.foreignChanges = (summary.rules.foreignChanges ?? 0) + 1
        summary.rules.foreignChangeIds ??= []
        pushUnique(summary.rules.foreignChangeIds, remoteSession.id)
        pushRuleMessage(summary.rules, message)
        summary.conflictDetails ??= []
        summary.conflictDetails.push({
          id: remoteSession.id,
          // Проект конфликта: по нему бейдж строки понимает, что расхождение
          // в pullOnly-зеркале (старая копия HOME) — не повод её красить.
          projectId,
          kind: 'rule-owner',
          ownerDevice,
          ruleSource: rule.ruleSource,
          message,
          localTail: localTail.length,
          remoteTail: remoteTail.length,
        })
        addWarning(summary, message)
        continue
      }
      if (ownerRule && ownerDevice !== config.deviceId && relation === 'cloudAhead') {
        // Не-владелец: версию владельца из зеркала применяем только когда
        // локальный лог — её префикс (владелец просто дописал). Если обе
        // стороны дописали разное, ниже сработает обычный конфликт: чужой
        // хвост событий нельзя молча затирать даже версией владельца.
        if (!await checkIncomingIntegrity(remoteSession, projectId)) {
          stats.verifyMismatched = (stats.verifyMismatched ?? 0) + 1
          continue
        }
        noteRuleField(summary, rule, { bytes: remoteSession.size, deviceId: config.deviceId })
        await write(remapTo(remoteSession.bytes, entry.path))
        stats.updated += 1
        summary.rules.ownerApplied = (summary.rules.ownerApplied ?? 0) + 1
        summary.rules.ownerAppliedIds ??= []
        pushUnique(summary.rules.ownerAppliedIds, remoteSession.id)
        arrived.add(remoteSession.id)
        importedRoots.add(rootOf(remoteGroups.parentById, remoteSession.id))
        if (orphan) {
          stats.orphans = (stats.orphans ?? 0) + 1
          stats.orphanIds ??= []
          if (stats.orphanIds.length < 100) stats.orphanIds.push(remoteSession.id)
        }
        if (remoteGroups.parentById.has(remoteSession.id)) stats.subagents += 1
        continue
      }
      // notifyForeignAppend (пресет control): чужое дополнение лога не
      // блокируем, но сообщаем — это не «изменение владельцем».
      if (rule?.notifyForeignAppend === true && relation === 'cloudAhead') {
        const message = `правило: лог дополнен другим устройством (${remoteSession.id})`
        summary.rules.notified += 1
        pushUnique(summary.rules.foreignAppendIds, remoteSession.id)
        pushRuleMessage(summary.rules, message)
      }
      if (relation === 'cloudAhead') {
        // P0-4: битая копия из зеркала не должна затереть здоровую локальную.
        if (!await checkIncomingIntegrity(remoteSession, projectId)) {
          stats.verifyMismatched = (stats.verifyMismatched ?? 0) + 1
          continue
        }
        noteRuleField(summary, rule, { bytes: remoteSession.size, deviceId: config.deviceId })
        // Бэкап перед перезаписью делает write() — общий для всех путей.
        await write(remapTo(remoteSession.bytes, entry.path), { keepRows: true })
        stats.updated += 1
        arrived.add(remoteSession.id)
        importedRoots.add(rootOf(remoteGroups.parentById, remoteSession.id))
        if (orphan) {
          stats.orphans = (stats.orphans ?? 0) + 1
          stats.orphanIds ??= []
          if (stats.orphanIds.length < 100) stats.orphanIds.push(remoteSession.id)
        }
        if (remoteGroups.parentById.has(remoteSession.id)) stats.subagents += 1
        continue
      }
      if (relation === 'localAhead') {
        stats.ahead += 1
        continue
      }

      // Расхождение: обе стороны дописали разное. Правило forbidFork запрещает
      // создавать копию (развилку) — фиксируем конфликт и оставляем локальную
      // версию нетронутой, вместо тихого размножения сессий.
      if (rule?.forbidFork === true) {
        noteRuleField(summary, rule, { bytes: remoteSession.size, deviceId: config.deviceId })
        const message = `правило: развилка запрещена — копия не создана (${remoteSession.id})`
        stats.ruleForbidFork = (stats.ruleForbidFork ?? 0) + 1
        summary.rules.forbidFork += 1
        summary.rules.forbidForkIds ??= []
        pushUnique(summary.rules.forbidForkIds, remoteSession.id)
        summary.conflicts += 1
        summary.conflictDetails ??= []
        summary.conflictDetails.push({
          id: remoteSession.id,
          projectId,
          kind: 'forbid-fork',
          ruleSource: rule.ruleSource,
          message,
          localTail: localTail.length,
          remoteTail: remoteTail.length,
        })
        pushRuleMessage(summary.rules, message)
        addWarning(summary, message)
        continue
      }

      // Шторм автофорков: если в проекте уже есть форк этого источника
      // (parentSession = remoteSession.id, origin !== 'subagent'), новый не
      // создаём. findDuplicateAmongLogs намеренно игнорирует форки, поэтому
      // проверка отдельная и идёт первой.
      const existingFork = findExistingFork(projectLocal, remoteSession.id)
      if (existingFork !== undefined) {
        stats.conflicts += 1
        summary.conflictDetails ??= []
        summary.conflictDetails.push({
          id: remoteSession.id,
          projectId,
          localTail: localTail.length,
          remoteTail: remoteTail.length,
          forkExists: existingFork.id,
        })
        summary.forkSkipped = (summary.forkSkipped ?? 0) + 1
        continue
      }

      // Развилка создаётся один раз: если точная копия удалённого лога уже
      // импортирована (даже под другим id), вторую не плодим — иначе каждый
      // синк при расхождении добавлял бы новую сессию в список.
      const remoteIdentity = computeSessionIdentity({ bytes: remoteSession.bytes, projectId })
      const alreadyImported = findDuplicateAmongLogs({
        sessions: projectLocal,
        identity: remoteIdentity,
        projectId,
        id: remoteSession.id,
      })
      if (alreadyImported !== undefined) {
        stats.conflicts += 1
        summary.conflictDetails ??= []
        summary.conflictDetails.push({
          id: remoteSession.id,
          projectId,
          localTail: localTail.length,
          remoteTail: remoteTail.length,
          forkExists: alreadyImported.id,
        })
        summary.forkSkipped = (summary.forkSkipped ?? 0) + 1
        continue
      }

      // Расхождение: обе стороны дописали разное. Автофорк больше не создаём
      // (1.6.4): копия в списке выглядела дублем и путала. Локальная версия
      // остаётся нетронутой, версия из зеркала не импортируется, а конфликт
      // попадает в постоянный inbox центра конфликтов. Там пользователь сам
      // выбирает: оставить локальную, принять зеркальную (с бэкапом) или
      // явно создать отдельную копию.
      stats.conflicts += 1
      summary.conflictDetails ??= []
      // Карточка конфликта: что именно разошлось и чем закончилась каждая
      // ветка. Полный текст логов в inbox не кладём — только счётчики и
      // короткий фрагмент последнего содержательного события (до 140 знаков).
      let divergence = {}
      try {
        divergence = describeLogDivergence(localBytes, remoteSession.bytes)
      } catch {
        // нечитаемый лог не должен мешать показать сам конфликт
      }
      const originDevice = origin?.deviceId && origin.deviceId !== config.deviceId ? origin.deviceId : ''
      summary.conflictDetails.push({
        id: remoteSession.id,
        projectId,
        kind: 'divergence',
        message: 'версии сессии разошлись: локальная оставлена, версия из зеркала не импортирована — выберите действие в центре конфликтов',
        localTail: localTail.length,
        remoteTail: remoteTail.length,
        ...divergence,
        ...(originDevice === '' ? {} : { originDevice, originAt: typeof origin?.at === 'string' ? origin.at : '' }),
      })
      continue
      } catch (error) {
        // Любая ошибка по одной сессии не останавливает обработку остальных.
        summary.errors ??= []
        summary.errors.push({ id: remoteSession.id, message: error instanceof Error ? error.message : String(error) })
      } finally {
        // P1-6: байты зеркального лога нужны только на время этой сессии —
        // отпускаем кеш, чтобы приём не держал в ОЗУ весь проект.
        remoteSession.releaseBytes?.()
      }
    }

    // Субагенты, которых не удалось привезти, хотя родитель приехал: пишем в
    // журнал и в панель, чтобы «потерянный ребёнок» не остался незамеченным.
    if (!dryRun) {
      for (const parentId of arrived) {
        for (const childId of remoteGroups.childrenByParent.get(parentId) ?? []) {
          if (localModes.localIds.has(normalizeSessionId(childId))) continue
          if (findLocalSessionDirAny(home, entry.path, childId) !== undefined) continue
          if (!stats.childrenMissing.includes(childId)) stats.childrenMissing.push(childId)
        }
      }
      if (stats.childrenMissing.length > 0) {
        summary.childrenMissingCount = (summary.childrenMissingCount ?? 0) + stats.childrenMissing.length
        summary.childrenMissing = [...new Set([...(summary.childrenMissing ?? []), ...stats.childrenMissing])].slice(0, 50)
      }
    }

    // Удаления с других устройств: локальную копию переносим в локальный архив
    // (каталог на сессию) и убираем из списка. Данные не исчезают — их можно
    // вернуть из архива или кнопкой «Восстановить» в панели. Локальные сессии
    // отметкой с другого устройства не удаляются, снятые (restored) — тоже.
    // Группа удаляется вместе: метка родителя уносит и его субагентов.
    if (!dryRun) {
      const localDeletions = await applyLocalTombstones({
        home,
        config,
        projectPath: entry.path,
        groups: localGroups,
        localModes,
        tombstones,
      })
      // M7: «воскрешение» и предохранители — в сводку приёма.
      for (const [sessionId, entryMark] of localDeletions.restoredMarks ?? []) restoredMarks.set(sessionId, entryMark)
      if (localDeletions.revivedIds.length > 0) {
        summary.revivedIds = [...new Set([...(summary.revivedIds ?? []), ...localDeletions.revivedIds])].slice(0, 100)
        summary.revivedDetails = [...(summary.revivedDetails ?? []), ...localDeletions.revivedDetails].slice(0, 100)
      }
      if (localDeletions.deletionsBlocked !== undefined) {
        summary.deletionsBlocked = mergeDeletionsBlocked(summary.deletionsBlocked, localDeletions.deletionsBlocked, projectId)
        summary.pendingDeletions = mergePendingDeletions(summary.pendingDeletions, localDeletions.pendingDeletions)
        for (const sessionId of localDeletions.deletionsBlocked.ids ?? []) blockedDeletionIds.add(sessionId)
      }
      // Сбой rename в карантин: копия осталась и не удалена, метка ждёт повтора.
      mergeQuarantineFailures(summary, localDeletions)
      if (localDeletions.deleted > 0) {
        summary.deleted = (summary.deleted ?? 0) + localDeletions.deleted
        summary.deletedIds = [...(summary.deletedIds ?? []), ...localDeletions.deletedIds]
        summary.deletedReason = 'удалено по отметке другого устройства'
        summary.deletedDetails = [...(summary.deletedDetails ?? []), ...localDeletions.deletedDetails]
        summary.deletedReasons = [...new Set((summary.deletedDetails ?? []).map(item => item.reason))]
        summary.deletedBy = [...new Set((summary.deletedDetails ?? []).map(item => item.by).filter(Boolean))]
        summary.childrenDeleted = (summary.childrenDeleted ?? 0) + localDeletions.childrenDeleted
        summary.childrenDeletedIds = [
          ...(summary.childrenDeletedIds ?? []),
          ...localDeletions.childrenDeletedIds,
        ].slice(0, 100)
        summary.groupsDeleted = (summary.groupsDeleted ?? 0) + localDeletions.groupsDeleted
        stats.childrenDeleted = (stats.childrenDeleted ?? 0) + localDeletions.childrenDeleted
        for (const sessionId of localDeletions.deletedIds) delete ledger.sessions[sessionId]
      }

      // «Воскрешение»: другое устройство (или старая сборка) снова отправило
      // копию удалённой сессии в зеркало. Вернуть её в карантин без метки
      // нельзя, поэтому запоминаем id и применяем метки отдельным проходом.
      //
      // Свежая ручная метка без карантина — ещё не подтверждённое удаление
      // (панельное удаление пишет метку, а карантин делает «Применить
      // удаления»): такую копию не трогаем, иначе подтверждение обходилось бы.
      const nowMs = Date.now()
      const mirrorCanon = canonicalIdSet(mirrorIds)
      const blockedCanon = canonicalIdSet(blockedDeletionIds)
      for (const [sessionId, mark] of activeDeletionMarks(tombstones, id => localModes.localIds.has(normalizeSessionId(id)))) {
        const canonical = canonicalSessionKey(sessionId)
        if (!mirrorCanon.has(canonical)) continue
        // Остановленное предохранителем удаление не обходим автопроходом:
        // такие метки ждут явного «Применить удаления».
        if (blockedCanon.has(canonical)) continue
        const quarantine = await findMirrorQuarantine(config.repoDir, sessionId, projectId)
        const hasQuarantine = quarantine !== undefined
        const markAt = Date.parse(String(mark.at ?? ''))
        const confirmed = !Number.isFinite(markAt) || nowMs - markAt > PENDING_MANUAL_WINDOW_MS
        if (hasQuarantine || confirmed) resurrected.add(sessionId)
      }
    }

    stats.sessions = stats.imported + stats.updated
    stats.groups = importedRoots.size
    stats.children = stats.subagents
    if (stats.orphans > 0) {
      summary.orphans += stats.orphans
      summary.orphanIds = [
        ...new Set([...(summary.orphanIds ?? []), ...(stats.orphanIds ?? [])]),
      ].slice(0, 100)
    }
    if (stats.childrenQuarantined > 0) {
      summary.childrenQuarantined += stats.childrenQuarantined
      summary.childrenQuarantinedIds = [
        ...new Set([...(summary.childrenQuarantinedIds ?? []), ...(stats.childrenQuarantinedIds ?? [])]),
      ].slice(0, 100)
      summary.groupsQuarantined = (summary.groupsQuarantined ?? 0) + quarantineRoots.size
    }
    if (stats.waitingParent > 0) {
      summary.waitingParent = (summary.waitingParent ?? 0) + stats.waitingParent
      summary.waitingParentIds = [
        ...new Set([...(summary.waitingParentIds ?? []), ...(stats.waitingParentIds ?? [])]),
      ].slice(0, 100)
    }
    summary.groups += stats.groups
    summary.children += stats.children
    summary.sessions += stats.sessions
    summary.subagents += stats.subagents
    summary.imported += stats.imported
    summary.updated += stats.updated
    summary.conflicts += stats.conflicts
    summary.unchanged += stats.unchanged
    summary.ahead += stats.ahead
    summary.locked += stats.locked
    // P2-дельта: append-метрики складываются по проектам в общую сводку.
    summary.appendUsed += stats.appendUsed ?? 0
    summary.appendedBytes += stats.appendedBytes ?? 0
    summary.appendSavedBytes += stats.appendSavedBytes ?? 0
    summary.appendFallbacks += stats.appendFallbacks ?? 0
    summary.localSkipped += stats.localSkipped ?? 0
    summary.pendingDeletion = (summary.pendingDeletion ?? 0) + (stats.pendingDeletion ?? 0)
    summary.projects.push(stats)
  }

  // Снятые при приёме метки (сессия оказалась новее удаления) возвращаем в
  // зеркало: иначе другие устройства продолжали бы считать сессию удалённой.
  if (tombstonesDirty && !dryRun) {
    try {
      const written = await writeTombstones(config.repoDir, tombstones, { home })
      if (written.wasCorrupt === true) {
        summary.tombstonesWereCorrupt = true
        summary.tombstonesBackup = written.backup
      }
    } catch (error) {
      // Запись — страховка для следующей отправки; приём уже выполнен, но о
      // неудаче говорим: иначе метки молча пропали бы.
      summary.tombstonesError = error instanceof Error ? error.message : String(error)
      addWarning(summary, `tombstones.json не записан: ${summary.tombstonesError}`)
    }
  }

  // Повторно применить активные метки к «воскресшим» копиям зеркала: это и есть
  // удаление «везде» без воскрешения. Проход подтверждённый (метки уже есть),
  // карантин — на каждую сессию, дети уходят вместе с родителем (reason children).
  // Идёт до профильного слоя: applyDeletions сам делает fetch+reset, и файлы,
  // записанные приёмом профиля, не должны попасть под этот сброс.
  if (!dryRun && resurrected.size > 0) {
    try {
      const reconciled = await applyDeletions({
        home,
        config,
        project,
        confirm: true,
        ids: [...resurrected],
        message: `dsh-sync: повторно применены метки удаления (${config.deviceId})`,
        dshVersion,
      })
      summary.reconciled = {
        removed: reconciled.removed ?? 0,
        removedIds: (reconciled.removedIds ?? []).slice(0, 100),
        groupsDeleted: reconciled.groupsDeleted ?? 0,
        children: reconciled.children ?? 0,
        message: reconciled.message,
      }
      if ((reconciled.removed ?? 0) > 0) {
        summary.groupsDeleted = (summary.groupsDeleted ?? 0) + (reconciled.groupsDeleted ?? 0)
        addWarning(summary, `повторно применены метки удаления: ${reconciled.removed}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      summary.reconciled = { removed: 0, error: message }
      addWarning(summary, `метки удаления не применены повторно: ${message}`)
    }
  }

  // «Воскрешение»: сессии с логом новее метки не удалены, их метки помечены
  // restored. Пишем их после fetch+reset и после повторного применения меток,
  // иначе дерево зеркала сбросилось бы и защита пропала.
  if (!dryRun && restoredMarks.size > 0) {
    const persisted = await persistRestoredMarks({ config, restored: restoredMarks })
    if (persisted.written > 0) {
      summary.revivedMarksWritten = persisted.written
      addWarning(summary, `метки удаления сняты (лог новее метки): ${summary.revivedIds.length}`)
    }
    if (persisted.error !== undefined) {
      // Запись — страховка от повторного автоудаления; не проглотить молча.
      summary.tombstonesError = persisted.error
      addWarning(summary, `метки removed/restored не записаны: ${persisted.error}`)
    }
  }
  if (summary.deletionsBlocked !== undefined) {
    // Строка в last-run/панель: автоудаление остановлено, разбираться вручную.
    addWarning(summary, deletionsBlockedMessage(summary.deletionsBlocked.count))
    summary.deletionsBlocked.message = deletionsBlockedMessage(summary.deletionsBlocked.count)
  }

  if (config.attachments) {
    summary.attachments = await pullAttachments({ home, repoDir: config.repoDir })
  }

  // Профильный слой и план привязки рабочих пространств. В отличие от сессий,
  // здесь нечего импортировать в стор DSH «напрямую»: патч и настройки
  // применяются как файлы, а привязку сессий выполняет host через реестр.
  const neutralizer = createNeutralizer({ home: homedir(), dshHome: home })
  if (config.profile?.enabled !== false) {
    try {
      summary.profile = await pullProfile({ home, config, repoDir: config.repoDir, neutralizer, dryRun })
    } catch (error) {
      summary.profileError = error instanceof Error ? error.message : String(error)
    }
  }
  if (config.workspace?.enabled !== false) {
    try {
      summary.workspace = await pullWorkspace({ home, config, repoDir: config.repoDir, neutralizer, dryRun, extraAttach: forkAttach })
    } catch (error) {
      summary.workspaceError = error instanceof Error ? error.message : String(error)
    }
  }

  // Страховка workspace.json (инцидент 01.12): host мог переписать документ
  // без части id за время приёма. Возвращаем только пропавшие id (union),
  // с бэкапом рядом; существующие id и другие поля не меняем.
  if (workspaceSnapshot !== undefined && workspaceSnapshot.found === true) {
    try {
      const restored = await restoreWorkspaceSessionIds({ home, snapshot: workspaceSnapshot })
      if (restored.changed) {
        summary.workspaceRestoredIds = restored.restoredIds
        summary.workspaceRestored = {
          ids: restored.restoredIds.length,
          workspaces: restored.workspaces,
          backup: restored.backup,
        }
        addWarning(
          summary,
          `workspace.json: возвращены пропавшие привязки сессий: ${restored.restoredIds.length}`
          + (restored.backup !== '' ? ` (бэкап: ${restored.backup})` : ''),
        )
      }
    } catch (error) {
      summary.workspaceRestoreError = error instanceof Error ? error.message : String(error)
    }
  }

  // Правила сессий: конфликты слияния (свежее побеждает) — в журнал профиля
  // зеркала, чтобы расхождение правил на устройствах не терялось и было видно
  // в диагностике. Локальная копия журнала уже записана mergeRulesFromProfile.
  if (ruleConflicts.length > 0) {
    summary.ruleConflicts = ruleConflicts.slice(0, 50)
    if (!dryRun && config.profile?.enabled !== false) {
      try {
        const entries = ruleConflicts.map(conflict => ({
          file: RULES_PROFILE_RELATIVE,
          reason: `правило сессии: ${conflict.kind ?? 'session-rule'} ${conflict.id ?? ''} — свежее побеждает`,
          kind: 'session-rules',
          id: conflict.id,
          winner: conflict.winner,
          resolution: conflict.winner === 'incoming'
            ? 'применено: победила более свежая версия правила из зеркала'
            : 'применено: победила более свежая локальная версия правила',
        }))
        summary.ruleConflictsJournal = await appendJournal(config.repoDir, entries, config.deviceId)
      } catch {
        // журнал профиля необязателен
      }
    }
  }

  // Журнал причин приёма: `children` — дети, ушедшие вместе с удалённым
  // родителем (локальный архив или непринятые копии), `orphan` — сироты,
  // которых импортировали и защитили от удаления.
  summary.importReasons = summary.orphans > 0 ? [ORPHAN_REASON] : []
  summary.reasonCounts = {
    children: (summary.childrenQuarantined ?? 0) + (summary.childrenDeleted ?? 0),
    orphan: summary.orphans ?? 0,
  }
  // Совместимое числовое поле — как в push; подробности в summary.blank.
  summary.blankSkipped = summary.blank.skipped

  // Для истории: какие устройства реально прислали версии в этом проходе.
  // Считаем только успешно записанные сессии; неизвестный источник не пишем.
  if (pulledByDevice.size > 0) {
    summary.pulledFrom = [...pulledByDevice.entries()]
      .map(([deviceId, sessions]) => ({ deviceId, sessions }))
      .sort((a, b) => b.sessions - a.sessions || a.deviceId.localeCompare(b.deviceId))
  }
  // Название могло прийти не из лога, а из LWW-журнала. Если локальный лог
  // уже совпадает с победителем, запоминаем его как базу: следующее
  // переименование на этом устройстве будет опубликовано, а не принято за
  // устаревшее чужое значение.
  try {
    summary.sessionMeta = await reconcileSessionMetaBaselines({ home, repoDir: config.repoDir })
  } catch (error) {
    summary.sessionMetaError = error instanceof Error ? error.message : String(error)
  }
  await writeLedger(home, ledger)
  return summary
}

// --- разрешение конфликтов из центра конфликтов ----------------------------
//
// inbox (`dsh-sync/conflicts.json`) даёт пользователю выбор по каждому
// конфликту: оставить локальное, принять версию из зеркала или создать копию.
// Здесь — две операции, которые пишут локальный стор; сами маршруты и
// идемпотентность статусов живут в index.js + lib/conflicts.mjs.

/** Проект и сессия зеркала для разрешения конфликта: общая подготовка. */
async function conflictTarget({ home, config, projectId, sessionId }) {
  const entry = config?.projects?.[projectId]
  if (entry === undefined || entry === null || typeof entry !== 'object') {
    throw new ConflictResolveError('unknown-project', `проект не найден в настройках: ${projectId === '' ? '(пусто)' : projectId}`)
  }
  if (typeof entry.path !== 'string' || entry.path === '') {
    throw new ConflictResolveError('unknown-project', `у проекта «${projectId}» не задан локальный путь`)
  }
  const remote = await createRemote(config)
  await remote.sync()
  const remoteSessions = await listMirrorSessions(config.repoDir, projectId)
  const remoteSession = remoteSessions.find(item => item.id === sessionId)
  if (remoteSession === undefined) {
    throw new ConflictResolveError('remote-missing', `в зеркале проекта «${projectId}» больше нет сессии ${sessionId}`)
  }
  let bytes
  try {
    bytes = remoteSession.bytes
  } catch (error) {
    throw new ConflictResolveError('integrity', `лог из зеркала не читается: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new ConflictResolveError('integrity', 'лог из зеркала пустой или нечитаемый')
  }
  // P0-4: повреждённая копия не должна затирать локальную.
  const expected = await readMirrorLogHash(config.repoDir, projectId, sessionId)
  if (expected !== '' && logHashOf(bytes) !== expected) {
    throw new ConflictResolveError('integrity', `лог из зеркала повреждён (не совпал с logHash) — сессия ${sessionId} не принята`)
  }
  // Правило владельца: запись в сессию разрешена только устройству-владельцу.
  const rulesStore = await readSessionRules(home)
  const resolvedRules = resolveRulesForSessions({
    rules: rulesStore,
    sessions: remoteSessions,
    groups: groupsOf(remoteSessions),
    workspaceId: projectId,
    deviceId: config.deviceId,
  })
  const rule = resolvedRules.get(normalizeRuleId(sessionId))
  return { entry, remoteSessions, remoteSession, bytes, rule }
}

/**
 * Разрешение `remote`: принять версию из зеркала поверх локальной.
 *
 * Бэкап локального лога — до записи (как в pull update). На устройстве-
 * владельце операция запрещена: правило `ownerDevice` именно это и защищает.
 *
 * @returns {Promise<{ok:true,id:string,projectId:string,backup:string,changed:boolean,bytes:number}>}
 * @throws {ConflictResolveError}
 */
export async function acceptRemoteVersion({ home, config, projectId, sessionId }) {
  const { entry, bytes, rule } = await conflictTarget({ home, config, projectId, sessionId })
  const ownerDevice = typeof rule?.ownerDevice === 'string' ? rule.ownerDevice : ''
  if (ownerDevice !== '' && ownerDevice === config.deviceId) {
    throw new ConflictResolveError(
      'owner-protected',
      'это устройство — владелец сессии: принять версию из зеркала нельзя (правило «только владелец»). '
      + 'Выберите «Оставить моё» или «Создать копию».',
    )
  }
  const remapped = remapTo(bytes, entry.path)
  const dir = localSessionDir(home, entry.path, sessionId)
  if (isLocked(dir)) {
    throw new ConflictResolveError('locked', `сессия ${sessionId} открыта в DSH — закройте её и повторите`)
  }
  const localPath = join(dir, LOG_NAME)
  const previous = existsSync(localPath) ? await readFile(localPath) : undefined
  if (previous !== undefined && sameLog(previous, remapped)) {
    // Идемпотентность: локальная версия уже совпадает с зеркальной.
    return { ok: true, id: sessionId, projectId, backup: '', changed: false, bytes: remapped.length }
  }
  let backup = ''
  if (previous !== undefined) backup = (await backupLog(home, projectId, sessionId, previous, config)) ?? ''
  await mkdir(dir, { recursive: true })
  await writeLogAtomic(localPath, remapped)
  try {
    const remappedHeader = headerOf(remapped)
    await writeProjectionCacheAfterWrite({
      home,
      sessionId: remappedHeader?.id ?? sessionId,
      bytes: remapped,
      header: remappedHeader,
    })
  } catch {
    // кеш производный — сбой не отменяет принятие версии
  }
  const ledger = await readLedger(home)
  try {
    markSynced(ledger, sessionId, await stat(localPath))
  } catch {
    // отметка необязательна
  }
  await writeLedger(home, ledger)
  return { ok: true, id: sessionId, projectId, backup, changed: true, bytes: remapped.length }
}

/**
 * Разрешение `local`: оставить локальную версию и привести к ней зеркало.
 *
 * Старая зеркальная копия сохраняется в бэкап (`dsh-sync/backups`), локальный
 * лог канонизируется так же, как при push (`sanitizeLog` + `canonicalize`),
 * `session.json` пересчитывается через `writeCatalog` (events, lastEventAt,
 * sizeBytes, logHash, contentHash и связи), затем коммит и обычный push
 * зеркала (без force/reset). После этого следующий push/pull видит `same`.
 *
 * @returns {Promise<{ok:true,id:string,projectId:string,backup:string,changed:boolean,bytes:number}>}
 * @throws {ConflictResolveError}
 */
export async function acceptLocalVersion({ home, config, projectId, sessionId }) {
  const entry = config?.projects?.[projectId]
  if (entry === undefined || entry === null || typeof entry !== 'object') {
    throw new ConflictResolveError('unknown-project', `проект не найден в настройках: ${projectId === '' ? '(пусто)' : projectId}`)
  }
  if (typeof entry.path !== 'string' || entry.path === '') {
    throw new ConflictResolveError('unknown-project', `у проекта «${projectId}» не задан локальный путь`)
  }
  const localDir = findLocalSessionDirAny(home, entry.path, sessionId)
  if (localDir === undefined) {
    throw new ConflictResolveError('local-missing', `локальная копия сессии ${sessionId} не найдена`)
  }
  // Локальный лог только читается как источник: запись идёт в зеркало, а не
  // в открытую сессию. Поэтому блокировка открытой сессии здесь не мешает
  // разрешить конфликт текущей (открытой) сессии; канонизация всё равно
  // проверяет целостность потока, а следующий push допишет новый хвост.
  let source
  try {
    source = await readFile(join(localDir, LOG_NAME))
  } catch (error) {
    throw new ConflictResolveError('local-missing', `локальный лог не читается: ${error instanceof Error ? error.message : String(error)}`)
  }
  let canonical
  try {
    canonical = canonicalize(sanitizeLog(source).bytes, projectId)
  } catch (error) {
    throw new ConflictResolveError('integrity', `локальный лог не читается: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Свежий fetch+reset: зеркало производное, работаем с актуальной веткой.
  const remote = await createRemote(config)
  await remote.sync()
  // Каталог в зеркале мог быть создан в другой форме id (raw/prefixed).
  const mirrorForm = idForms(sessionId).find(form => (
    existsSync(join(config.repoDir, 'sessions', projectId, encodeSegment(form), LOG_NAME))
  )) ?? sessionId
  const target = join(config.repoDir, 'sessions', projectId, encodeSegment(mirrorForm), LOG_NAME)
  let previous
  if (existsSync(target)) {
    try {
      previous = await readFile(target)
    } catch (error) {
      throw new ConflictResolveError('integrity', `зеркальный лог не читается: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (previous !== undefined && sameLog(previous, canonical)) {
    // Идемпотентность: зеркало уже совпадает с локальной версией.
    return { ok: true, id: sessionId, projectId, backup: '', changed: false, bytes: canonical.length }
  }
  let backup = ''
  if (previous !== undefined) {
    backup = (await backupLog(home, projectId, sessionId, previous, config)) ?? ''
  }
  await mkdir(dirname(target), { recursive: true })
  await writeLogAtomic(target, canonical)
  // session.json: события/время/размер/хеши и связи пересчитываются по новому
  // логу (changed:true заставляет writeCatalog разобрать его заново).
  await writeCatalog(config.repoDir, new Map([[projectId, [{ id: mirrorForm, changed: true }]]]), { projectPath: entry.path })
  const result = await remote.commit(`dsh-sync: resolve local ${sessionId} (${config.deviceId})`, { logConflictPolicy: 'ours' })
  return {
    ok: true,
    id: sessionId,
    projectId,
    backup,
    changed: true,
    committed: result?.committed === true,
    pushedToRemote: result?.pushed === true,
    bytes: canonical.length,
  }
}

/**
 * Разрешение `fork`: удалённая версия приезжает отдельной сессией, локальная
 * остаётся нетронутой (та же логика, что при автоприёме развилки).
 *
 * Идемпотентно: если копия этого лога уже импортирована, вторую не создаём.
 *
 * @returns {Promise<{ok:true,id:string,projectId:string,forkId:string,changed:boolean}>}
 * @throws {ConflictResolveError}
 */
export async function createForkFromRemote({ home, config, projectId, sessionId }) {
  const { entry, remoteSessions, bytes } = await conflictTarget({ home, config, projectId, sessionId })
  void remoteSessions
  const local = await listLocalSessions(home)
  const projectLocal = sessionsOfProject(local, entry.path)
  // Ручное разрешение fork идемпотентно и по уже созданному форку источника:
  // findDuplicateAmongLogs форки не видит, поэтому повторное нажатие создавало
  // бы ещё одну копию на каждое нажатие.
  const existingFork = findExistingFork(projectLocal, sessionId)
  if (existingFork !== undefined) {
    return { ok: true, id: sessionId, projectId, forkId: existingFork.id, changed: false }
  }
  // Копия уже есть (повторное нажатие/обрыв между записью и inbox)?
  let identity
  try {
    identity = computeSessionIdentity({ bytes, projectId })
  } catch {
    identity = undefined
  }
  if (identity !== undefined) {
    const already = findDuplicateAmongLogs({
      sessions: projectLocal,
      identity,
      projectId,
      id: sessionId,
    })
    if (already !== undefined) {
      return { ok: true, id: sessionId, projectId, forkId: already.id, changed: false }
    }
  }
  const forkId = `session-${randomUUID()}`
  const forkDir = localSessionDir(home, entry.path, forkId)
  await mkdir(forkDir, { recursive: true })
  let forkBytes = remapTo(bytes, entry.path, { id: forkId, forkOf: sessionId })
  forkBytes = repairLog(forkBytes).bytes
  const baseTitle = projectionSnapshotFromLog(bytes).title
  forkBytes = appendSessionTitleEvent(forkBytes, makeForkTitle(baseTitle))
  await writeFile(join(forkDir, LOG_NAME), forkBytes)
  try {
    const forkHeader = headerOf(forkBytes)
    await writeProjectionCacheAfterWrite({ home, sessionId: forkHeader?.id ?? forkId, bytes: forkBytes, header: forkHeader })
  } catch {
    // кеш производный
  }
  try {
    const ledger = await readLedger(home)
    markSynced(ledger, forkId, await stat(join(forkDir, LOG_NAME)))
    await writeLedger(home, ledger)
  } catch {
    // отметка необязательна
  }
  return { ok: true, id: sessionId, projectId, forkId, changed: true }
}


// Для тестов ротации бэкапов (P0-4).
export { backupsUsage as __backupsUsage, rotateBackups as __rotateBackups }
