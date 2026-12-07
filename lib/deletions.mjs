/**
 * Кандидаты на удаление сессий из зеркала — только чтение.
 *
 * Удаление из зеркала — отдельное подтверждённое действие: push ничего не
 * удаляет, а план «Проверить» показывает, что было бы удалено. Здесь общая
 * логика отбора: что удалять, кого защитить (локальные копии, субагенты живых
 * родителей, осиротевшие дети) и какие группы «родитель + субагенты» уйдут
 * вместе. Функции модуля не пишут на диск — их вызывают и план, и
 * подтверждённое удаление.
 */
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { encodeSegment, projectKey } from './format.mjs'
import { DELETED_AT_FILE, QUARANTINE_DIR, findMirrorQuarantine, isActiveTombstone, quarantinePath, tombstoneOf } from './tombstones.mjs'
import { LOG_NAME, splitLog } from './store.mjs'
import { depthOf, descendantsOf } from './session-groups.mjs'
import { canonicalSessionKey, findSessionKey, idForms, normalizeSessionId, sameSessionId } from './session-modes.mjs'
import { resolveExistingPath } from './unicode-fs.mjs'
import { PROTECTED_RULE_LABEL, normalizeRuleId, resolveRulesForSessions } from './session-rules.mjs'
import { deletionReasonLabel } from './labels.mjs'

/** Больше этого числа удалений за прогон — повод показать предупреждение. */
export const PRUNE_MAX_COUNT = 5
/** Больше этой доли известных сессий за прогон — повод показать предупреждение. */
export const PRUNE_MAX_RATIO = 0.2
/** Код причины удаления для субагента, ушедшего вместе с родителем. */
export const CHILDREN_REASON = 'children'
/** Код причины для копии, проигравшей восстановлению. */
export const SUPERSEDED_REASON = 'superseded'
/**
 * Код причины «сирота»: ребёнок, у которого в источнике нет родителя.
 * Такая сессия импортируется/остаётся, но не удаляется — иначе копия
 * потерялась бы без возможности восстановить группу.
 */
export const ORPHAN_REASON = 'orphan'
/** Больше стольких id группа за один раз не разворачивается. */
export const GROUP_DELETION_LIMIT = 500
/** Метка в имени каталога карантина: не путается с обычным карантином. */
export const SUPERSEDED_TAG = '.superseded-'

/**
 * Человекочитаемая причина по коду.
 *
 * Код причины хранится в надгробиях и deleted-at.json, а человеку нужно
 * объяснение: панель «Удалённые» и локальный архив показывают подпись.
 * Подписи — единый реестр lib/labels.mjs (он же уходит клиенту в /state);
 * локальной копии таблицы здесь больше нет. Неизвестный код возвращается как
 * есть, чтобы расхождение с host-словарём было видно, а не пряталось.
 */
export function reasonLabel(reason) {
  return deletionReasonLabel(reason)
}

/**
 * Развернуть запрошенные id в группы «родитель + субагенты».
 *
 * Локальная команда удаления и очередь операций передают id, которые выбрал
 * пользователь. Если это родитель, вместе с ним уходят метки всем потомкам —
 * иначе на другом устройстве остались бы сироты. Если это ребёнок, группа не
 * поднимается вверх: удаление субагента не должно удалять живого родителя.
 *
 * @param childrenByParent карта «id → дети» (источник: стор или зеркало)
 * @param ids id, которые запросили к удалению (могут быть короткими)
 * @returns {{ requested: string[], ids: string[], children: string[],
 *   groups: Array<{parent: string, children: string[], size: number}> }}
 */
export function expandDeletionIds({ childrenByParent, ids = [] } = {}) {
  // Связи из заголовков приходят в реальной форме (raw у новых сессий), а id
  // запроса могут быть prefixed: приводим карту к канону, иначе группа не
  // разворачивается и субагенты остаются сиротами.
  const children = new Map()
  for (const [parent, list] of childrenByParent ?? []) {
    const parentKey = canonicalSessionKey(parent)
    if (parentKey === '') continue
    const childrenList = children.get(parentKey) ?? []
    for (const child of list ?? []) {
      const childKey = canonicalSessionKey(child)
      if (childKey !== '' && !childrenList.includes(childKey)) childrenList.push(childKey)
    }
    children.set(parentKey, childrenList)
  }
  const requested = []
  const members = new Set()
  const childMembers = new Set()
  const groups = []
  for (const raw of Array.isArray(ids) ? ids : []) {
    const canonical = canonicalSessionKey(raw)
    if (canonical === '') continue
    const id = normalizeSessionId(canonical)
    if (!requested.includes(id)) requested.push(id)
    if (members.size >= GROUP_DELETION_LIMIT) break
    const descendants = descendantsOf(children, canonical).map(child => normalizeSessionId(child))
    members.add(id)
    for (const childId of descendants) {
      members.add(childId)
      childMembers.add(childId)
    }
    if (descendants.length > 0) {
      groups.push({ parent: id, children: descendants.slice().sort(), size: 1 + descendants.length })
    }
  }
  return { requested, ids: [...members], children: [...childMembers], groups }
}

/**
 * Дети без родителя в наборе-источнике: id такой сессии и её родитель.
 *
 * `buildSessionGroups` помнит ссылку `parentSession` даже когда самого
 * родителя в наборе нет, поэтому сироту видно по заголовку. Явная активная
 * метка удаления сильнее: такую сессию удаляют, а не защищают.
 *
 * @param parentById карта «ребёнок → родитель»
 * @param present id сессий, которые есть в источнике
 * @param tombstones надгробия (необязательно)
 * @returns {Array<{id: string, parent: string}>}
 */
