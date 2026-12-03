/**
 * План «Проверить»: сравнение локальных сессий с зеркалом без единой записи.
 *
 * Маршрут `/api/dsh-sync/plan` и команда `dsh-sync plan` показывают семь
 * корзин (`onlyLocal`, `onlyCloud`, `same`, `localAhead`, `cloudAhead`,
 * `conflicts`, `duplicates`), размеры и список сессий, которые были бы удалены
 * из зеркала. Корзина «дубли» — копии одной сессии с разными id: по
 * `contentHash`+`lineageKey`, а у старых зеркал без хеша — по паре
 * «столько же событий и размер ±1%». Это только информация: ничего не
 * удаляется и не склеивается.
 *
 * Отдельно от общих корзин план считает `pushCounts`/`pushSizes` — только по
 * writable-проектам и только то, что push реально отправит («только локально» и
 * «локально новее»). Pull-only-проекты (`pullOnly: true`) принимаются, но не
 * отправляются: их вклад в локальные корзины виден в `pullOnlyCounts`, а их id —
 * в `pullOnlyProjects`. Без разделения «Проверить» писало бы «к отправке N»
 * по всем проектам сразу, хотя push отправляет лишь writable-часть.
 * Ничего не скачивается, не отправляется и не удаляется: даже карантин не
 * чистится, а состояние/журнал не пишутся. Сеть тоже не трогается — сравнение
 * идёт с той копией зеркала, которая уже лежит на этом устройстве.
 */
