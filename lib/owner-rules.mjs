/**
 * Владелец сессии (P1-2C, вариант C): `ownerDevice` = устройство, создавшее
 * сессию, для ВСЕХ сессий. Владелец запрещает чужую запись/удаление, чтение
 * остаётся разрешённым (это уже делает движок синхронизации).
 *
 * Задача миграции — назначить владельца всем локальным сессиям, но не ошибиться
 * с импортированными: у сессии, созданной на другой машине, в зеркале лежит
 * `session.json` с `path` этой машины (`J:\Harness`), а на «домашней» машине
 * локальный путь проекта другой (`E:\DeepSeek Harness`). Поэтому:
 *
 * - sidecar'ы есть и хотя бы один `path` совпадает с локальным путём одного из
 *   `config.projects` → сессия создана здесь, владелец = `config.deviceId`;
 * - sidecar'ы есть, но пути чужие → это импорт; владельца назначит её машина,
 *   правило приедет профилем (`writeRulesProfile`), поэтому не трогаем;
 * - sidecar'ов нет → локальная сессия, ещё не попавшая в зеркало (новая) —
 *   владелец = `config.deviceId`.
 *
 * Файл правил — `~/.dsh/dsh-sync/session-rules.json` (см. `lib/session-rules.mjs`),
 * копия для второго устройства — `profile/session-rules.json` в зеркале.
 *
 * Модуль ничего не читает из живого DSH сам: `home`, `config` и локальные
 * сессии приходят параметрами (тесты работают на temp-каталогах).
 *
 * Используется CLI (`dsh-sync rules owners [--apply]`), host-маршрутом
 * `POST /api/dsh-sync/rules/owners` и автоназначением в `autoTick`.
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { projectEntries } from './config.mjs'
import { decodeSegment, normalizeUnicode } from './format.mjs'
import {
  isoTime,
  normalizeRuleFields,
  normalizeRules,
  readSessionRules,
  rulesPath,
  writeRulesProfile,
  writeSessionRules,
} from './session-rules.mjs'
import { existingSessionIds, normalizeSessionId } from './session-modes.mjs'

/** Причина назначения: у сессии в зеркале есть sidecar с локальным путём. */
export const OWNER_REASON_LOCAL_SIDECAR = 'local-sidecar'
/** Причина назначения: sidecar'ов нет — локальная новая сессия. */
export const OWNER_REASON_LOCAL_NEW = 'local-new'
/** Причина пропуска: sidecar с чужого устройства (импортированная сессия). */
export const OWNER_REASON_FOREIGN = 'foreign-sidecar'
/** Причина назначения: сессия впервые появилась в зеркале с локальным путём. */
export const OWNER_REASON_FIRST_LOCAL = 'first-local'
/** Причина пропуска: сессия впервые появилась в зеркале с чужим путём. */
export const OWNER_REASON_FIRST_FOREIGN = 'first-foreign'
/** Причина пропуска: копии и у своей, и у чужой машины, первой в истории нет. */
export const OWNER_REASON_AMBIGUOUS = 'ambiguous-sidecar'
/** Каталог бэкапов файла правил в `~/.dsh/dsh-sync/backups/<stamp>/`. */
export const OWNER_BACKUPS_DIR = 'backups'
/** Имя копии правил перед миграцией владельцев. */
export const OWNER_BACKUP_NAME = 'session-rules.before-owner.json'
/** Разумный предел обхода sidecar'ов зеркала (защита от огромных каталогов). */
export const MIRROR_SIDECARS_LIMIT = 5000

const SIDECAR_NAME = 'session.json'
// Конфликтующие копии облачных клиентов — мусор, а не сессии (как в store.mjs).
const CONFLICT_COPY_RE = /конфликт|conflicted copy|conflict copy/i

// --- пути -------------------------------------------------------------------

/**
 * Ключ пути для сравнения «своя/чужая машина».
 *
 * Windows-путь (диск `E:` или обратные слэши) приводится к нижнему регистру,
 * `/` заменяется на `\`, хвостовые слэши убираются. POSIX-путь сравнивается
 * как есть (регистр значим), только без хвостового `/`. Определяем стиль по
 * самому пути, а не по ОС: в общем зеркале могут лежать пути обеих машин.
 */