export function orphanChildren({ parentById, present, tombstones } = {}) {
  const presentIds = present instanceof Set ? present : new Set(Array.isArray(present) ? present : [])
  const presentCanon = new Set([...presentIds].map(canonicalSessionKey))
  const result = []
  for (const [childId, parentId] of parentById ?? []) {
    if (parentId === '' || sameSessionId(parentId, childId)) continue
    if (presentCanon.has(canonicalSessionKey(parentId))) continue
    if (presentIds.size > 0 && !presentCanon.has(canonicalSessionKey(childId))) continue
    if (isActiveTombstone(tombstoneOf(tombstones, childId))) continue
    result.push({ id: childId, parent: parentId })
  }
  return result.sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * Каталог локального архива удалённых: отдельный каталог на каждую сессию.
 *
 * `dirName` — реальное имя каталога сессии (raw у новых сессий): архив хранит
 * копию под тем же именем, что и источник, чтобы восстановление вернуло её на
 * место, а не создавало «новую» форму id.
 *
 * Локальный архив не заменяет карантин зеркала (тот нужен другому устройству),
 * но без него удаление по метке уничтожало бы данные на этом устройстве.
 */
export function localQuarantineDir(home, sessionId, now = Date.now(), dirName) {
  const stamp = new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
  const name = typeof dirName === 'string' && dirName !== '' ? dirName : encodeSegment(canonicalRestoreId(sessionId))
  return join(home, 'dsh-sync', 'deleted', stamp, name)
}

/** Метка в имени старой карантинной копии: не путается с обычным карантином. */
export const LOCAL_SUPERSEDED_TAG = '.superseded-'
/** Сколько раз повторить rename в карантин (файл мог быть занят антивирусом/облаком). */
export const QUARANTINE_RENAME_RETRIES = 2
/** Пауза между повторами rename. */
export const QUARANTINE_RENAME_RETRY_MS = 50

/** Метка времени в формате dsh-sync: `2026-12-03T21-04-42-123Z`. */
function quarantineStamp(now = Date.now()) {
  const value = Number(now)
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString().replace(/[:.]/g, '-')
}

/**
 * Каталог для старой карантинной копии того же id: `…<id>.superseded-<stamp>`.
 * Переносится рядом, а не удаляется: обе копии восстановимы.
 */
export function localSupersededDir(dir, now = Date.now()) {
  return `${dir}${LOCAL_SUPERSEDED_TAG}${quarantineStamp(now)}`
}

/**
 * Подмена rename для тестов (как `__setRunnerForTest` в lib/git.mjs): позволяет
 * изобразить EACCES/EXDEV/занятый каталог без реальной файловой системы.
 * Один глобальный шов на процесс — тесты обязаны вернуть его в finally.
 */
let quarantineRename = rename

/** @param {(from: string, to: string) => Promise<void>} fn */
export function __setQuarantineRenameForTest(fn) {
  quarantineRename = typeof fn === 'function' ? fn : rename
}

/** Вернуть настоящий rename. */
export function __resetQuarantineRenameForTest() {
  quarantineRename = rename
}

/** Код ошибки файловой системы: EACCES/EXDEV/EBUSY/EPERM/ENOTEMPTY/EEXIST… */
function errorCodeOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
}

/**
 * Перенести каталог сессии в локальный архив: rename + повтор, а при занятом
 * целевом каталоге — старую копию в `.superseded-*`.
 *
 * Ключевое правило целостности: если перенести не удалось, исходный каталог НЕ
 * удаляется. Раньше копия удалялась «как раньше», и сбой rename (EACCES/EXDEV/
 * занятый файл) означал безвозвратную потерю сессии. Теперь вызывающий получает
 * `{ quarantined: false, code: 'rename-failed', kept: true }` и может повторить
 * операцию (метка удаления остаётся в зеркале, следующий проход попробует снова).
 *
 * @returns {{ ok: boolean, code: string }}
 */
async function moveDirToQuarantine(renameImpl, source, target, options = {}) {
  const retries = Number.isFinite(Number(options.retries)) ? Math.max(0, Number(options.retries)) : QUARANTINE_RENAME_RETRIES
  const retryDelayMs = Number.isFinite(Number(options.retryDelayMs)) ? Math.max(0, Number(options.retryDelayMs)) : QUARANTINE_RENAME_RETRY_MS
  let lastError
  // Первая попытка: целевой каталог мог остаться от прошлого удаления того же id.
  // Занятую копию не затираем — переносим рядом с меткой `.superseded-`.
  if (existsSync(target)) {
    try {
      await renameImpl(target, localSupersededDir(target, options.now))
    } catch (error) {
      lastError = error
    }
  }
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0 && retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs * attempt))
    try {
      await renameImpl(source, target)
      return { ok: true, code: 'quarantined' }
    } catch (error) {
      lastError = error
    }
    // Между попытками мог появиться целевой каталог (параллельный проход):
    // снова уводим его в `.superseded-`, чтобы не потерять.
    if (existsSync(target)) {
      try {
        await renameImpl(target, localSupersededDir(target, options.now))
      } catch (error) {
        lastError = error
      }
    }
  }
  return { ok: false, code: errorCodeOf(lastError) !== '' ? errorCodeOf(lastError) : 'rename-failed' }
}

/**
 * Перенести локальную копию сессии в локальный архив (обратимо).
 *
 * Рядом с логом пишется deleted-at.json с причиной: без него «Удалённые» не
 * объяснят, почему сессия исчезла, и через 30 дней её не найти в карантине.
 * Если rename не удался после повторов, копия ОСТАЁТСЯ на месте, а вызывающий
 * видит `{ quarantined: false, code: 'rename-failed', kept: true }` — удаление
 * повторится следующим проходом. Старая карантинная копия того же id не
 * затирается, а переносится в `.superseded-<stamp>`.
 *
 * @param {object} options
 * @param {(from: string, to: string) => Promise<void>} [options.renameImpl] тестовый
 *   шов: позволяет изобразить EACCES/EXDEV без реальной файловой системы.
 * @returns {{ quarantined: boolean, code: string, dir: string, reason: string, kept?: boolean, error?: string }}
 */