import { existsSync, readFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { duplicateGroups } from './catalog.mjs'
import { isPullOnlyProject } from './config.mjs'
import { encodeSegment } from './format.mjs'
import { frameSlices } from './frames.mjs'
import { readSessionBytes, sessionsOfProject, listLocalSessions, listMirrorSessions } from './store.mjs'
import { resolveExistingPath } from './unicode-fs.mjs'
import { isLocalSession, normalizeSessionId, readSessionModes, resolveGroupModes } from './session-modes.mjs'
import { SESSION_SIDECAR_FILE, readTombstones } from './tombstones.mjs'
import { createSkipTracker, emptySkipCounts, emptySkipSummary, makeSkipSummary, mergeSkipSummaries } from './skip-reasons.mjs'
import {
  groupsOf,
  logRelation,
  mergeChildren,
  numericVersionDiff,
  selectedProjects,
} from './plan-utils.mjs'
import { chooseCanonical, deletionReason, missingChildren, planDeletions, rankCandidates, PRUNE_MAX_COUNT, PRUNE_MAX_RATIO } from './deletions.mjs'
import { readSyncState } from './sync-state.mjs'
import { readMeta } from './mirror-meta.mjs'
import { LOG_FORMAT } from './frames.mjs'
import { inspectBlankLogFile, normalizeBlankQuarantineHours } from './blank.mjs'

/** Корзины плана — в этом порядке их показывает интерфейс. */
export const PLAN_BUCKETS = ['onlyLocal', 'onlyCloud', 'same', 'localAhead', 'cloudAhead', 'conflicts', 'duplicates']

/**
 * Корзины, которые push реально отправляет в зеркало: сессии, которых в
 * writable-зеркале нет («только локально»), и те, где зеркало — префикс
 * локального лога («локально новее»). «Только в зеркале», «в зеркале новее»,
 * расхождения и дубли push не отправляет.
 */
export const PLAN_PUSH_BUCKETS = Object.freeze(['onlyLocal', 'localAhead'])

/** Сколько id хранить в каждой корзине (счётчики при этом полные). */
export const PLAN_LIST_LIMIT = 200

/** Сколько групп дублей показывать в подробностях (счётчики полные). */
export const PLAN_DUPLICATE_GROUPS_LIMIT = 50

/** Пустые счётчики по корзинам. */
export function emptyPlanCounts() {
  return { onlyLocal: 0, onlyCloud: 0, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 }
}

/** Пустые размеры по корзинам (байты). */
export function emptyPlanSizes() {
  return { onlyLocal: 0, onlyCloud: 0, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 }
}

/** Пустые подробности по дублям. */
function emptyDuplicateSummary() {
  return { count: 0, groups: [], byContentHash: 0, byEventsBytes: 0, bytes: 0 }
}

// `headerOf`, `groupsOf`, `mergeChildren`, `logRelation`, `selectedProjects` и
// сравнение версий — общие с движком синхронизации (lib/plan-utils.mjs): аудит
// 23, п. 6. Своих копий план больше не держит.

/**
 * Кандидаты для поиска дублей без удержания байтов в памяти.
 *
 * Число кадров читается один раз на лог (буфер сразу отпускается), байты для
 * точного contentHash остаются ленивым getter'ом: `duplicateGroups` читает файл
 * только у кандидатов с совпавшим дешёвым отпечатком.
 */
async function duplicateCandidatesOf(sessions, side) {
  const candidates = []
  for (const session of sessions ?? []) {
    let frames
    try {
      frames = frameSlices(await readSessionBytes(session)).length
    } catch {
      frames = undefined
    }
    const path = typeof session.path === 'string' ? session.path : ''
    const candidate = {
      id: session.id,
      side,
      sizeBytes: Number(session.size ?? 0) || 0,
      createdAt: session.createdAt,
      isFork: session.isFork === true,
      frames,
    }
    if (path !== '') {
      // Не кешируем: buffer живёт только на время проверки одного кандидата.
      Object.defineProperty(candidate, 'bytes', {
        enumerable: false,
        configurable: true,
        get() {
          return readFileSync(path)
        },
      })
    }
    candidates.push(candidate)
  }
  return candidates
}

/**
 * Найти дубли проекта и разложить их по плану: одна запись на лишнюю копию.
 * Канонический id выбирается детерминированно (`chooseCanonical`), поэтому
 * на двух устройствах он совпадёт.
 */
function planDuplicates(projectPlan, projectId, { candidates, localGroups, mirrorView, tombstones }) {
  if (!Array.isArray(candidates) || candidates.length < 2) return
  const childrenById = mergeChildren(localGroups, mirrorView)
  for (const group of duplicateGroups(candidates, { projectId })) {
    if (group.sessions.length < 2) continue
    const ranked = rankCandidates(group.sessions, childrenById)
    const canonical = chooseCanonical(ranked[0], ranked, { childrenById, tombstones })
    const match = group.match
    projectPlan.duplicates[match === 'contentHash' ? 'byContentHash' : 'byEventsBytes'] += 1
    const groupInfo = {
      canonicalId: canonical.canonicalId,
      match,
      sessions: ranked.map(candidate => ({
        id: candidate.id,
        side: candidate.sides !== undefined && candidate.sides.length > 1
          ? 'both'
          : (candidate.side ?? ''),
        sizeBytes: Number(candidate.sizeBytes ?? 0) || 0,
        events: candidate.events ?? 0,
        canonical: candidate.id === canonical.canonicalId,
      })),
    }
    if (group.contentHash !== undefined) groupInfo.contentHash = group.contentHash
    if (group.events !== undefined) groupInfo.events = group.events
    projectPlan.duplicates.groups.push(groupInfo)
    for (const candidate of ranked) {
      if (candidate.id === canonical.canonicalId) continue
      const size = Number(candidate.sizeBytes ?? 0) || 0
      const item = {
        id: candidate.id,
        size,
        canonicalId: canonical.canonicalId,
        match,
        events: candidate.events ?? 0,
      }
      if (group.contentHash !== undefined) item.contentHash = group.contentHash
      addToBucket(projectPlan, projectId, 'duplicates', item)
      projectPlan.duplicates.count += 1
      projectPlan.duplicates.bytes += size
    }
  }
}

/** Название сессии из `session.json` рядом с логом; пусто, если файла нет. */
async function sessionTitle(dir) {
  try {
    const sidecar = JSON.parse(await readFile(join(dir, SESSION_SIDECAR_FILE), 'utf8'))
    return typeof sidecar?.title === 'string' ? sidecar.title.trim() : ''
  } catch {
    return ''
  }
}

/** Размер лога в зеркале; 0, если файла нет. */
async function mirrorSize(repoDir, projectId, sessionId) {
  try {
    // NFD-каталог (macOS) находится по NFC-id: размер не должен «пропадать».
    const dir = resolveExistingPath(join(repoDir, 'sessions', projectId, encodeSegment(sessionId)))
    return (await stat(join(dir, 'session.v4.jsonl.zstd'))).size
  } catch {
    return 0
  }
}

/** Добавить сессию в корзину: счётчики полные, списки ограничены. */
function addToBucket(target, projectId, bucket, item) {
  target.counts[bucket] += 1
  target.sizes[bucket] += Number(item.size ?? 0) || 0
  const list = target.buckets[bucket]
  if (list.length < PLAN_LIST_LIMIT) list.push({ ...item, projectId })
}

/**
 * Построить план синхронизации: только чтение.
 *
 * @param home каталог DSH
 * @param config настройки синхронизации
 * @param project фильтр проекта (id) или undefined — все проекты
 * @param dshVersion версия DSH (для предупреждений о формате зеркала)
 * @returns {Promise<object>} план: корзины, размеры, удаления и счётчики
 */
export async function buildPlan({ home, config, project, dshVersion }) {
  const started = Date.now()
  const state = await readSyncState(home)
  const tombstones = await readTombstones(config.repoDir)
  const modes = await readSessionModes(home)
  const local = await listLocalSessions(home)
  const meta = await readMeta(config.repoDir)
  const mirrorFormat = typeof meta?.dsh?.format === 'number' ? meta.dsh.format : undefined
  const localVersion = typeof dshVersion === 'string' ? dshVersion : undefined

  const plan = {
    ok: true,
    action: 'plan',
    readOnly: true,
    mode: 'read-only',
    at: new Date().toISOString(),
    durationMs: 0,
    counts: emptyPlanCounts(),
    sizes: emptyPlanSizes(),
    // Что push реально отправит: только writable-проекты и только корзины
    // PLAN_PUSH_BUCKETS. Общие `counts`/`sizes` остаются по всем проектам —
    // их читают корзины интерфейса и приём.
    pushCounts: emptyPlanCounts(),
    pushSizes: emptyPlanSizes(),
    // Вклад pull-only-проектов в локальные корзины: «к отправке» их не
    // включает, зато интерфейс может пояснить «pull-only не отправляется: M».
    pullOnlyCounts: emptyPlanCounts(),
    pullOnlyProjects: [],
    // Задача 45: понятные числа и причины. `byProject` — по каждому проекту
    // сколько уедет и сколько не отправится (только приём), `skipReasons` —
    // причины пропусков по id (pull-only родитель, локальная по режиму, ждёт
    // родителя, пустая, совпадает), `skippedDetails` — плоский список id.
    byProject: [],
    skipReasons: emptySkipSummary(),
    skippedDetails: [],
    buckets: Object.fromEntries(PLAN_BUCKETS.map(bucket => [bucket, []])),
    duplicates: emptyDuplicateSummary(),
    duplicateCount: 0,
    deletions: [],
    deletionCount: 0,
    deletionIds: [],
    groups: [],
    subagents: 0,
    known: 0,
    localSkipped: 0,
    // P1-4: пустые сессии (только заголовок) в push не идут и в «к отправке»
    // не считаются. Показываем их отдельно: сколько и через сколько часов
    // локальная копия уйдёт в авто-карантин (0 — не уходит).
    blank: {
      count: 0,
      ids: [],
      hours: normalizeBlankQuarantineHours(config.blankQuarantineHours),
    },
    projects: [],
    unknownProjects: [],
    warnings: [],
  }
  if (mirrorFormat !== undefined && mirrorFormat > LOG_FORMAT) {
    plan.warnings.push(`зеркало использует более новый формат логов (v${mirrorFormat}, поддерживается v${LOG_FORMAT}) — обновите DSH`)
  }
  if (localVersion !== undefined && typeof meta?.dsh?.version === 'string' && meta.dsh.version !== '') {
    // Сравнение — та же общая функция, что у push/pull. Но план предупреждает
    // только о числовых версиях: версии с буквенными метками (0.2.3-alpha.2)
    // движок сравнивает лексикографически, а плану нечего сказать наверняка —
    // прежнее поведение плана сохранено.
    const mirrorVersion = meta.dsh.version
    const diff = numericVersionDiff(mirrorVersion, localVersion)
    if (diff !== undefined && diff > 0) {
      plan.warnings.push(`зеркало синхронизировалось более новой версией DSH (${mirrorVersion}, у вас ${localVersion})`)
    }
  }

  // Проекты в зеркале, которых здесь нет: план их не трогает, но покажет.
  try {
    const configured = new Set(Object.keys(config.projects ?? {}))
    const root = join(config.repoDir, 'sessions')
    for (const entry of existsSync(root) ? await readdir(root, { withFileTypes: true }) : []) {
      if (!entry.isDirectory()) continue
      if (!configured.has(entry.name)) plan.unknownProjects.push(entry.name)
    }
  } catch {
    // список проектов — вспомогательная информация
  }

  // Задача 45: причины пропусков по каждому проекту собираются отдельно, а
  // затем сводятся: счётчики складываются (как и корзины плана), id и
  // подробности — без повторов.
  const projectSkipSummaries = []
  // План видит все проекты, включая pullOnly: приём идёт из любого зеркала,
  // пометка «только приём» запрещает лишь отправку (push). Поэтому общие
  // корзины считаются по всем проектам, а `pushCounts` — только по writable.
  for (const [projectId, entry] of selectedProjects(config, project, 'all')) {
    const pullOnly = isPullOnlyProject(entry)
    const reasonTracker = createSkipTracker({ limit: PLAN_LIST_LIMIT })
    const projectPlan = {
      id: projectId,
      path: entry?.path ?? '',
      local: 0,
      mirror: 0,
      counts: emptyPlanCounts(),
      sizes: emptyPlanSizes(),
      buckets: Object.fromEntries(PLAN_BUCKETS.map(bucket => [bucket, []])),
      duplicates: emptyDuplicateSummary(),
      deletions: [],
      deletionCount: 0,
      protected: { childrenMissing: 0, orphansProtected: 0, localMirrorProtected: 0 },
      localSkipped: 0,
      // Почему локальные сессии не участвуют в обмене: своя настройка
      // «локальная» и дети, удержанные за локальным родителем («ждёт родителя»).
      localSkippedIds: [],
      localModeCount: 0,
      parentMissingCount: 0,
      // Причины пропусков проекта в форме счётчиков (id — только в общем
      // `plan.skipReasons`, чтобы не раздувать `plan.projects`).
      skipReasons: emptySkipCounts(),
      blank: { count: 0, ids: [] },
      warning: undefined,
    }
    try {
      const allSessions = sessionsOfProject(local, entry?.path ?? '')
      const localGroups = groupsOf(allSessions)
      const modeView = resolveGroupModes(modes, allSessions, localGroups)
      // Сессии в режиме «локальная» в обмен не входят: они не отправляются,
      // не принимаются и не удаляются отметкой с другого устройства.
      const sessions = allSessions.filter(session => !modeView.localIds.has(normalizeSessionId(session.id)))
      // P1-4: пустые сессии не участвуют в корзинах обмена и в «к отправке»:
      // push их не отправляет. Отдельно запоминаем, что именно пропущено.
      const exchangeSessions = []
      const blankSessions = []
      for (const session of sessions) {
        // Проверка «пустая» — по файлу: логи больше BLANK_MAX_LOG_BYTES не
        // читаются вовсе, поэтому план не материализует байты всех сессий.
        let blank = false
        try {
          blank = (await inspectBlankLogFile(session.path, { size: session.size })).blank
        } catch {
          blank = false
        }
        if (blank) blankSessions.push(session)
        else exchangeSessions.push(session)
      }
      projectPlan.blank.count = blankSessions.length
      projectPlan.blank.ids = blankSessions.slice(0, PLAN_LIST_LIMIT).map(session => session.id)
      const current = new Set(sessions.map(session => session.id))
      const localIds = new Set([...modeView.localIds].map(normalizeSessionId))
      projectPlan.local = exchangeSessions.length
      projectPlan.localSkipped = localIds.size
      // Задача 45: разделить «своя настройка локальная» и «ребёнок ждёт
      // локального родителя» — это разные причины в отчёте.
      const localModeIds = []
      const parentMissingIds = []
      for (const sessionId of localIds) {
        if (isLocalSession(modes, sessionId)) localModeIds.push(sessionId)
        else parentMissingIds.push(sessionId)
      }
      projectPlan.localModeCount = localModeIds.length
      projectPlan.parentMissingCount = parentMissingIds.length
      projectPlan.localSkippedIds = [...localIds].slice(0, PLAN_LIST_LIMIT)

      const mirrorSessions = existsSync(join(config.repoDir, 'sessions', projectId))
        ? await listMirrorSessions(config.repoDir, projectId)
        : []
      projectPlan.mirror = mirrorSessions.length
      const mirrorById = new Map(mirrorSessions.map(session => [session.id, session]))
      const mirrorView = { ...groupsOf(mirrorSessions), sessions: mirrorSessions }
      const childrenMissing = missingChildren({ allSessions, mirrorView, current, localIds, tombstones })
      projectPlan.protected.childrenMissing = childrenMissing.length

      // Локальная сторона: exists only local / одинаковые / кто впереди.
      for (const session of exchangeSessions) {
        const mirror = mirrorById.get(session.id)
        const size = Number(session.size ?? 0) || 0
        if (mirror === undefined) {
          addToBucket(projectPlan, projectId, 'onlyLocal', { id: session.id, size })
          continue
        }
        // Байты читаем по одной сессии и отпускаем: пиковая память — два лога,
        // а не весь стор.
        let relation
        try {
          relation = logRelation(await readSessionBytes(session), await readSessionBytes(mirror))
        } catch {
          // Лог исчез/не читается — как и раньше, считаем расхождением.
          relation = 'conflicts'
        }
        addToBucket(projectPlan, projectId, relation, {
          id: session.id,
          size: relation === 'cloudAhead' ? Number(mirror.size ?? 0) || size : size,
        })
      }
      // Зеркальная сторона: то, чего локально нет.
      for (const mirror of mirrorSessions) {
        if (current.has(mirror.id)) continue
        if (localIds.has(normalizeSessionId(mirror.id))) continue
        addToBucket(projectPlan, projectId, 'onlyCloud', { id: mirror.id, size: Number(mirror.size ?? 0) || 0 })
      }

      // Дубли: копии одной сессии с разными id — информация, а не действие.
      const duplicateCandidates = [
        ...(await duplicateCandidatesOf(exchangeSessions, 'local')),
        ...(await duplicateCandidatesOf(mirrorSessions, 'mirror')),
      ]
      planDuplicates(projectPlan, projectId, { candidates: duplicateCandidates, localGroups, mirrorView, tombstones })

      // Задача 45: причины пропусков проекта. Списки id из корзин обрезаны
      // лимитом (`PLAN_LIST_LIMIT`), поэтому счётчик доводится `bump`-ом:
      // числа в отчёте всегда полные, даже если id не все.
      const noteBucket = (code, items, count) => {
        const list = Array.isArray(items) ? items : []
        for (const item of list) reasonTracker.note(code, item.id, projectId)
        const rest = (Number(count) || 0) - list.length
        if (rest > 0) reasonTracker.bump(code, rest)
      }
      // «Только приём»: сессии, которые уехали бы, будь проект writable.
      if (pullOnly) {
        noteBucket(
          'pullOnly',
          [...projectPlan.buckets.onlyLocal, ...projectPlan.buckets.localAhead],
          projectPlan.counts.onlyLocal + projectPlan.counts.localAhead,
        )
      }
      for (const sessionId of localModeIds.slice(0, PLAN_LIST_LIMIT)) reasonTracker.note('local', sessionId, projectId)
      if (localModeIds.length > PLAN_LIST_LIMIT) reasonTracker.bump('local', localModeIds.length - PLAN_LIST_LIMIT)
      for (const sessionId of parentMissingIds.slice(0, PLAN_LIST_LIMIT)) reasonTracker.note('parentMissing', sessionId, projectId)
      if (parentMissingIds.length > PLAN_LIST_LIMIT) reasonTracker.bump('parentMissing', parentMissingIds.length - PLAN_LIST_LIMIT)
      noteBucket('blank', projectPlan.blank.ids, projectPlan.blank.count)
      noteBucket('same', projectPlan.buckets.same, projectPlan.counts.same)
      noteBucket('duplicate', projectPlan.buckets.duplicates, projectPlan.counts.duplicates)
      const projectSkips = reasonTracker.summary()
      projectPlan.skipReasons = projectSkips.counts
      projectSkipSummaries.push(projectSkips)

      // Удаления: только список, никаких изменений.
      const deletion = planDeletions({
        home,
        config,
        projectId,
        projectPath: entry?.path ?? '',
        previous: new Set(state.projects?.[projectId] ?? []),
        current,
        localIds,
        tombstones,
        mirrorView,
        childrenMissing,
      })
      projectPlan.protected.orphansProtected = deletion.orphansProtected.length
      projectPlan.protected.localMirrorProtected = deletion.protectedLocalMirror.size
      if (deletion.warning !== undefined) projectPlan.warning = deletion.warning
      for (const sessionId of [...deletion.planned].sort()) {
        const reason = deletionReason({
          sessionId,
          planned: deletion.planned,
          groupChildren: deletion.groupChildren,
          missing: deletion.missing,
          tombstones,
        })
        const item = {
          id: sessionId,
          projectId,
          size: await mirrorSize(config.repoDir, projectId, sessionId),
          reason: reason.reason,
          humanReason: reason.humanReason,
          groupChild: reason.groupChild,
        }
        if (reason.parent !== undefined) item.parent = reason.parent
        const title = await sessionTitle(resolveExistingPath(join(config.repoDir, 'sessions', projectId, encodeSegment(sessionId))))
        if (title !== '') item.title = title
        projectPlan.deletions.push(item)
      }
      projectPlan.deletionCount = projectPlan.deletions.length
      plan.groups.push(...deletion.groups.map(group => ({ projectId, ...group })))
      plan.subagents += deletion.groups.reduce((total, group) => total + group.children.length, 0)
      plan.known += deletion.known
    } catch (error) {
      projectPlan.warning = `проект не проверен: ${error instanceof Error ? error.message : String(error)}`
    }

    // Свернуть проект в общий план.
    for (const bucket of PLAN_BUCKETS) {
      plan.counts[bucket] += projectPlan.counts[bucket]
      plan.sizes[bucket] += projectPlan.sizes[bucket]
      plan.buckets[bucket].push(...projectPlan.buckets[bucket].slice(0, PLAN_LIST_LIMIT - plan.buckets[bucket].length))
    }
    if (pullOnly) {
      // «Только приём»: локальные сессии проекта в зеркало не уходят. Их
      // вклад остаётся в общих корзинах (приём и корзины интерфейса), но не в
      // `pushCounts` — отдельным счётчиком, чтобы объяснить расхождение.
      plan.pullOnlyProjects.push(projectId)
      for (const bucket of PLAN_BUCKETS) plan.pullOnlyCounts[bucket] += projectPlan.counts[bucket]
    } else {
      // Writable-проект: push отправит ровно сессии из PLAN_PUSH_BUCKETS.
      for (const bucket of PLAN_PUSH_BUCKETS) {
        plan.pushCounts[bucket] += projectPlan.counts[bucket]
        plan.pushSizes[bucket] += projectPlan.sizes[bucket]
      }
    }
    // Задача 45: по проекту — «к отправке N» и «только приём — не
    // отправляется M», плюс причины пропусков. Общий итог при этом не пугает
    // суммой: pull-only-часть вынесена отдельным числом.
    const projectToPush = pullOnly ? 0 : projectPlan.counts.onlyLocal + projectPlan.counts.localAhead
    const projectPullOnlyLocal = pullOnly ? projectPlan.counts.onlyLocal + projectPlan.counts.localAhead : 0
    plan.byProject.push({
      id: projectId,
      pullOnly,
      toPush: projectToPush,
      pullOnlyLocal: projectPullOnlyLocal,
      counts: projectPlan.counts,
      skipReasons: projectPlan.skipReasons,
    })
    plan.deletions.push(...projectPlan.deletions)
    plan.deletionCount += projectPlan.deletionCount
    plan.localSkipped += projectPlan.localSkipped
    plan.blank.count += projectPlan.blank.count
    if (projectPlan.blank.ids.length > 0) {
      plan.blank.ids.push(...projectPlan.blank.ids.slice(0, Math.max(0, PLAN_LIST_LIMIT - plan.blank.ids.length)))
    }
    plan.duplicateCount += projectPlan.duplicates.count
    plan.duplicates.count += projectPlan.duplicates.count
    plan.duplicates.bytes += projectPlan.duplicates.bytes
    plan.duplicates.byContentHash += projectPlan.duplicates.byContentHash
    plan.duplicates.byEventsBytes += projectPlan.duplicates.byEventsBytes
    plan.duplicates.groups.push(...projectPlan.duplicates.groups
      .slice(0, Math.max(0, PLAN_DUPLICATE_GROUPS_LIMIT - plan.duplicates.groups.length))
      .map(group => ({ projectId, ...group })))
    if (projectPlan.warning !== undefined) plan.warnings.push(`${projectId}: ${projectPlan.warning}`)
    plan.projects.push(projectPlan)
  }

  plan.deletions.sort((left, right) => (left.projectId === right.projectId
    ? left.id.localeCompare(right.id)
    : left.projectId.localeCompare(right.projectId)))
  plan.deletionIds = plan.deletions.map(item => item.id).slice(0, 100)
  plan.hasChanges = plan.counts.onlyLocal > 0 || plan.counts.localAhead > 0
    || plan.counts.onlyCloud > 0 || plan.counts.cloudAhead > 0
    || plan.counts.conflicts > 0 || plan.deletionCount > 0
    || plan.counts.duplicates > 0
  if (plan.deletionCount > 0) {
    plan.requireConfirmation = {
      removed: plan.deletionCount,
      count: plan.deletionCount,
      known: plan.known,
      groups: plan.groups.slice(0, 20),
      subagents: plan.subagents,
      maxCount: PRUNE_MAX_COUNT,
      maxRatio: PRUNE_MAX_RATIO,
      overCount: plan.deletionCount > PRUNE_MAX_COUNT,
      overRatio: plan.known > 0 && plan.deletionCount / plan.known > PRUNE_MAX_RATIO,
      needsConfirmation: true,
    }
  }
  plan.message = plan.deletionCount > 0
    ? `Проверка выполнена: удалений ${plan.deletionCount} ждёт подтверждения; ничего не изменено.`
    : 'Проверка выполнена: удалений нет; ничего не изменено.'
  if (plan.duplicateCount > 0) plan.message += ` Дублей: ${plan.duplicateCount} (копии, можно оставить одну).`
  if (plan.blank.count > 0) {
    plan.message += ` Пустых: ${plan.blank.count} — в зеркало не отправляются`
      + (plan.blank.hours > 0 ? `, через ${plan.blank.hours} ч уйдут в карантин.` : ' (авто-карантин выключен).')
  }
  const pullOnlyLocalTotal = plan.pullOnlyCounts.onlyLocal + plan.pullOnlyCounts.localAhead
  if (pullOnlyLocalTotal > 0) plan.message += ` Только приём — не отправляется: ${pullOnlyLocalTotal}.`
  // Причины пропусков: счётчики проектов складываются (как корзины плана),
  // id и подробности — без повторов.
  plan.skipReasons = mergeSkipSummaries(projectSkipSummaries)
  plan.skippedDetails = plan.skipReasons.details
  plan.durationMs = Date.now() - started
  return plan
}

/**
 * Гарантировать в ответе /plan поля «что реально отправится»: `pushCounts`/
 * `pushSizes` (только writable-проекты) и `pullOnlyProjects`/`pullOnlyCounts`,
 * а также поля причин задачи 45: `byProject`, `skipReasons`, `skippedDetails`.
 *
 * buildPlan считает их сам, поэтому для свежего плана функция возвращает тот же
 * объект. Страховка нужна на стыке версий: если /plan вернул более старый
 * дочерний процесс (или план пришёл из кэша), недостающие поля выводятся из
 * `plan.projects` и пометки `pullOnly` в конфиге. Так клиент никогда не получит
 * «к отправке» по общим корзинам и всегда сможет показать причину.
 *
 * @param plan ответ buildPlan (или его JSON-копия).
 * @param config настройки синхронизации (нужны только `config.projects`).
 * @returns plan с полями push/pull-only и причинами; прочие поля не меняются.
 */
export function ensurePlanPushFields(plan, config) {
  if (plan === null || typeof plan !== 'object' || plan.ok !== true) return plan
  const needPush = plan.pushCounts === undefined || plan.pushSizes === undefined
    || plan.pullOnlyCounts === undefined || plan.pullOnlyProjects === undefined
  const needSkips = plan.byProject === undefined || plan.skipReasons === undefined
    || plan.skippedDetails === undefined
  if (!needPush && !needSkips) return plan
  const pushCounts = emptyPlanCounts()
  const pushSizes = emptyPlanSizes()
  const pullOnlyCounts = emptyPlanCounts()
  const pullOnlyProjects = []
  const byProject = []
  const projectSkips = []
  for (const projectPlan of Array.isArray(plan.projects) ? plan.projects : []) {
    if (projectPlan === null || typeof projectPlan !== 'object' || typeof projectPlan.id !== 'string') continue
    const projectPullOnly = isPullOnlyProject(config?.projects?.[projectPlan.id])
    const counts = projectPlan.counts ?? {}
    const onlyLocal = Number(counts.onlyLocal ?? 0) || 0
    const localAhead = Number(counts.localAhead ?? 0) || 0
    if (projectPullOnly) {
      pullOnlyProjects.push(projectPlan.id)
      for (const bucket of PLAN_BUCKETS) pullOnlyCounts[bucket] += Number(counts[bucket] ?? 0) || 0
    } else {
      pushCounts.onlyLocal += onlyLocal
      pushCounts.localAhead += localAhead
      pushSizes.onlyLocal += Number(projectPlan.sizes?.onlyLocal ?? 0) || 0
      pushSizes.localAhead += Number(projectPlan.sizes?.localAhead ?? 0) || 0
    }
    if (needSkips) {
      const skipCounts = emptySkipCounts()
      skipCounts.local = Number(projectPlan.localModeCount ?? projectPlan.localSkipped ?? 0) || 0
      skipCounts.parentMissing = Number(projectPlan.parentMissingCount ?? 0) || 0
      skipCounts.blank = Number(projectPlan.blank?.count ?? 0) || 0
      skipCounts.same = Number(counts.same ?? 0) || 0
      skipCounts.duplicate = Number(counts.duplicates ?? 0) || 0
      if (projectPullOnly) skipCounts.pullOnly = onlyLocal + localAhead
      byProject.push({
        id: projectPlan.id,
        pullOnly: projectPullOnly,
        toPush: projectPullOnly ? 0 : onlyLocal + localAhead,
        pullOnlyLocal: projectPullOnly ? onlyLocal + localAhead : 0,
        counts: {
          onlyLocal,
          onlyCloud: Number(counts.onlyCloud ?? 0) || 0,
          same: Number(counts.same ?? 0) || 0,
          localAhead,
          cloudAhead: Number(counts.cloudAhead ?? 0) || 0,
          conflicts: Number(counts.conflicts ?? 0) || 0,
          duplicates: Number(counts.duplicates ?? 0) || 0,
        },
        skipReasons: skipCounts,
      })
      projectSkips.push(makeSkipSummary(skipCounts))
    }
  }
  const result = needPush
    ? { ...plan, pushCounts, pushSizes, pullOnlyCounts, pullOnlyProjects }
    : plan
  if (!needSkips) return result
  const merged = mergeSkipSummaries(projectSkips)
  return {
    ...result,
    byProject,
    skipReasons: merged,
    skippedDetails: merged.details,
  }
}