export function normalizePathKey(value) {
  const raw = typeof value === 'string' ? normalizeUnicode(value).trim() : ''
  if (raw === '') return ''
  const windows = /^[A-Za-z]:[\\/]/.test(raw) || raw.includes('\\')
  if (windows) {
    const trimmed = raw.replace(/\//g, '\\').replace(/\\+$/, '')
    return trimmed === '' ? '\\' : trimmed.toLowerCase()
  }
  const trimmed = raw.replace(/\/+$/, '')
  if (trimmed !== '') return trimmed
  return raw.startsWith('/') ? '/' : ''
}

/**
 * Декодировать `encodeSegment`: `~0020` → пробел (id сессии в каталоге).
 * Результат — в NFC, поэтому сегмент, записанный из NFD-id, совпадает с NFC-id.
 */
export { decodeSegment }

/**
 * Первое появление сессии в зеркале по истории git:
 * `sessions/<project>/<id>/…` в коммите с `--diff-filter=A`.
 *
 * Нужен, чтобы отличить создателя от импортированной копии: у сессии может
 * быть два sidecar'а (свой и чужой путь). Берём проект, где она появилась
 * раньше всех, и смотрим путь в его sidecar'е.
 *
 * Один проход `git log --reverse --diff-filter=A --name-only`; ошибки git,
 * отсутствие истории или битый вывод → пустая Map (план уйдёт в безопасный
 * fallback: смешанные копии пропускаются как ambiguous).
 *
 * @param {string|{repoDir: string}} input каталог зеркала (строка или объект)
 * @returns {Map<string, {project: string, at: number, commit: string}>}
 */
export function firstSeenProjects(input) {
  const repoDir = typeof input === 'string' ? input : input?.repoDir
  const result = new Map()
  if (typeof repoDir !== 'string' || repoDir === '') return result
  let output = ''
  try {
    const run = spawnSync('git', [
      '-C', repoDir,
      '-c', 'core.quotepath=false',
      'log', '--reverse', '--diff-filter=A', '--name-only',
      '--pretty=format:%H%x09%at', '--', 'sessions/',
    ], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
    if (run.status !== 0 || typeof run.stdout !== 'string') return result
    output = run.stdout
  } catch {
    return result
  }
  let current = { commit: '', at: 0 }
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const header = /^([0-9a-f]{7,40})\t([0-9]+)$/i.exec(line)
    if (header) {
      current = { commit: header[1], at: Number(header[2]) || 0 }
      continue
    }
    const match = /^sessions\/([^/]+)\/([^/]+)\//.exec(line)
    if (!match) continue
    const id = normalizeSessionId(decodeSegment(match[2]))
    if (id === '' || result.has(id)) continue
    result.set(id, { project: match[1], at: current.at, commit: current.commit })
  }
  return result
}

// --- sidecar'ы зеркала -------------------------------------------------------

async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Прочитать `session.json` рядом с копией сессии; битый — undefined. */
async function readSidecar(path) {
  try {
    const parsed = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Собрать sidecar'ы зеркала по id сессии:
 * `repo/sessions/<project>/<id>/session.json` → `Map<session-<id>, [{project, path}]>`.
 *
 * Битые, отсутствующие и конфликтные (`Конфликтующая копия …`) каталоги
 * пропускаются: миграция не должна падать из-за одного испорченного файла.
 * `limit` ограничивает число прочитанных sidecar'ов (по умолчанию
 * `MIRROR_SIDECARS_LIMIT`).
 *
 * `keepBroken: true` оставляет для битого `session.json` запись с пустым
 * путём: план тогда считает сессию чужой (безопасно — владельца не назначает),
 * а не «ещё не попавшей в зеркало».
 *
 * @param {string} repoDir каталог зеркала
 * @param {{limit?: number, keepBroken?: boolean}} [options]
 * @returns {Promise<Map<string, Array<{project: string, path: string, broken?: boolean}>>>}
 */
export async function mirrorSidecarsById(repoDir, options = {}) {
  const result = new Map()
  if (typeof repoDir !== 'string' || repoDir === '') return result
  const limit = Number.isFinite(options.limit) && options.limit > 0
    ? Math.trunc(options.limit)
    : MIRROR_SIDECARS_LIMIT
  const keepBroken = options.keepBroken === true
  const root = join(repoDir, 'sessions')
  let seen = 0
  for (const project of await listDir(root)) {
    if (!project.isDirectory() || CONFLICT_COPY_RE.test(project.name)) continue
    const projectDir = join(root, project.name)
    for (const entry of await listDir(projectDir)) {
      if (!entry.isDirectory() || CONFLICT_COPY_RE.test(entry.name)) continue
      if (seen >= limit) return result
      seen += 1
      const parsed = await readSidecar(join(projectDir, entry.name, SIDECAR_NAME))
      if (parsed === undefined) {
        if (!keepBroken || !existsSync(join(projectDir, entry.name, SIDECAR_NAME))) continue
        const brokenId = normalizeSessionId(decodeSegment(entry.name))
        if (brokenId === '') continue
        const list = result.get(brokenId)
        const broken = { project: project.name, path: '', broken: true }
        if (list === undefined) result.set(brokenId, [broken])
        else list.push(broken)
        continue
      }
      const rawId = typeof parsed.id === 'string' && parsed.id.trim() !== ''
        ? parsed.id
        : decodeSegment(entry.name)
      const id = normalizeSessionId(rawId)
      if (id === '') continue
      const sidecar = {
        project: project.name,
        path: typeof parsed.path === 'string' ? parsed.path.trim() : '',
      }
      const list = result.get(id)
      if (list === undefined) result.set(id, [sidecar])
      else list.push(sidecar)
    }
  }
  return result
}

// --- план и миграция ---------------------------------------------------------

/** Идентификаторы локальных сессий: строки, объекты `{id}`/`{header}`, Set. */
function localSessionIdList(localSessions) {
  const ids = []
  const seen = new Set()
  for (const item of localSessions ?? []) {
    const raw = typeof item === 'string'
      ? item
      : item?.id ?? item?.sessionId ?? item?.header?.id ?? ''
    const id = normalizeSessionId(raw)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** Локальные пути проектов из конфига — ключи сравнения со sidecar.path. */
function localPathKeys(config) {
  const keys = new Set()
  for (const [, entry] of projectEntries(config ?? {})) {
    const path = typeof entry?.path === 'string' ? entry.path.trim() : ''
    if (path === '') continue
    keys.add(normalizePathKey(path))
  }
  return keys
}

/**
 * План назначения владельцев: какие локальные сессии получить `ownerDevice`,
 * какие пропустить (импорт) и какие уже имеют владельца.
 *
 * Создатель определяется по **первому появлению** сессии в зеркале
 * (`firstSeenProjects`): у сессии может быть два sidecar'а — свой и
 * импортированный. Если истории git нет, безопасный fallback:
 * все пути sidecar'ов свои → владелец этот; есть хоть один чужой/неизвестный →
 * `ambiguous` (не назначаем, чтобы две машины не назначили разных владельцев).
 *
 * @param {object} options
 * @param {string} options.home каталог DSH (файл правил)
 * @param {object} options.config конфиг синхронизации (`deviceId`, `projects`, `repoDir`)
 * @param {Iterable} [options.localSessions] локальные сессии; без него — по каталогу `sessions`
 * @param {Map} [options.sidecars] результат `mirrorSidecarsById`; без него — читается зеркало
 * @param {Map} [options.firstSeen] результат `firstSeenProjects`; без него история недоступна
 * @param {boolean} [options.firstSeenAvailable] переопределить признак «история есть»
 * @param {object} [options.rules] уже прочитанные правила (иначе читаются из `home`)
 * @param {object} options.now время бэкапа/записи
 * @returns {Promise<{entries: object[], foreign: object[], ambiguous: object[], skippedForeign: number, skippedAmbiguous: number, firstSeenAvailable: boolean, firstSeenUnavailable: boolean, alreadyOwned: number, total: number, deviceId: string}>}
 */
export async function planOwnerRules({
  home,
  config,
  localSessions,
  sidecars,
  firstSeen,
  firstSeenAvailable: firstSeenAvailableOption,
  rules,
  now,
} = {}) {
  const deviceId = typeof config?.deviceId === 'string' ? config.deviceId.trim() : ''
  if (deviceId === '') throw new Error('назначение владельцев: в конфиге не задан deviceId')
  const store = rules ?? await readSessionRules(home)
  const ids = localSessionIdList(localSessions ?? await existingSessionIds(home))
  const localPaths = localPathKeys(config)
  const sidecarMap = sidecars instanceof Map
    ? sidecars
    // keepBroken: битый session.json — не повод назначить владельца этой машины
    // импортированной сессии; неизвестный путь считаем чужим.
    : await mirrorSidecarsById(config?.repoDir, { keepBroken: true })
  // История git приходит параметром: план не должен сам запускать git (его
  // зовут автотакты). Без карты истории — безопасный fallback ниже.
  const history = firstSeen instanceof Map ? firstSeen : new Map()
  const firstSeenAvailable = typeof firstSeenAvailableOption === 'boolean'
    ? firstSeenAvailableOption
    : firstSeen instanceof Map && firstSeen.size > 0

  const entries = []
  const foreign = []
  const ambiguous = []
  let alreadyOwned = 0
  for (const id of ids) {
    const existing = store?.sessions?.[id]
    const owner = typeof existing?.ownerDevice === 'string' ? existing.ownerDevice.trim() : ''
    if (owner !== '') {
      alreadyOwned += 1
      continue
    }
    // Явный protect:false не перезаписываем; иначе правило владельца защищает.
    const protect = typeof existing?.protect === 'boolean' ? existing.protect : true
    const list = sidecarMap.get(id) ?? []
    const first = history.get(id)
    if (first !== undefined) {
      // Создатель — проект первого появления: его sidecar.path и решает,
      // даже если вторая копия (импорт) указывает на локальный путь.
      const firstSidecar = list.find((sidecar) => sidecar.project === first.project)
      const firstPath = typeof firstSidecar?.path === 'string' ? firstSidecar.path : ''
      if (firstPath !== '' && localPaths.has(normalizePathKey(firstPath))) {
        entries.push({
          id,
          ownerDevice: deviceId,
          protect,
          reason: OWNER_REASON_FIRST_LOCAL,
          evidence: [{ project: first.project, path: firstPath, at: first.at, commit: first.commit }],
        })
      } else if (firstPath !== '') {
        // Импорт с другой машины: владельца назначит она, правило приедет профилем.
        foreign.push({
          id,
          reason: OWNER_REASON_FIRST_FOREIGN,
          evidence: [{ project: first.project, path: firstPath, at: first.at, commit: first.commit }],
        })
      } else {
        // Первый проект в истории есть, но его sidecar сейчас не найден/битый.
        ambiguous.push({
          id,
          reason: OWNER_REASON_AMBIGUOUS,
          evidence: list.map(({ project, path }) => ({ project, path })),
        })
      }
      continue
    }
    if (list.length === 0) {
      // sidecar'ов нет вовсе — локальная сессия, ещё не попавшая в зеркало.
      entries.push({
        id,
        ownerDevice: deviceId,
        protect,
        reason: OWNER_REASON_LOCAL_NEW,
        evidence: [],
      })
      continue
    }
    // Первого появления в истории нет (нет git, старые данные или сессия
    // добавлена не через коммит). Назначаем только если ВСЕ пути свои.
    const hasUnknown = list.some((sidecar) => sidecar.path === '')
    const hasForeign = list.some((sidecar) => sidecar.path !== '' && !localPaths.has(normalizePathKey(sidecar.path)))
    if (!hasUnknown && !hasForeign) {
      entries.push({
        id,
        ownerDevice: deviceId,
        protect,
        reason: OWNER_REASON_LOCAL_SIDECAR,
        evidence: list.map(({ project, path }) => ({ project, path })),
      })
      continue
    }
    // Своя и чужая копии без истории: не назначаем, иначе вторая машина
    // назначит другого владельца для той же сессии.
    ambiguous.push({
      id,
      reason: OWNER_REASON_AMBIGUOUS,
      evidence: list.map(({ project, path }) => ({ project, path })),
    })
  }
  return {
    entries,
    foreign,
    ambiguous,
    skippedForeign: foreign.length,
    skippedAmbiguous: ambiguous.length,
    firstSeenAvailable,
    firstSeenUnavailable: !firstSeenAvailable,
    alreadyOwned,
    total: ids.length,
    deviceId,
    localPaths: [...localPaths],
    generatedAt: isoTime(now),
  }
}

/** Бэкап файла правил в `dsh-sync/backups/<stamp>/session-rules.before-owner.json`. */
async function backupRulesFile(home, now) {
  if (typeof home !== 'string' || home === '') return null
  const source = rulesPath(home)
  if (!existsSync(source)) return null
  const stamp = isoTime(now).replace(/[:.]/g, '-')
  const dir = join(home, 'dsh-sync', OWNER_BACKUPS_DIR, stamp)
  const target = join(dir, OWNER_BACKUP_NAME)
  await mkdir(dir, { recursive: true })
  await copyFile(source, target)
  return target
}

/**
 * Записать назначения: слить `ownerDevice`(+protect) в правила, не затирая
 * другие поля и другие записи, и обновить копию профиля в зеркале.
 */
async function applyOwnerEntries({ home, config, rules, entries, now, auto = false } = {}) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) return { assigned: 0, backup: null, profileWritten: false, rules }
  const store = normalizeRules(rules ?? await readSessionRules(home))
  const at = isoTime(now)
  let storeTime = Date.parse(at)
  for (const entry of list) {
    const existing = store.sessions[entry.id] ?? {}
    const tombstoneTime = Date.parse(store.deleted?.[entry.id]?.updatedAt ?? '')
    const updatedAt = Number.isFinite(tombstoneTime) && tombstoneTime >= Date.parse(at)
      ? new Date(tombstoneTime + 1).toISOString()
      : at
    if (Number.isFinite(Date.parse(updatedAt))) storeTime = Math.max(storeTime, Date.parse(updatedAt))
    store.sessions[entry.id] = normalizeRuleFields({
      ...existing,
      ownerDevice: entry.ownerDevice,
      protect: entry.protect,
      autoOwner: auto === true,
      updatedAt,
    })
    if (store.deleted !== undefined) delete store.deleted[entry.id]
  }
  store.updatedAt = Number.isFinite(storeTime) ? new Date(storeTime).toISOString() : at
  const backup = await backupRulesFile(home, now)
  const saved = await writeSessionRules(home, store)
  let profileWritten = false
  if (config?.profile?.enabled !== false && typeof config?.repoDir === 'string' && config.repoDir !== '') {
    try {
      await writeRulesProfile({ repoDir: config.repoDir, rules: saved })
      profileWritten = true
    } catch {
      // профильный слой может быть недоступен — правила остаются локальными
    }
  }
  return { assigned: list.length, backup, profileWritten, rules: saved }
}

/**
 * Миграция владельцев: dry-run по умолчанию, при `apply` — бэкап, запись правил
 * и копии профиля в зеркало. Создатель определяется по истории git зеркала
 * (`firstSeenProjects`); без истории — безопасный fallback плана.
 * Возвращает план и итог:
 * `{ applied, planned, assigned, backup, entries, foreign, ambiguous,
 *    skippedForeign, skippedAmbiguous, firstSeenAvailable, firstSeenUnavailable,
 *    alreadyOwned, total, profileWritten }`.
 */
export async function migrateOwnerRules({
  home,
  config,
  rules,
  apply = false,
  localSessions,
  sidecars,
  firstSeen,
  now,
} = {}) {
  const store = rules ?? await readSessionRules(home)
  // История git читается один раз на миграцию: по ней видно, какая машина
  // создала сессию, даже если в зеркале есть копии обеих машин.
  const history = firstSeen instanceof Map
    ? firstSeen
    : firstSeenProjects({ repoDir: config?.repoDir })
  const plan = await planOwnerRules({
    home,
    config,
    localSessions,
    sidecars,
    rules: store,
    firstSeen: history,
    now,
  })
  const base = {
    applied: false,
    planned: plan.entries.length,
    assigned: 0,
    backup: null,
    entries: plan.entries,
    foreign: plan.foreign,
    ambiguous: plan.ambiguous ?? [],
    skippedForeign: plan.skippedForeign,
    skippedAmbiguous: plan.skippedAmbiguous ?? 0,
    firstSeenAvailable: plan.firstSeenAvailable,
    firstSeenUnavailable: plan.firstSeenUnavailable,
    alreadyOwned: plan.alreadyOwned,
    total: plan.total,
    deviceId: plan.deviceId,
    profileWritten: false,
    rules: store,
  }
  if (apply !== true || plan.entries.length === 0) return base
  // Явная миграция не является автоназначением: помечаем autoOwner:false,
  // чтобы releaseLegacyAutoOwners не сняла владельца, выбранного человеком.
  const applied = await applyOwnerEntries({ home, config, rules: store, entries: plan.entries, now, auto: false })
  return {
    ...base,
    applied: true,
    assigned: applied.assigned,
    backup: applied.backup,
    profileWritten: applied.profileWritten,
    rules: applied.rules,
  }
}

/**
 * Автоназначение владельца новым локальным сессиям: назначаются только сессии
 * без sidecar'а в зеркале (`local-new`). Импортированные (sidecar с чужим
 * путём) и сессии со своим sidecar'ом автоматически не трогаются — для них
 * есть явная миграция `migrateOwnerRules`.
 *
 * `config.rules.autoOwner === false` выключает автоназначение.
 */
export async function autoAssignOwners({ home, config, localSessions, sidecars, now } = {}) {
  const disabled = config?.rules?.autoOwner === false
  const empty = {
    disabled,
    planned: 0,
    assigned: 0,
    entries: [],
    foreign: [],
    ambiguous: [],
    skippedForeign: 0,
    skippedAmbiguous: 0,
    firstSeenAvailable: false,
    firstSeenUnavailable: true,
    alreadyOwned: 0,
    total: 0,
    backup: null,
    profileWritten: false,
  }
  if (disabled) return empty
  const store = await readSessionRules(home)
  // Автоназначению история не нужна: назначаются только новые локальные сессии
  // без sidecar'а; читать git на каждом такте незачем.
  const plan = await planOwnerRules({ home, config, localSessions, sidecars, rules: store, now })
  const entries = plan.entries.filter((entry) => entry.reason === OWNER_REASON_LOCAL_NEW)
  const counts = {
    planned: entries.length,
    foreign: plan.foreign,
    ambiguous: plan.ambiguous ?? [],
    skippedForeign: plan.skippedForeign,
    skippedAmbiguous: plan.skippedAmbiguous ?? 0,
    firstSeenAvailable: plan.firstSeenAvailable,
    firstSeenUnavailable: plan.firstSeenUnavailable,
    alreadyOwned: plan.alreadyOwned,
    total: plan.total,
  }
  if (entries.length === 0) return { ...empty, ...counts }
  const applied = await applyOwnerEntries({ home, config, rules: store, entries, now, auto: true })
  return {
    ...empty,
    ...counts,
    assigned: applied.assigned,
    entries,
    backup: applied.backup,
    profileWritten: applied.profileWritten,
  }
}

/**
 * Удалить автоматически назначенные правила владельца.
 *
 * Старая версия создавала записи вида `{ protect: true, ownerDevice, updatedAt }`
 * и они блокировали push изменений с других устройств (ownerBlocked).
 * Новые авто-правила помечаются `autoOwner: true`; ручная миграция пишет
 * `autoOwner: false` и не затрагивается. Удаляем правило целиком: оставшийся
 * `protect: true` без владельца превратился бы в постоянную защиту от уборки,
 * которую пользователь не выбирал. Явные правила с preset/syncMode/другими
 * полями сохраняются.
 *
 * Файл в зеркале не пишем: это делает штатный push под локом и только при
 * включённом профиле.
 *
 * @returns {Promise<{released:number, total:number, profileWritten:boolean}>}
 */
export async function releaseLegacyAutoOwners({ home, now } = {}) {
  const store = await readSessionRules(home)
  const at = typeof now === 'string' && now !== '' ? now : new Date().toISOString()
  const legacyKeys = new Set(['protect', 'ownerDevice', 'updatedAt', 'autoOwner'])
  let released = 0
  for (const [id, rule] of Object.entries(store.sessions)) {
    if (rule === null || typeof rule !== 'object') continue
    const legacyShape = Object.keys(rule).every(key => legacyKeys.has(key))
    const legacyAuto = legacyShape && rule.autoOwner === undefined
      && typeof rule.ownerDevice === 'string' && rule.ownerDevice.trim() !== ''
    // Остаток версии 1.1.64: она снимала только ownerDevice и оставляла
    // protect:true без других полей. Такой записью не управляет пользователь
    // (UI всегда пишет preset/syncMode и т.п.) — это тоже авто-остаток.
    const protectOnly = Object.keys(rule).every(key => key === 'protect' || key === 'updatedAt')
      && rule.protect === true && rule.autoOwner === undefined
    if (rule.autoOwner !== true && !legacyAuto && !protectOnly) continue
    delete store.sessions[id]
    released += 1
  }
  if (released > 0) {
    store.updatedAt = at
    await writeSessionRules(home, store)
  }
  return { released, total: Object.keys(store.sessions).length, profileWritten: false }
}