export async function quarantineLocalCopy({
  home,
  sessionDir,
  sessionId,
  reason = 'manual',
  parent = '',
  title = '',
  deviceId = 'device',
  by = 'sync',
  now = Date.now(),
  dryRun = false,
  renameImpl,
  retries = QUARANTINE_RENAME_RETRIES,
  retryDelayMs = QUARANTINE_RENAME_RETRY_MS,
} = {}) {
  const sourceName = typeof sessionDir === 'string' ? basename(sessionDir) : ''
  const target = localQuarantineDir(home, sessionId, now, sourceName)
  if (dryRun) return { quarantined: false, code: 'dry-run', dir: target, reason }
  let bytes
  try {
    bytes = (await stat(join(sessionDir, LOG_NAME))).size
  } catch {
    // размер необязателен
  }
  try {
    await mkdir(dirname(target), { recursive: true })
  } catch (error) {
    // Каталог карантина недоступен: копию не удаляем, ошибку отдаём честно.
    return {
      quarantined: false,
      code: 'rename-failed',
      kept: true,
      error: typeof error?.code === 'string' ? error.code : 'mkdir-failed',
      dir: target,
      reason,
      message: `не удалось создать каталог карантина (${typeof error?.code === 'string' ? error.code : 'mkdir-failed'}); копия оставлена на месте`,
    }
  }
  const mover = typeof renameImpl === 'function' ? renameImpl : quarantineRename
  const moved = await moveDirToQuarantine(mover, sessionDir, target, { now, retries, retryDelayMs })
  if (moved.ok !== true) {
    // Исходная копия остаётся: безвозвратного удаления при сбое rename нет.
    return {
      quarantined: false,
      code: 'rename-failed',
      kept: true,
      error: moved.code,
      dir: target,
      reason,
      message: `не удалось перенести сессию в карантин (${moved.code}); копия оставлена на месте, повтор при следующей синхронизации`,
    }
  }
  const record = {
    at: new Date(Number.isFinite(now) ? now : Date.now()).toISOString(),
    reason,
    reasonLabel: reasonLabel(reason),
    by,
    device: deviceId,
  }
  if (typeof title === 'string' && title.trim() !== '') record.title = title.trim().slice(0, 160)
  if (Number.isFinite(bytes) && bytes > 0) record.bytes = Math.trunc(bytes)
  if (typeof parent === 'string' && parent !== '') record.parent = parent
  try {
    await writeFile(join(target, DELETED_AT_FILE), `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // подпись необязательна: каталог уже в архиве
  }
  return { quarantined: true, code: 'quarantined', dir: target, reason }
}

// --- детерминированный рейтинг кандидатов (M1, D4) ------------------------
//
// Одна и та же сессия может существовать несколькими копиями: локальная,
// зеркальная, fork после конфликта, копия из карантина. Какая из них главная,
// должно решаться одинаково на любом устройстве и в любом порядке обхода.
// Порядок критериев (больше — главнее):
//   1. lastEventAt — когда реально дописали последнее событие;
//   2. events      — сколько событий;
//   3. bytes       — размер лога;
//   4. children    — есть ли субагенты (родитель важнее копии-ребёнка);
//   5. createdAt   — меньше значит раньше создана (она и есть оригинала);
//   6. id          — меньше значит лексикографически первее (стабильный добор).

/** Время в мс из числа (эпоха), ISO-строки или Date; 0 — времени нет. */
function rankTime(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return 0
}

/** Размер кандидата в байтах: bytes/sizeBytes/size. */
function rankSize(candidate) {
  return Number(candidate?.bytes ?? candidate?.sizeBytes ?? candidate?.size ?? 0) || 0
}

/** Число детей: массив, число или карта `childrenById`. */
function rankChildren(candidate, childrenById) {
  if (childrenById instanceof Map) {
    const value = childrenById.get(candidate?.id)
    if (Array.isArray(value)) return value.length
    if (Number.isFinite(value)) return Number(value)
  }
  if (Array.isArray(candidate?.children)) return candidate.children.length
  if (Number.isFinite(candidate?.children)) return Number(candidate.children)
  return 0
}

/** Числовые ключи рейтинга одного кандидата — для тестов и отладки. */
export function candidateRankKey(candidate, childrenById) {
  return {
    lastEventAt: rankTime(candidate?.lastEventAt ?? candidate?.updatedAt ?? candidate?.createdAt),
    events: Number(candidate?.events ?? candidate?.eventCount ?? 0) || 0,
    bytes: rankSize(candidate),
    children: rankChildren(candidate, childrenById),
    createdAt: rankTime(candidate?.createdAt),
    id: String(candidate?.id ?? ''),
  }
}

/** Сравнить двух кандидатов: <0 — левый главнее. */
export function compareCandidates(left, right, childrenById) {
  const a = candidateRankKey(left, childrenById)
  const b = candidateRankKey(right, childrenById)
  if (a.lastEventAt !== b.lastEventAt) return b.lastEventAt - a.lastEventAt
  if (a.events !== b.events) return b.events - a.events
  if (a.bytes !== b.bytes) return b.bytes - a.bytes
  if (a.children !== b.children) return b.children - a.children
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/**
 * Отсортировать кандидатов от главного к проигравшим.
 *
 * Результат зависит только от набора кандидатов, а не от порядка в массиве:
 * два устройства получат один и тот же список. Исходный массив не меняется.
 *
 * @param {Array<{id: string, lastEventAt?, events?, bytes?, sizeBytes?,
 *   children?, createdAt?}>} candidates
 * @param {Map<string, string[]>} [childrenById] карта «id → дети»
 */
export function rankCandidates(candidates, childrenById) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter(candidate => candidate !== null && typeof candidate === 'object')
  return list.slice().sort((left, right) => compareCandidates(left, right, childrenById))
}

/** Список кандидатов из разных форм второго аргумента chooseCanonical. */
function candidateList(value) {
  if (Array.isArray(value)) {
    if (value.every(item => typeof item === 'string')) return { children: value, candidates: [] }
    return { children: undefined, candidates: value.filter(item => item !== null && typeof item === 'object' && typeof item.id === 'string') }
  }
  if (value instanceof Map) return { children: undefined, candidates: [], childrenById: value }
  if (value !== null && typeof value === 'object' && typeof value.id === 'string') return { children: undefined, candidates: [value] }
  return { children: undefined, candidates: [] }
}

/**
 * Выбрать канонический id сессии и проигравших копий.
 *
 * Канонический id — id победителя рейтинга; если у победителя детей нет, а у
 * кого-то из кандидатов есть, канонический id берётся у лучшего из «родителей»:
 * субагенты должны остаться при живом родителе, а не при пустой копии.
 *
 * @param {object} winner победитель рейтинга (объект с id)
 * @param {Array<object>|Array<string>|Map} [candidates] копии той же сессии;
 *   массив строк или `children` — дети победителя, Map — карта «id → дети»
 * @param {object} [options]
 * @param {Map<string, string[]>} [options.childrenById] карта «id → дети»
 * @param {string[]} [options.children] дети победителя
 * @param {string} [options.restoredFrom] причина восстановления (если уже известна)
 * @param {object} [options.tombstones] надгробия зеркала (откуда взять restoredFrom)
 * @returns {{ canonicalId: string, winnerId: string, canonical: object,
 *   winner: object, ranked: object[], restoredFrom: string,
 *   superseded: Array<{id: string, reason: string, canonicalId: string, winnerId: string}>,
 *   supersededIds: string[], children: number, reason: string }}
 */
export function chooseCanonical(winner, candidates = [], options = {}) {
  const parsed = candidateList(candidates)
  const childrenById = parsed.childrenById ?? options.childrenById
  const winnerChildren = options.children ?? parsed.children
  let list = parsed.candidates
  const winnerObject = winner !== null && typeof winner === 'object' && typeof winner.id === 'string' ? winner : undefined
  if (winnerObject !== undefined && !list.some(candidate => candidate.id === winnerObject.id)) {
    list = [winnerObject, ...list]
  }
  const ranked = rankCandidates(list, childrenById)
  const actualWinner = winnerObject ?? ranked[0]
  if (actualWinner === undefined) {
    return {
      canonicalId: '',
      winnerId: '',
      canonical: undefined,
      winner: undefined,
      ranked: [],
      restoredFrom: '',
      superseded: [],
      supersededIds: [],
      children: 0,
      reason: '',
    }
  }
  const childCount = (candidate) => {
    if (candidate === actualWinner && Array.isArray(winnerChildren)) return winnerChildren.length
    return rankChildren(candidate, childrenById)
  }
  // Канонический id: у победителя дети есть — он и есть; нет — ищем лучшего
  // из тех, у кого дети есть (иначе субагенты остались бы без родителя).
  let canonical = actualWinner
  if (childCount(actualWinner) === 0) {
    for (const candidate of ranked) {
      if (childCount(candidate) > 0) {
        canonical = candidate
        break
      }
    }
  }
  const canonicalId = String(canonical.id)
  const winnerId = String(actualWinner.id)
  const superseded = ranked
    .filter(candidate => String(candidate.id) !== canonicalId)
    .map(candidate => ({
      id: String(candidate.id),
      reason: SUPERSEDED_REASON,
      canonicalId,
      winnerId,
    }))
  const fromTombstones = (id) => (options.tombstones === undefined ? '' : restoredFromOf(options.tombstones, id))
  const restoredFrom = typeof options.restoredFrom === 'string' && options.restoredFrom !== ''
    ? options.restoredFrom
    : (typeof actualWinner.restoredFrom === 'string' && actualWinner.restoredFrom !== '' ? actualWinner.restoredFrom
      : (typeof canonical.restoredFrom === 'string' && canonical.restoredFrom !== '' ? canonical.restoredFrom
        : (fromTombstones(canonicalId) || fromTombstones(winnerId) || '')))
  return {
    canonicalId,
    winnerId,
    canonical,
    winner: actualWinner,
    ranked,
    restoredFrom,
    superseded,
    supersededIds: superseded.map(item => item.id),
    children: childCount(canonical),
    reason: superseded.length > 0 ? SUPERSEDED_REASON : '',
  }
}

/** Есть ли каталог сессии в зеркале: только такие сессии можно переносить. */
export function mirrorHasSession(repoDir, projectId, sessionId) {
  // Каталог мог быть создан в реальной форме id (raw у новых сессий) или в
  // legacy-форме с префиксом — ищем обе. Сравнение через NFC: NFD-каталог на
  // диске (macOS) — та же сессия.
  for (const form of idForms(sessionId)) {
    const dir = resolveExistingPath(join(repoDir, 'sessions', projectId, encodeSegment(form)))
    if (existsSync(dir)) return true
  }
  return false
}

/** Реальное имя каталога сессии в зеркале (raw/prefixed) или пустая строка. */
export function mirrorSessionDirName(repoDir, projectId, sessionId) {
  for (const form of idForms(sessionId)) {
    const segment = encodeSegment(form)
    const dir = resolveExistingPath(join(repoDir, 'sessions', projectId, segment))
    if (existsSync(dir)) return segment
  }
  return ''
}

/**
 * Субагенты живых родителей, которых локально нет. Их нельзя удалять из
 * зеркала и нельзя создавать им надгробия — иначе другое устройство потеряло
 * бы детей живого родителя.
 */
export function missingChildren({ allSessions, mirrorView, current, localIds, tombstones }) {
  const childrenMissing = []
  const currentCanon = new Set([...(current ?? [])].map(canonicalSessionKey))
  for (const session of allSessions) {
    for (const childId of descendantsOf(mirrorView.childrenByParent, session.id)) {
      if (currentCanon.has(canonicalSessionKey(childId)) || localIds.has(normalizeSessionId(childId))) continue
      // Явная метка удаления сильнее защиты: пользователь удалил этого
      // ребёнка сам, и зеркало должно с ним расстаться.
      if (isActiveTombstone(tombstoneOf(tombstones, childId))) continue
      if (!childrenMissing.includes(childId)) childrenMissing.push(childId)
    }
  }
  return childrenMissing
}

/** Пустой результат: кандидатов нет, но структура полей та же. */
function emptyResult({ previous, protectedLocalMirror }) {
  return {
    candidates: new Set(),
    planned: new Set(),
    missing: [],
    groups: [],
    groupChildren: new Map(),
    known: previous.size,
    overCount: false,
    overRatio: false,
    needsGroupConfirm: false,
    manualParent: new Set(),
    protectedLocalMirror,
    orphansProtected: [],
    // Сессии, которые план хотел удалить, но их защищает правило (session-rules).
    protectedByRule: [],
    staleTombstones: [],
    warning: undefined,
    blocked: false,
  }
}

/**
 * Посчитать кандидатов на удаление из зеркала для одного проекта.
 *
 * @param home каталог DSH (нужен, чтобы понять, доступен ли каталог сессий)
 * @param config настройки синхронизации (repoDir)
 * @param projectId идентификатор проекта в зеркале
 * @param projectPath локальный путь проекта
 * @param previous id сессий, отправленных этим устройством раньше (state.json)
 * @param current id сессий, которые существуют локально и участвуют в обмене
 * @param localIds id сессий в режиме «локальная» (нормализованные)
 * @param tombstones прочитанные надгробия зеркала
 * @param mirrorView { parentById, childrenByParent, sessions } зеркала
 * @param childrenMissing результат missingChildren() для этого проекта
 * @param rules правила сессий (session-rules.mjs): `protect` защищает сессию от
 *   удаления. Не переданы — защиты по правилам нет (прежнее поведение).
 */
export function planDeletions({
  home,
  config,
  projectId,
  projectPath,
  previous,
  current,
  localIds,
  tombstones,
  mirrorView,
  childrenMissing = [],
  rules,
}) {
  const repoDir = config.repoDir
  const projectDir = join(repoDir, 'sessions', projectId)
  const protectedLocalMirror = new Set()
  const staleTombstones = []
  const sessionsTombstones = tombstones?.sessions ?? {}
  // Идентичность raw/prefixed: сравнения — по канону, вывод — в реальной форме,
  // которая уже известна стору/зеркалу (её ждут состояние и отчёты).
  const canonicalOf = id => canonicalSessionKey(id)
  const currentCanon = new Set([...(current ?? [])].map(canonicalOf))
  const localCanon = new Set([...(localIds ?? [])].map(canonicalOf))
  const originalIdByCanon = new Map()
  const remember = (id) => {
    const canonical = canonicalOf(id)
    if (canonical !== '' && !originalIdByCanon.has(canonical)) originalIdByCanon.set(canonical, id)
  }
  for (const id of previous) remember(id)
  for (const id of current) remember(id)
  for (const id of localIds) remember(id)
  for (const session of mirrorView.sessions ?? []) remember(session.id)
  const originalFor = (id) => originalIdByCanon.get(canonicalOf(id)) ?? id
  // Связи зеркала приходят в реальной форме (raw у новых сессий): обход группы
  // идёт по канону, иначе родитель не находит детей.
  const childrenCanon = new Map()
  for (const [parent, list] of mirrorView.childrenByParent ?? []) {
    const parentKey = canonicalOf(parent)
    if (parentKey === '') continue
    const childrenList = childrenCanon.get(parentKey) ?? []
    for (const child of list ?? []) {
      const childKey = canonicalOf(child)
      if (childKey !== '' && !childrenList.includes(childKey)) childrenList.push(childKey)
    }
    childrenCanon.set(parentKey, childrenList)
  }
  const parentCanon = new Map()
  for (const [child, parent] of mirrorView.parentById ?? []) {
    const childKey = canonicalOf(child)
    const parentKey = canonicalOf(parent)
    if (childKey !== '' && parentKey !== '') parentCanon.set(childKey, parentKey)
  }

  // Кандидаты: сессии, которые это устройство отправляло раньше, но локально
  // их больше нет, плюс сессии с надгробием, которые ещё лежат в зеркале.
  const missing = [...previous].filter(id => !currentCanon.has(canonicalOf(id)) && !localCanon.has(canonicalOf(id)))
  const candidates = new Set(missing)
  for (const storedId of Object.keys(sessionsTombstones)) {
    const sessionId = originalFor(storedId)
    // Локальная сессия не даёт надгробий и не удаляется: она просто живёт на
    // этом устройстве и в зеркале её может не быть вовсе.
    if (localCanon.has(canonicalOf(storedId))) {
      if (mirrorHasSession(repoDir, projectId, sessionId)) protectedLocalMirror.add(sessionId)
      continue
    }
    if (currentCanon.has(canonicalOf(storedId))) {
      // Сессия снова существует — отметка больше не нужна.
      staleTombstones.push(storedId)
      continue
    }
    if (mirrorHasSession(repoDir, projectId, sessionId)) candidates.add(sessionId)
  }

  const base = emptyResult({ previous, protectedLocalMirror })
  base.missing = missing
  base.staleTombstones = staleTombstones
  if (candidates.size === 0) return base

  // Каталог сессий или каталог именно этого проекта недоступен: это почти
  // наверняка сломанный доступ, а не «удалили всё» — удаление пропускаем.
  const root = join(home, 'sessions')
  // Каталог проекта мог быть создан из NFD-пути (macOS) — ищем по NFC-ключу.
  const projectBucket = resolveExistingPath(join(root, projectKey(projectPath ?? '')))
  if (!existsSync(root) || !existsSync(projectBucket)) {
    return { ...base, blocked: true, warning: 'каталог сессий проекта недоступен — удаление из зеркала пропущено' }
  }

  // 1. Переносить в карантин можно только то, что реально лежит в зеркале.
  const planned = new Set([...candidates].filter(id => mirrorHasSession(repoDir, projectId, id)))
  const childrenMissingCanon = new Set((childrenMissing ?? []).map(canonicalOf))
  // 2. Дети живого родителя, которых локально нет, защищены.
  for (const childId of [...planned]) {
    if (childrenMissingCanon.has(canonicalOf(childId))) planned.delete(childId)
  }
  // 3. Родитель уносит с собой детей, которых локально уже нет.
  for (const parentId of [...planned]) {
    for (const childCanon of descendantsOf(childrenCanon, canonicalOf(parentId))) {
      const childId = originalFor(childCanon)
      if (currentCanon.has(childCanon)) continue
      if (localCanon.has(childCanon)) {
        if (mirrorHasSession(repoDir, projectId, childId)) protectedLocalMirror.add(childId)
        continue
      }
      if (childrenMissingCanon.has(childCanon)) continue // ребёнок живого родителя защищён
      if (!mirrorHasSession(repoDir, projectId, childId)) continue
      planned.add(childId)
    }
  }
  // 4. Субагент без родителя в зеркале — осиротевшая копия: без родителя не
  //    удаляем (кроме случая явной метки удаления). Защита идёт по поддереву.
  const mirrorIds = new Set(mirrorView.sessions.map(session => session.id))
  const mirrorCanon = new Set([...mirrorIds].map(canonicalOf))
  const plannedCanon = new Set([...planned].map(canonicalOf))
  const orphanRoots = []
  for (const id of planned) {
    const parentCanonical = parentCanon.get(canonicalOf(id))
    if (parentCanonical === undefined || parentCanonical === '') continue
    if (plannedCanon.has(parentCanonical)) continue
    if (currentCanon.has(parentCanonical) || localCanon.has(parentCanonical)) continue // живой родитель
    if (mirrorCanon.has(parentCanonical)) continue // родитель жив в зеркале
    if (isActiveTombstone(tombstoneOf(tombstones, id))) continue // удаление подтверждено меткой
    orphanRoots.push(id)
  }
  const orphans = [...orphanRoots]
  for (const rootId of orphanRoots) {
    for (const descendantCanon of descendantsOf(childrenCanon, canonicalOf(rootId))) {
      const descendant = originalFor(descendantCanon)
      if (plannedCanon.has(descendantCanon) && !orphans.includes(descendant)) orphans.push(descendant)
    }
  }
  for (const id of orphans) planned.delete(id)

  // 4.5. Правила сессий: `protect` сильнее плана — сессия остаётся в зеркале,
  //      а в план попадает строка «защищена правилом». Наследование идёт по
  //      связям зеркала: ребёнок защищённого родителя тоже защищён. Защита
  //      считается после групп и сирот, чтобы ни один путь удаления её не обошёл.
  const protectedByRule = []
  if (rules !== undefined && rules !== null && planned.size > 0) {
    const resolved = resolveRulesForSessions({
      rules,
      sessions: mirrorView.sessions,
      groups: mirrorView,
      workspaceId: projectId,
    })
    for (const sessionId of [...planned]) {
      const rule = resolved.get(normalizeRuleId(sessionId))
      if (rule === undefined || rule.protect !== true) continue
      planned.delete(sessionId)
      protectedByRule.push({
        id: sessionId,
        protected: true,
        ownerBlocked: rule.ownerBlocked === true,
        overLimit: false,
        ruleSource: rule.ruleSource,
        preset: rule.preset,
        inheritedFrom: rule.inheritedFrom,
        label: PROTECTED_RULE_LABEL,
      })
    }
    protectedByRule.sort((left, right) => left.id.localeCompare(right.id))
  }

  // 5. Группы: родитель и его потомки, которые уходят в этом же прогоне.
  //    Группа — верхний родитель без удаляемого предка (вложенные уровни
  //    входят в неё же, без двойного счёта).
  const hasPlannedAncestor = (id) => {
    const start = canonicalOf(id)
    const seen = new Set([start])
    let parent = parentCanon.get(start)
    while (parent !== undefined && parent !== '' && !seen.has(parent)) {
      if (plannedCanon.has(parent)) return true
      seen.add(parent)
      parent = parentCanon.get(parent)
    }
    return false
  }
  const groups = []
  for (const parent of planned) {
    if (hasPlannedAncestor(parent)) continue
    const children = descendantsOf(childrenCanon, canonicalOf(parent))
      .map(originalFor)
      .filter(child => planned.has(child))
    if (children.length > 0) groups.push({ parent, children: children.sort(), size: 1 + children.length })
  }
  // Ближайший удаляемый родитель каждого ребёнка — для метки и карантина.
  const groupChildren = new Map()
  const depthOfCanon = new Map()
  for (const id of planned) depthOfCanon.set(id, depthOf(parentCanon, canonicalOf(id)))
  const plannedDeepFirst = [...planned].sort((left, right) => depthOfCanon.get(right) - depthOfCanon.get(left))
  for (const parentId of plannedDeepFirst) {
    for (const childCanon of descendantsOf(childrenCanon, canonicalOf(parentId))) {
      const childId = originalFor(childCanon)
      if (planned.has(childId) && !groupChildren.has(childId)) groupChildren.set(childId, parentId)
    }
  }

  // Явная ручная метка родителя — это уже подтверждённое удаление: повторно
  // спрашивать пользователя не нужно.
  const manualParent = new Set()
  for (const id of planned) {
    const entry = tombstoneOf(tombstones, id)
    if (entry !== undefined && isActiveTombstone(entry) && entry.by === 'owner'
      && (entry.reason === 'manual' || entry.reason === CHILDREN_REASON)) {
      manualParent.add(id)
    }
  }

  const known = previous.size
  return {
    candidates,
    planned,
    missing,
    groups,
    groupChildren,
    known,
    overCount: planned.size > PRUNE_MAX_COUNT,
    overRatio: known > 0 && planned.size / known > PRUNE_MAX_RATIO,
    needsGroupConfirm: groups.some(group => !manualParent.has(group.parent)),
    manualParent,
    protectedLocalMirror,
    orphansProtected: orphans.slice(0, 50),
    protectedByRule,
    staleTombstones,
    warning: undefined,
    blocked: false,
  }
}

/**
 * Человекочитаемая причина удаления для одной сессии плана.
 * @returns {{ reason: string, humanReason: string, parent?: string, groupChild: boolean }}
 */
/** Первый ключ коллекции, эквивалентный id (raw/prefixed). */
function equivalentKeyOf(keys, sessionId) {
  for (const key of keys) {
    if (sameSessionId(key, sessionId)) return key
  }
  return undefined
}

export function deletionReason({ sessionId, planned, groupChildren, missing, tombstones }) {
  const groupParentKey = equivalentKeyOf(groupChildren.keys(), sessionId)
  const groupParent = groupParentKey === undefined ? undefined : groupChildren.get(groupParentKey)
  if (groupParent !== undefined && [...planned].some(id => sameSessionId(id, groupParent))) {
    return { reason: CHILDREN_REASON, humanReason: 'удалено вместе с родителем', parent: groupParent, groupChild: true }
  }
  const entry = tombstoneOf(tombstones, sessionId)
  if (entry !== undefined && isActiveTombstone(entry)) {
    return { reason: entry.reason ?? 'prune', humanReason: 'отметка другого устройства', groupChild: false }
  }
  if ([...missing].some(id => sameSessionId(id, sessionId))) return { reason: 'prune', humanReason: 'удалено локально', groupChild: false }
  return { reason: 'prune', humanReason: 'отметка другого устройства', groupChild: false }
}

// --- предохранители автоудаления (M7, инцидент 25.11) ----------------------
//
// Автоудаление локальных копий по метке другого устройства — самое опасное
// место синхронизации: после восстановления сессий из архива метки могут быть
// старее живых логов, а в зеркале — лежать пачка старых удалений. Поэтому
// решение «удалять или нет» вынесено в чистые функции этого блока, чтобы его
// проверяли и pull, и «повторно применить метки», и подтверждённое удаление.

/**
 * Окно прощения: метка считается «совсем свежей», если лог новее её не больше
 * чем на минуту. Импорт в том же прогоне пишет лог уже после метки — без окна
 * такой лог выглядел бы «воскресшим» и удаление никогда не доезжало.
 */
export const RESTORED_GRACE_MS = 60_000
/** Код причины «удаление остановлено предохранителем». */
export const DELETIONS_BLOCKED_REASON = { mass: 'mass', stale: 'stale', disabled: 'disabled' }
const DELETIONS_DAY_MS = 24 * 60 * 60_000

/** Время метки удаления в мс; undefined — время неизвестно или битое. */
export function tombstoneTime(tombstone) {
  const raw = tombstone?.at
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw ?? ''))
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Лог сессии новее метки удаления: сессию восстановили или продолжили после
 * удаления. Такую копию автоудаление не трогает, а метка получает
 * reason=restored, чтобы следующая попытка не повторяла удаление.
 *
 * @param tombstone метка удаления.
 * @param logMtimeMs время последней записи лога в мс (mtime файла).
 * @param options.graceMs окно прощения (по умолчанию минута).
 * @returns {boolean}
 */
export function logNewerThanTombstone(tombstone, logMtimeMs, { graceMs = RESTORED_GRACE_MS } = {}) {
  const at = tombstoneTime(tombstone)
  if (!Number.isFinite(at) || !Number.isFinite(logMtimeMs)) return false
  const grace = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : RESTORED_GRACE_MS
  return logMtimeMs > at + grace
}

/**
 * Корень операции удаления: метка, по которой уходит группа.
 *
 * Метка ребёнка (`children`) ссылается на родителя, поэтому «операция» — это
 * верхняя метка цепочки; для группы «родитель + субагенты» она одна.
 *
 * @param marks карта id → активная метка.
 * @param sessionId сессия, для которой ищем корень.
 */
export function deletionRootOf(marks, sessionId) {
  /** Ключ коллекции, эквивалентный id (точное совпадение, затем канон). */
  const findKey = (id) => {
    const canonical = canonicalSessionKey(id)
    if (canonical === '') return undefined
    if (marks instanceof Map) {
      if (marks.has(id)) return id
      for (const key of marks.keys()) {
        if (canonicalSessionKey(key) === canonical) return key
      }
      return undefined
    }
    if (marks?.[id] !== undefined) return id
    for (const key of Object.keys(marks ?? {})) {
      if (canonicalSessionKey(key) === canonical) return key
    }
    return undefined
  }
  const seen = new Set()
  let current = sessionId
  for (;;) {
    const currentKey = findKey(current)
    const mark = currentKey === undefined ? undefined : (marks instanceof Map ? marks.get(currentKey) : marks[currentKey])
    const parent = typeof mark?.parent === 'string' ? mark.parent : ''
    if (parent === '') return currentKey ?? current
    const parentCanonical = canonicalSessionKey(parent)
    if (parentCanonical === '' || seen.has(parentCanonical)) return currentKey ?? current
    seen.add(parentCanonical)
    const parentKey = findKey(parent)
    if (parentKey === undefined) return currentKey ?? current
    current = parentKey
  }
}

/** Метка из карты id → метка с учётом форм id (raw/prefixed). */
function markOf(marks, sessionId) {
  if (!(marks instanceof Map)) {
    if (marks === null || marks === undefined) return undefined
    const key = findSessionKey(marks, sessionId)
    return key === undefined ? undefined : marks[key]
  }
  if (marks.has(sessionId)) return marks.get(sessionId)
  const canonical = canonicalSessionKey(sessionId)
  for (const [key, mark] of marks) {
    if (canonicalSessionKey(key) === canonical) return mark
  }
  return undefined
}

/**
 * Массовый предохранитель автоудаления.
 *
 * Ничего не удаляется, если:
 *   - `autoApply` выключен (`reason: 'disabled'`);
 *   - хотя бы одна метка старше `maxTombstoneAgeDays` (`reason: 'stale'`);
 *   - независимых операций удаления больше `maxAutoRemove` (`reason: 'mass'`).
 *
 * Одна операция — одна метка-корень: группа «родитель + субагенты» уходит
 * вместе и считается одним удалением, а не пачкой. Поэтому `count` в результате
 * — сколько сессий затронуто, а решение по массе принимается по числу
 * независимых удалений (`details.rootsCount`).
 *
 * @param candidates id сессий, которые были бы удалены.
 * @param rootBySession карта id сессии → id метки-корня операции.
 * @param marks карта id → активная метка.
 * @param settings нормализованные настройки deletions (config.deletions).
 * @param now текущее время в мс (для тестов).
 * @returns {undefined|{count: number, ids: string[], reason: string, details: object}}
 *   undefined — предохранитель не сработал, удалять можно.
 */
export function deletionGuardViolation({
  candidates,
  rootBySession = new Map(),
  marks = new Map(),
  settings = {},
  now = Date.now(),
} = {}) {
  const ids = [...new Set(Array.isArray(candidates) ? candidates : [])]
    .filter(id => typeof id === 'string' && id !== '')
    .sort()
  if (ids.length === 0) return undefined
  const current = Number.isFinite(now) ? now : Date.now()
  const autoApply = settings.autoApply !== false
  const maxAutoRemove = Number.isFinite(settings.maxAutoRemove) && settings.maxAutoRemove >= 0
    ? Math.trunc(settings.maxAutoRemove)
    : 3
  const maxTombstoneAgeDays = Number.isFinite(settings.maxTombstoneAgeDays) && settings.maxTombstoneAgeDays >= 0
    ? settings.maxTombstoneAgeDays
    : 7
  const details = { maxAutoRemove, maxTombstoneAgeDays, autoApply, sessions: ids.length, rootsCount: 0 }
  if (!autoApply) {
    return { count: ids.length, ids, reason: DELETIONS_BLOCKED_REASON.disabled, details }
  }
  // Старые метки — след давно прошедшего удаления (например, зеркало из архива):
  // автоудалять по ним нельзя, только подтверждённо.
  const staleIds = []
  let oldestMs
  for (const sessionId of ids) {
    const at = tombstoneTime(markOf(marks, sessionId))
    if (!Number.isFinite(at)) continue
    if (current - at > maxTombstoneAgeDays * DELETIONS_DAY_MS) {
      staleIds.push(sessionId)
      if (!Number.isFinite(oldestMs) || at < oldestMs) oldestMs = at
    }
  }
  if (staleIds.length > 0) {
    return {
      count: ids.length,
      ids,
      reason: DELETIONS_BLOCKED_REASON.stale,
      details: {
        ...details,
        staleCount: staleIds.length,
        staleIds: staleIds.slice(0, 100),
        oldestAt: new Date(oldestMs).toISOString(),
      },
    }
  }
  const roots = [...new Set(ids.map(sessionId => rootBySession.get(sessionId) ?? sessionId))]
  details.rootsCount = roots.length
  details.roots = roots.slice(0, 100)
  if (roots.length > maxAutoRemove) {
    return { count: ids.length, ids, reason: DELETIONS_BLOCKED_REASON.mass, details }
  }
  return undefined
}

/**
 * Строка-предупреждение для last-run и панели: предохранитель остановил
 * автоудаление, разбираться нужно в карточке «Удаления».
 * @param count сколько меток/сессий удержано.
 */
export function deletionsBlockedMessage(count) {
  const value = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0
  return `автоудаление остановлено: ${value} меток — проверьте „Удаления“`
}

/** Коды причин удаления сессий из набора (для pendingDeletions.reasons). */
export function deletionReasonsOf(ids, marks) {
  const reasons = new Set()
  for (const sessionId of ids ?? []) {
    const reason = markOf(marks, sessionId)?.reason
    reasons.add(typeof reason === 'string' && reason !== '' ? reason : 'manual')
  }
  return [...reasons].sort()
}

// --- восстановление: тот же id и карантин проигравшей копии (H4) -----------

/**
 * Канонический id восстановления: DSH всегда хранит id с префиксом `session-`,
 * поэтому короткий id приводится к полному. Без этого восстановление создало бы
 * копию под «новым» id.
 */
export function canonicalRestoreId(sessionId) {
  return normalizeSessionId(sessionId)
}

/** Сопоставить канонические id и ключи надгробий (записи могли писаться иначе). */
export function resolveTombstoneIds({ tombstones, ids = [], all = false }) {
  const entries = tombstones?.sessions ?? {}
  const byCanonical = new Map()
  for (const [storedId, entry] of Object.entries(entries)) {
    if (entry === null || typeof entry !== 'object') continue
    byCanonical.set(normalizeSessionId(storedId), { storedId, entry })
  }
  const requested = all
    ? [...byCanonical.values()]
        .filter(({ entry }) => isActiveTombstone(entry))
        .map(({ storedId }) => storedId)
    : ids
  const canonical = []
  const stored = []
  const missing = []
  for (const id of requested) {
    const key = normalizeSessionId(id)
    if (key === '') continue
    const hit = byCanonical.get(key)
    if (hit === undefined) {
      missing.push(key)
      continue
    }
    if (!canonical.includes(key)) canonical.push(key)
    if (!stored.includes(hit.storedId)) stored.push(hit.storedId)
  }
  return { canonical, stored, missing }
}

/** Каталог карантина проигравшей копии: рядом с обычным, но с меткой. */
export function supersededQuarantineDir(repoDir, projectId, sessionId, now = Date.now()) {
  const stamp = new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
  return join(repoDir, 'sessions', projectId, QUARANTINE_DIR, `${encodeSegment(sessionId)}${SUPERSEDED_TAG}${stamp}`)
}

/**
 * Проект, в карантине которого лежит сессия: для записей надгробий без
 * `projectId` и для восстановления по короткому id. Ищет обе формы id и обе
 * раскладки (`_deleted/<id>`, `_deleted/<stamp>/<id>`).
 */
export function findQuarantineProject(repoDir, sessionId) {
  if (repoDir === '') return ''
  try {
    for (const entry of readdirSync(join(repoDir, 'sessions'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const root = join(repoDir, 'sessions', entry.name, QUARANTINE_DIR)
      for (const form of idForms(sessionId)) {
        const segment = encodeSegment(form)
        if (existsSync(join(root, segment, LOG_NAME))) return entry.name
        let stamps = []
        try {
          stamps = readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name)
        } catch {
          stamps = []
        }
        for (const stamp of stamps) {
          if (existsSync(join(root, stamp, segment))) return entry.name
        }
      }
    }
  } catch {
    return ''
  }
  return ''
}

/** Найти карантин проигравшей копии, если он уже есть (обе формы id). */
export function findSupersededQuarantine(repoDir, projectId, sessionId) {
  const root = join(repoDir, 'sessions', projectId, QUARANTINE_DIR)
  try {
    let found
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const form of idForms(sessionId)) {
        if (!entry.name.startsWith(`${encodeSegment(form)}${SUPERSEDED_TAG}`)) continue
        found = join(root, entry.name)
      }
    }
    return found
  } catch {
    return undefined
  }
}

/**
 * Живая копия в зеркале конфликтует с карантинной (восстанавливаемой) копией:
 * переносим живую в карантин с причиной `superseded`, чтобы восстановление
 * вернуло именно удалённую версию, а ничего не потерялось.
 *
 * Ничего не делает, если живой копии нет, карантина нет или содержимое логов
 * совпадает (это та же копия — перезаписывать нечего).
 *
 * @returns {{ superseded: boolean, code: string, dir?: string }}
 */
export async function quarantineSupersededCopy({
  repoDir,
  projectId,
  sessionId,
  deviceId = 'device',
  now = Date.now(),
} = {}) {
  if (typeof repoDir !== 'string' || repoDir === '' || typeof projectId !== 'string' || projectId === '') {
    return { superseded: false, code: 'no-project' }
  }
  // Реальная форма каталога: raw у новых сессий, prefixed у legacy.
  const liveName = mirrorSessionDirName(repoDir, projectId, sessionId)
  if (liveName === '') return { superseded: false, code: 'no-live-copy' }
  const liveDir = join(repoDir, 'sessions', projectId, liveName)
  const quarantine = await findMirrorQuarantine(repoDir, sessionId, projectId)
  if (quarantine === undefined || !existsSync(join(quarantine.dir, LOG_NAME))) {
    return { superseded: false, code: 'no-quarantine-copy' }
  }

  let same = false
  try {
    const liveBytes = await readFile(join(liveDir, LOG_NAME))
    const quarantineBytes = await readFile(join(quarantine.dir, LOG_NAME))
    same = splitLog(liveBytes).tail.equals(splitLog(quarantineBytes).tail)
  } catch {
    same = false
  }
  if (same) return { superseded: false, code: 'same-copy' }

  const target = supersededQuarantineDir(repoDir, projectId, liveName, now)
  try {
    await mkdir(dirname(target), { recursive: true })
    await rename(liveDir, target)
    await writeFile(
      join(target, 'deleted-at.json'),
      `${JSON.stringify({
        at: new Date(Number.isFinite(now) ? now : Date.now()).toISOString(),
        reason: SUPERSEDED_REASON,
        by: 'sync',
        device: deviceId,
        keptFor: 'restore',
      }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    return { superseded: false, code: 'rename-failed' }
  }
  return { superseded: true, code: SUPERSEDED_REASON, dir: target }
}

/**
 * Причина, по которой пометка удаления была снята: для журнала восстановлений
 * нужен `restoredFrom` (manual/prune/expired/replaced/children…).
 */
export function restoredFromOf(tombstones, sessionId) {
  const key = normalizeSessionId(sessionId)
  const entries = tombstones?.sessions ?? {}
  for (const [storedId, entry] of Object.entries(entries)) {
    if (normalizeSessionId(storedId) !== key) continue
    const from = typeof entry?.restoredFrom === 'string' ? entry.restoredFrom : entry?.reason
    return typeof from === 'string' ? from : ''
  }
  return ''
}
