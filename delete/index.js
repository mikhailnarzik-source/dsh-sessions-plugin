/**
 * Host half of `@local/session-delete`.
 *
 * Two routes on the authenticated `/api` channel, both reachable only by the
 * page's owner Peer:
 *
 *  - `inspect` reads a Session before anything is destroyed: its title, its
 *    Workspace, the Sessions related to it by lineage, and the project files
 *    its file-writing tool calls named.
 *  - `delete` forgets the Session completely: durable log, projection-cache
 *    row, pin and archive accounting, Workspace membership, hidden descendant
 *    Sessions, and — only when the caller asks for it — the existing project
 *    files those tool calls created or modified.
 *
 * Files inside the Workspace directory are never touched unless the user ticks
 * that option, and even then only paths named by this Session's own
 * `write`/`edit`/`apply_patch` calls that still resolve inside its working
 * directory and still exist.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addTombstone, readTombstones, writeTombstones } from '../lib/tombstones.mjs'
import { loadConfig, resolveDshHome } from '../lib/config.mjs'
import { withMirrorLock } from '../lib/mirror-write.mjs'
import {
  GIT_HISTORY_WARNING,
  applyDeleteEverywhere,
  attachmentHashesOfEvents,
  normalizeDeleteIds,
  ensureExpensesHistory,
  notifyExpensesSessionDeleted,
} from '../lib/delete-everywhere.mjs'

export const name = 'session-delete'

/** Services required before the routes can be mounted. */
export const inject = ['connection', 'sessionPersistence', 'workspaceRegistry']

const INSPECT_PATH = '/api/session-delete/inspect'
const DELETE_PATH = '/api/session-delete/delete'

/** Word the user must type in the last confirmation step. */
const CONFIRM_WORD = 'delete'

/** Tool names whose calls name a file they create or modify. */
const FILE_WRITING_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'multi_edit',
  'create_file',
  'notebook_edit',
])

/** Upper bound on the file preview so one pathological log cannot flood the dialog. */
const MAX_TRACKED_FILES = 2000

/**
 * Mount both routes.
 * @param ctx - owning plugin context.
 */
export function apply(ctx) {
  ctx.connection.fetch.register({
    path: INSPECT_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleInspect(ctx, request),
  })
  ctx.connection.fetch.register({
    path: DELETE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleDelete(ctx, request),
  })
}

/**
 * Answer the read-only preflight request.
 * @param ctx - owning plugin context.
 * @param request - buffered Fetch request.
 * @returns the JSON answer; `409` carries a business refusal.
 */
async function handleInspect(ctx, request) {
  const decoded = await decodeRequest(request)
  if (decoded.error !== undefined) return decoded.error
  try {
    const result = await inspectSession(ctx, decoded.sessionId)
    return json(result, result.ok ? 200 : 409)
  } catch (error) {
    console.error(`[session-delete] inspecting ${decoded.sessionId} failed:`, error)
    return json({
      ok: false,
      code: 'inspect/failed',
      message: error instanceof Error ? error.message : String(error),
    }, 500)
  }
}

/**
 * Decode and answer one delete request.
 * @param ctx - owning plugin context.
 * @param request - buffered Fetch request.
 * @returns the JSON answer; `409` carries a business refusal.
 */

/**
 * Пометить сессию удалённой в зеркале синхронизации.
 *
 * Без этого удаление остаётся локальным: при следующем приёме сессия вернётся
 * из репозитория. Надгробие уносится при обычной отправке и удаляет сессию на
 * остальных устройствах, поэтому вызывается только по явному согласию.
 *
 * Группа удаляется вместе: за родителем уходят его субагенты. На каждого
 * ребёнка пишется метка с причиной `children` и ссылкой `parent`, поэтому
 * другое устройство снимает всю группу одной отправкой, а панель
 * «Удалённые» показывает «вместе с родителем» и может вернуть всю группу.
 *
 * Пометка честно говорит, откуда она: reason=manual/by=owner (решение
 * пользователя), `size` — сколько сессий было в группе, название — для панели
 * «Удалённые», откуда её можно вернуть в течение 30 дней.
 *
 * Все записи в зеркало идут под общим межпроцессным локом (lib/mirror-write.mjs):
 * иначе параллельный pull сделал бы fetch+reset поверх только что записанной
 * метки, и удаление молча «воскресло» бы. Метка пишется в `config.repoDir`
 * независимо от `config.remote`: у folder/WebDAV/Яндекс.Диска отдельного remote
 * нет, а кеш зеркала — такое же зеркало.
 *
 * @param sessionId удалённая сессия.
 * @param title название сессии на момент удаления (может быть пустым).
 * @param options.descendants — субагенты, удалённые вместе с родителем.
 * @param options.titles — Map id → название субагента (до удаления).
 * @returns {{ marked: boolean, descendants: number, message?: string, corrupt?: boolean }}
 */
async function markDeletedInMirror(sessionId, title = '', options = {}) {
  const home = resolveDshHome()
  const outcome = await withMirrorLock(home, 'session-delete', () => (
    markDeletedInMirrorUnlocked(sessionId, title, { ...options, home })
  ))
  if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
    console.warn('[session-delete] зеркало занято, метка удаления не записана:', outcome.message)
    return { marked: false, descendants: 0, busy: true, message: outcome.message }
  }
  return outcome
}

/** Тело markDeletedInMirror под уже взятым локом зеркала. */
async function markDeletedInMirrorUnlocked(sessionId, title = '', options = {}) {
  try {
    const home = typeof options.home === 'string' && options.home !== '' ? options.home : resolveDshHome()
    const config = await loadConfig(home)
    if (config === undefined || typeof config.repoDir !== 'string' || config.repoDir === '') {
      return { marked: false, descendants: 0 }
    }
    const descendants = (Array.isArray(options.descendants) ? options.descendants : [])
      .filter(id => typeof id === 'string' && id !== '' && id !== sessionId)
    const titles = options.titles instanceof Map ? options.titles : new Map()
    const device = config.deviceId ?? 'device'
    const size = 1 + descendants.length
    const tombstones = await readTombstones(config.repoDir)
    if (tombstones.corrupt === true) {
      // Битый файл нельзя перезаписать молча: неизвестные метки были бы потеряны,
      // а удаление — не подтверждено. Бэкап и починку делает отправка (push).
      console.error('[session-delete] tombstones.json повреждён, метка не записана:', tombstones.error)
      return {
        marked: false,
        descendants: 0,
        corrupt: true,
        message: `tombstones.json повреждён (${tombstones.error ?? 'parse error'}); пометка удаления не записана, чтобы не потерять метки`,
      }
    }
    if (tombstones.unreadable === true) {
      console.error('[session-delete] tombstones.json не читается, метка не записана:', tombstones.error)
      return {
        marked: false,
        descendants: 0,
        message: `tombstones.json не читается (${tombstones.error ?? 'read error'}); пометка удаления не записана`,
      }
    }
    addTombstone(tombstones, sessionId, device, {
      reason: 'manual',
      by: 'owner',
      title,
      size,
    })
    for (const childId of descendants) {
      addTombstone(tombstones, childId, device, {
        reason: 'children',
        by: 'owner',
        parent: sessionId,
        title: titles.get(childId) ?? '',
        size,
      })
    }
    const written = await writeTombstones(config.repoDir, tombstones, { home })
    return {
      marked: true,
      descendants: descendants.length,
      backup: written.backup,
      wasCorrupt: written.wasCorrupt === true,
    }
  } catch (error) {
    console.error('[session-delete] не удалось пометить сессию в зеркале:', error)
    return {
      marked: false,
      descendants: 0,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

async function handleDelete(ctx, request) {
  const decoded = await decodeRequest(request)
  if (decoded.error !== undefined) return decoded.error
  if (decoded.payload.confirm !== CONFIRM_WORD) {
    return json({ ok: false, code: 'request/invalid', message: 'The confirm word is required.' }, 400)
  }
  const deleteFiles = decoded.payload.deleteFiles === true
  // localOnly = true — сессия исчезает только здесь; из зеркала она вернётся
  // при следующем приёме, поэтому это осознанный выбор пользователя.
  const localOnly = decoded.payload.localOnly === true
  // D8: кнопка может прислать группу (`ids`), а не одну сессию. Одиночный
  // запрос `sessionId` остаётся совместимым: старый клиент работает как раньше.
  const requested = normalizeDeleteIds(decoded.ids.length > 0 ? decoded.ids : decoded.sessionId)
  if (requested.length === 0) {
    return json({ ok: false, code: 'request/invalid', message: 'A valid sessionId is required.' }, 400)
  }
  try {
    if (localOnly) {
      const result = await deleteLocally(ctx, requested[0], { deleteFiles })
      return json({ ...result, localOnly: true }, result.ok ? 200 : 409)
    }
    // Всё destructive-действие — под единым локом зеркала: метка удаления и
    // очистка копий должны быть одной операцией, а занятый лок — честным 409,
    // а не «локально удалили, а метку записать не смогли».
    const outcome = await withMirrorLock(
      resolveDshHome(),
      'session-delete',
      () => deleteEverywhere(ctx, requested, { deleteFiles }),
    )
    if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
      return json({
        ok: false,
        code: 'mirror/busy',
        busy: true,
        action: 'delete',
        message: 'зеркало занято другой операцией (идёт синхронизация) — повторите через минуту; ничего не удалено',
      }, 409)
    }
    if (outcome === null || typeof outcome !== 'object') {
      return json({ ok: false, code: 'delete/failed', message: 'удаление не выполнено' }, 500)
    }
    return json(outcome, outcome.ok === true ? 200 : (outcome.status ?? 409))
  } catch (error) {
    console.error(`[session-delete] deleting ${requested.join(', ')} failed:`, error)
    return json({
      ok: false,
      code: 'delete/failed',
      message: error instanceof Error ? error.message : String(error),
    }, 500)
  }
}

/**
 * Токен GitHub из хранилища DSH (или окружения) — для отправки коммита удаления.
 * Нет токена — не ошибка: коммит создастся локально, push сделает синхронизация.
 * @param ctx - owning plugin context.
 * @returns токен или пустая строка.
 */
async function resolveDeleteGitToken(ctx) {
  const fromEnv = (process.env.GITHUB_TOKEN ?? '').trim()
  if (fromEnv !== '') return fromEnv
  try {
    const credentials = ctx?.get?.('credentials')
    const hit = await credentials?.resolve?.('GITHUB_TOKEN')
    return typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : ''
  } catch {
    return ''
  }
}

/**
 * Удаление одной сессии без обращения к зеркалу (режим «только здесь»).
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @param options - whether the caller also wants this Session's project files removed.
 * @returns the public result of the operation.
 */
async function deleteLocally(ctx, sessionId, options) {
  let title = ''
  try {
    title = await sessionTitle(ctx, sessionId)
  } catch {
    title = ''
  }
  const result = await deleteSession(ctx, sessionId, { deleteFiles: options.deleteFiles === true })
  return { ...result, ...(title === '' ? {} : { title }), markedInMirror: false, markedDescendants: 0, localOnly: true }
}

/**
 * «Удалить навсегда» (задача 48): локально, метка в зеркале, затем очистка всех
 * оставшихся копий и вложений через lib/delete-everywhere.mjs.
 *
 * Порядок важен: хеши вложений и названия читаются ДО удаления лога, история
 * расходов помечается до destructive-шага (маршрут dsh-expenses опционален),
 * после локального удаления и метки очищаются зеркало (рабочая копия и все
 * `_deleted`), резерв, карантины, бэкапы и конфликтные копии.
 *
 * @param ctx - owning plugin context.
 * @param requested - id сессий из запроса (родитель удаляет и субагентов).
 * @param options.deleteFiles - удалить созданные сессией файлы проекта.
 * @returns the public result of the operation.
 */
async function deleteEverywhere(ctx, requested, options) {
  const home = resolveDshHome()
  let config
  try {
    config = await loadConfig(home)
  } catch {
    config = undefined
  }
  const deviceId = typeof config?.deviceId === 'string' ? config.deviceId : ''
  const deletedAt = new Date().toISOString()
  const failures = []
  const roots = []
  const deleted = new Set()
  // 1) Проверить сессии и собрать группы: родитель тянет субагентов.
  for (const sessionId of requested) {
    if (deleted.has(sessionId)) continue
    const snapshot = await ctx.sessionPersistence.stat(sessionId).catch(() => undefined)
    if (snapshot === undefined) {
      failures.push({ sessionId, code: 'session/not-found', message: 'The session does not exist.' })
      continue
    }
    const descendants = await descendantIds(ctx, sessionId).catch(() => [])
    roots.push({ sessionId, descendants })
  }
  // 2) Вложения: ссылки ищутся в логе, пока он ещё на месте.
  const attachmentCandidates = new Set()
  const candidateIds = new Set()
  for (const root of roots) {
    candidateIds.add(root.sessionId)
    for (const childId of root.descendants) candidateIds.add(childId)
  }
  for (const sessionId of candidateIds) {
    try {
      for (const hash of attachmentHashesOfEvents(await readLogEvents(ctx, sessionId))) attachmentCandidates.add(hash)
    } catch {
      // лог мог быть уже закрыт/удалён — не мешает удалению
    }
  }
  // 3) История расходов: необязательный маршрут dsh-expenses. Недоступен —
  //    не ошибка; запись расходов сохраняется с пометкой удаления.
  const candidateTitles = await sessionTitles(ctx, [...candidateIds]).catch(() => new Map())
  const expenses = await notifyExpensesSessionDeleted(ctx.connection, {
    ids: [...candidateIds],
    deletedAt,
    deletedBy: deviceId === '' ? 'unknown' : deviceId,
    titles: Object.fromEntries(candidateTitles),
  })
  // P1-8: «ok» только если запись расходов реально помечена (marked > 0).
  // Иначе это явный код и предупреждение, а не тихий ok с нулём.
  const expensesWarning = expenses.ok === false && expenses.skipped === undefined
    ? (expenses.code === 'expenses/nothing-marked'
      ? 'расходы: маршрут ответил, но ни одна запись не помечена (marked=0) — проверьте dsh-expenses'
      : 'расходы: запись об удалении не помечена')
    : ''
  // Правило: история удаления должна быть в «Расходах» ДО удаления. Если
  // маршрут плагина недоступен, пишем архивную запись напрямую; не удалось —
  // не удаляем вовсе.
  if (expenses.ok !== true) {
    const fallback = await ensureExpensesHistory({
      home,
      ids: [...candidateIds],
      deletedAt,
      deletedBy: deviceId === '' ? 'owner' : deviceId,
    })
    if (fallback.ok !== true) {
      return {
        ok: false,
        status: 409,
        code: 'expenses/history-required',
        message: `история удаления не записана в dsh-expenses (${fallback.error ?? 'unknown'}) — удаление отменено`,
        sessions: [],
      }
    }
  }
  // 4) Локальное удаление + метки удаления (родитель manual, дети children).
  const results = []
  let marked = 0
  let markedDescendants = 0
  let tombstoneMessage = ''
  for (const root of roots) {
    const title = await sessionTitle(ctx, root.sessionId).catch(() => '')
    const descendantTitles = await sessionTitles(ctx, root.descendants).catch(() => new Map())
    const result = await deleteSession(ctx, root.sessionId, { deleteFiles: options.deleteFiles === true })
    if (result.ok !== true) {
      failures.push({ sessionId: root.sessionId, code: result.code ?? 'delete/failed', message: result.message ?? '' })
      continue
    }
    for (const id of [root.sessionId, ...(result.descendantIds ?? [])]) {
      deleted.add(id)
      for (const childId of root.descendants) deleted.add(childId)
    }
    const mark = await markDeletedInMirror(root.sessionId, title, {
      descendants: result.descendantIds ?? root.descendants,
      titles: descendantTitles,
    })
    if (mark.marked === true) marked += 1
    markedDescendants += Number(mark.descendants) || 0
    if (typeof mark.message === 'string' && mark.message !== '') tombstoneMessage = mark.message
    results.push({ ...result, mark, title })
  }
  // 5) Очистка оставшихся копий: зеркало (рабочая и все `_deleted`), резерв,
  //    карантины, бэкапы, конфликтные копии, вложения без оставшихся ссылок.
  //    Если метку удаления записать не удалось (битый tombstones.json, ошибка
  //    записи), очистку не начинаем: без метки сессия вернулась бы с другого
  //    устройства, а копий для восстановления уже не было бы.
  let purge
  if (deleted.size > 0 && requested.length > 0 && marked > 0) {
    // Токен GitHub: без него коммит зеркала создастся, но push не пройдёт.
    const authToken = await resolveDeleteGitToken(ctx)
    purge = await applyDeleteEverywhere({
      home,
      config,
      ids: [...deleted],
      confirm: true,
      skipLocal: true,
      lock: false,
      attachmentCandidates: [...attachmentCandidates],
      deviceId,
      authToken,
      by: 'owner',
    })
  } else if (deleted.size > 0) {
    purge = {
      ok: false,
      skipped: 'tombstone-not-written',
      message: tombstoneMessage === ''
        ? 'метка удаления не записана — копии оставлены, чтобы удаление можно было повторить'
        : tombstoneMessage,
    }
  }
  // 6) Ответ: совместимые поля одиночного удаления + отчёт об очистке.
  const first = results[0] ?? {}
  const purgeFailed = Array.isArray(purge?.failed) ? purge.failed : []
  const ok = deleted.size > 0 && failures.length === 0
  return {
    ok,
    partial: failures.length > 0 || purgeFailed.length > 0,
    sessionId: requested.length === 1 ? requested[0] : undefined,
    ids: [...deleted],
    deletedIds: [...deleted],
    workspaceId: first.workspaceId ?? null,
    workspaceTitle: first.workspaceTitle ?? null,
    workspaceRemoved: first.workspaceRemoved === true,
    removedFiles: first.removedFiles ?? 0,
    descendantsRemoved: markedDescendants,
    descendantIds: [...deleted].filter(id => !requested.includes(id)),
    descendantsSkipped: Number(first.descendantsSkipped) || 0,
    title: first.title ?? '',
    projectFilesDeleted: first.projectFilesDeleted ?? 0,
    projectFilesProtected: first.projectFilesProtected ?? 0,
    ...(first.projectFilesBackup !== undefined ? { projectFilesBackup: first.projectFilesBackup } : {}),
    projectFilesFailed: first.projectFilesFailed ?? 0,
    markedInMirror: marked > 0,
    markedDescendants,
    ...(tombstoneMessage === '' ? {} : { mirrorMessage: tombstoneMessage }),
    failures,
    localOnly: false,
    // Задача 48: где удалено и сколько байт; журнал — dsh-sync/delete-everywhere.jsonl.
    purge: purge === undefined ? { ok: false, skipped: 'nothing-to-purge' } : {
      ok: purge.ok === true,
      busy: purge.busy === true,
      removed: Number(purge.removed) || 0,
      removedBytes: Number(purge.removedBytes) || 0,
      removedByKind: purge.removedByKind ?? {},
      attachments: purge.attachments ?? {},
      mirrorQuarantineRemoved: purge.locality?.mirrorQuarantineRemoved ?? 0,
      replicaRemoved: purge.locality?.replicaRemoved ?? 0,
      // Частичная ошибка очистки: сессия уже удалена локально, копии видно в отчёте.
      failed: purgeFailed.slice(0, 20),
      ...(purge.code !== undefined ? { code: purge.code } : {}),
      ...(purge.message !== undefined ? { message: purge.message } : {}),
    },
    purgedBytes: Number(purge?.removedBytes) || 0,
    journal: purge?.journal,
    expenses,
    ...(expensesWarning === '' ? {} : { expensesWarning, expensesCode: expenses.code ?? 'expenses/not-marked' }),
    git: { rewritten: false, warning: GIT_HISTORY_WARNING },
    gitWarning: GIT_HISTORY_WARNING,
    warnings: [
      ...(purge?.warnings ?? [GIT_HISTORY_WARNING]),
      ...(expensesWarning === '' ? [] : [expensesWarning]),
    ],
    ...(failures.length > 0 ? { code: 'delete/partial' } : {}),
  }
}


/**
 * Decode the shared envelope: `{ sessionId }` для одной сессии или `{ ids }`
 * для группы «родитель + субагенты».
 * @param request - buffered Fetch request.
 * @returns the payload and ids, or a ready error response.
 */
async function decodeRequest(request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return { error: json({ ok: false, code: 'request/invalid', message: 'Malformed JSON body.' }, 400) }
  }
  const sessionId = payload !== null && typeof payload === 'object' && typeof payload.sessionId === 'string'
    ? payload.sessionId.trim()
    : ''
  const rawIds = payload !== null && typeof payload === 'object' && Array.isArray(payload.ids)
    ? payload.ids.filter(item => typeof item === 'string')
    : []
  const ids = normalizeDeleteIds(rawIds.length > 0 ? rawIds : sessionId)
  if (ids.length === 0) {
    return { error: json({ ok: false, code: 'request/invalid', message: 'A valid sessionId is required.' }, 400) }
  }
  return { payload, sessionId: ids[0], ids }
}

/**
 * Read everything the confirmation dialog shows about one Session.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns the preflight result.
 */
async function inspectSession(ctx, sessionId) {
  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  if (snapshot === undefined) {
    return { ok: false, code: 'session/not-found', message: 'The session does not exist.' }
  }
  const live = liveState(ctx, sessionId)
  const workspace = findWorkspace(ctx, sessionId)
  const cwd = sessionDirectoryOf(snapshot, workspace)
  const related = await relatedSessions(ctx, sessionId)
  const files = cwd === undefined
    ? { created: [], protected: [] }
    : await collectSessionFiles(ctx, sessionId, cwd)
  const remaining = workspace === undefined
    ? 0
    : workspace.sessionIds.filter((id) => id !== sessionId).length
  return {
    ok: true,
    session: {
      sessionId,
      title: await sessionTitle(ctx, sessionId),
      cwd: cwd ?? null,
    },
    workspace: workspace === undefined ? null : {
      id: workspace.id,
      title: workspace.title,
      lastInWorkspace: remaining === 0,
    },
    live: live.live,
    running: live.running,
    related,
    // Удаляются только файлы, созданные этой сессией. Изменённые существующие
    // файлы — исходники проекта: они остаются на диске и перечислены отдельно,
    // чтобы интерфейс честно сказал об этом.
    files: files.created.map((file) => ({ relative: file.relative })),
    protectedFiles: files.protected.map((file) => ({ relative: file.relative })),
  }
}

/**
 * Forget one Session and everything the harness stores about it.
 *
 * A live Session is refused: its writer still owns the log, so removing the
 * durable files underneath it would only make the next flush recreate them.
 *
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @param options - whether the caller also wants this Session's project files removed.
 * @returns the public result of the operation.
 */
async function deleteSession(ctx, sessionId, options) {
  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  if (snapshot === undefined) {
    return { ok: false, code: 'session/not-found', message: 'The session does not exist.' }
  }

  /*
   * DSH keeps an opened Session's Agent alive for the whole Host process, so a
   * session the user has visited is always "live". Closing it first is what
   * makes the durable deletion stick: the Agent's teardown settles its turn,
   * flushes the final events and closes the write handle, after which the log
   * directory can disappear without being rewritten.
   */
  const closed = await closeLiveSession(ctx, sessionId)
  if (!closed.ok) return closed

  const refreshed = await ctx.sessionPersistence.stat(sessionId)
  if (refreshed === undefined) {
    return { ok: false, code: 'session/not-found', message: 'The session does not exist.' }
  }

  const workspace = findWorkspace(ctx, sessionId)
  const cwd = sessionDirectoryOf(refreshed, workspace)

  /* Lineage and file candidates are read before the log disappears. */
  const descendants = await descendantIds(ctx, sessionId)
  const projectFiles = options.deleteFiles && cwd !== undefined
    ? await collectSessionFiles(ctx, sessionId, cwd)
    : { created: [], protected: [] }

  /* Pinning and archival are mutually exclusive; both setters tolerate an absent id. */
  await ignore(() => ctx.workspaceRegistry.unpinSession(sessionId), 'unpin', sessionId)
  await ignore(() => ctx.workspaceRegistry.unarchiveSession(sessionId), 'unarchive', sessionId)

  let workspaceId = null
  let workspaceTitle = null
  let workspaceRemoved = false
  if (workspace !== undefined) {
    workspaceId = workspace.id
    workspaceTitle = workspace.title
    await workspace.detachSession(sessionId)
    if (workspace.sessionIds.length === 0) {
      workspaceRemoved = await ctx.workspaceRegistry.delete(workspace.id)
    }
  }

  /* Project files go first: a failure there must not leave the Session half-deleted. */
  const projectFileResult = await removeProjectFiles(projectFiles.created, resolvedHome())

  const removedFiles = []
  const removedDirectories = []
  await removeSessionArtifacts(ctx, sessionId, refreshed, removedFiles, removedDirectories)

  const childrenRemoved = []
  let childrenSkipped = 0
  for (const childId of descendants) {
    const childClosed = await closeLiveSession(ctx, childId)
    if (!childClosed.ok) {
      childrenSkipped += 1
      continue
    }
    const childSnapshot = await ctx.sessionPersistence.stat(childId).catch(() => undefined)
    if (childSnapshot === undefined) continue
    await removeSessionArtifacts(ctx, childId, childSnapshot, removedFiles, removedDirectories)
    childrenRemoved.push(childId)
  }

  console.log(
    `[session-delete] removed ${sessionId}` +
    `${workspaceId === null ? '' : ` (workspace ${workspaceId}${workspaceRemoved ? ' removed' : ''})`}` +
    `: ${String(removedDirectories.length)} session directories, ${String(removedFiles.length)} session files, ` +
    `${String(childrenRemoved.length)} child sessions, ${String(projectFileResult.deleted)} created project files` +
    `${projectFiles.protected.length > 0 ? `, ${String(projectFiles.protected.length)} modified project files kept` : ''}`,
  )

  return {
    ok: true,
    sessionId,
    workspaceId,
    workspaceTitle,
    workspaceRemoved,
    removedFiles: removedFiles.length,
    descendantsRemoved: childrenRemoved.length,
    // Идентификаторы удалённых субагентов: по ним пишутся метки удаления, и
    // группа восстанавливается целиком.
    descendantIds: childrenRemoved,
    descendantsSkipped: childrenSkipped,
    projectFilesDeleted: projectFileResult.deleted,
    projectFilesFailed: projectFileResult.failed,
    // Изменённые существующие файлы не тронуты: это исходники проекта.
    projectFilesProtected: projectFiles.protected.length,
    // Куда сохранены копии удалённых созданных файлов (карантин вместо
    // безвозвратного удаления).
    ...(projectFileResult.backupDir !== '' ? { projectFilesBackup: projectFileResult.backupDir } : {}),
  }
}

/**
 * Remove the durable artifacts of one Session: its log directory and its
 * projection-cache row.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @param snapshot - persistence snapshot naming the log location.
 * @param removedFiles - accumulator for the report.
 * @param removedDirectories - accumulator for the report.
 */
async function removeSessionArtifacts(ctx, sessionId, snapshot, removedFiles, removedDirectories) {
  const logPath = snapshot.location !== undefined && typeof snapshot.location.path === 'string'
    ? snapshot.location.path
    : undefined
  if (logPath !== undefined && logPath !== '') {
    const sessionDirectory = path.dirname(logPath)
    await fs.rm(sessionDirectory, { recursive: true, force: true })
    removedFiles.push(logPath)
    removedDirectories.push(sessionDirectory)
    /* The per-Workspace bucket disappears once its last Session directory is gone. */
    await removeEmptyDirectory(path.dirname(sessionDirectory))
  }
  await dropProjectionCache(ctx, sessionId, removedFiles)
}

/**
 * Read the Session's tool calls and resolve the files they named.
 *
 * Файлы разделяются по происхождению: `created` — файл появился в этой сессии
 * (его можно удалить), `protected` — существовавший файл был изменён/удалён
 * сессией (это исходник проекта: он остаётся). Источник вида:
 *   - `apply_patch`: заголовки `*** Add File:` = создание, `Update/Delete/Move`
 *     = изменение существующего;
 *   - `write`: результат самого инструмента прямо говорит `Created file` или
 *     `Updated file` (пятистрочный конверт DSH), поэтому отличие точное;
 *   - `edit`/`multi_edit`/`notebook_edit`: меняют существующий файл;
 *   - `create_file` / `str_replace_editor` с командой `create`: создание;
 *   - `str_replace_editor` `view`/`undo_edit` не трогают файл.
 * Если вид доказать нельзя (нет результата инструмента), файл считается
 * существующим: «удалить созданные» не должно сносить непроверенный исходник.
 *
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @param cwd - the Session working directory every relative path resolves against.
 * @returns {{ created: Array<{absolute: string, relative: string}>, protected: Array<{absolute: string, relative: string}> }}
 */
async function collectSessionFiles(ctx, sessionId, cwd) {
  let events
  try {
    events = await readLogEvents(ctx, sessionId)
  } catch (error) {
    console.warn(`[session-delete] reading the log of ${sessionId} failed:`, error)
    return { created: [], protected: [] }
  }
  const origins = classifySessionFileCalls(events, cwd)
  const created = []
  const protect = []
  for (const entry of origins.values()) {
    try {
      const info = await fs.stat(entry.absolute)
      if (!info.isFile()) continue
    } catch {
      /* Deleted since the call, or never materialized: nothing to remove. */
      continue
    }
    if (entry.kind === 'created') created.push({ absolute: entry.absolute, relative: entry.relative })
    else protect.push({ absolute: entry.absolute, relative: entry.relative })
  }
  return { created, protected: protect }
}

/**
 * Classify every file-writing call of a Session by whether it created the file
 * or modified one that already existed.
 * @param events - durable Session events.
 * @param cwd - Session working directory.
 * @returns {Map<string, {absolute: string, relative: string, kind: string}>} keyed by lowercased absolute path.
 */
function classifySessionFileCalls(events, cwd) {
  // Сначала результаты: для `write` именно они говорят Created/Updated.
  const results = new Map()
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
    const message = event.data !== null && typeof event.data === 'object' ? event.data.message : undefined
    const callId = message !== null && typeof message === 'object' && typeof message.toolCallId === 'string'
      ? message.toolCallId
      : ''
    if (callId === '') continue
    results.set(callId, toolResultText(message))
  }
  const origins = new Map()
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'tool/call') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    const callId = typeof data.callId === 'string' ? data.callId : ''
    const writes = fileWritesByCall(data.name, data.arguments, callId === '' ? '' : (results.get(callId) ?? ''))
    for (const write of writes) {
      const resolved = resolveInside(cwd, write.path)
      if (resolved === undefined) continue
      const key = resolved.absolute.toLowerCase()
      const kind = write.kind === 'created' ? 'created' : write.kind === 'modified' ? 'modified' : 'unknown'
      const previous = origins.get(key)
      if (previous === undefined) {
        origins.set(key, { ...resolved, kind })
      } else if (previous.kind === 'unknown' && kind !== 'unknown') {
        // Позднее доказательство уточняет: файл создан этой сессией.
        previous.kind = kind
      }
      if (origins.size >= MAX_TRACKED_FILES) return origins
    }
  }
  return origins
}

/**
 * Concatenate the text blocks of one tool-result message.
 * @param message - ToolResultMessage.
 * @returns its text.
 */
function toolResultText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Read every durable event of one Session through persistence validation.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns the event list.
 */
async function readLogEvents(ctx, sessionId) {
  let handle
  try {
    handle = await ctx.sessionPersistence.open(sessionId, 'read')
    const result = await handle.read()
    return result.events ?? []
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {})
    }
  }
}

/**
 * Extract every path a file-writing tool call names, with its origin kind.
 * @param name - tool name.
 * @param argumentsText - the call's raw JSON argument text.
 * @param resultText - the call's model-facing result text (Created/Updated).
 * @returns {Array<{path: string, kind: 'created'|'modified'|'unknown'}>}
 */
function fileWritesByCall(name, argumentsText, resultText = '') {
  if (typeof name !== 'string' || !FILE_WRITING_TOOLS.has(name)) return []
  if (typeof argumentsText !== 'string' || argumentsText === '') return []
  let args
  try {
    args = JSON.parse(argumentsText)
  } catch {
    return name === 'apply_patch' ? patchWrites(argumentsText) : []
  }
  if (args === null || typeof args !== 'object') return []
  const writes = []
  const kind = writeKindOf(name, args, resultText)
  if (kind !== 'none') {
    for (const key of ['file_path', 'filePath', 'path', 'target_file', 'filename']) {
      if (typeof args[key] === 'string') writes.push({ path: args[key], kind })
    }
  }
  if (name === 'apply_patch') {
    // У apply_patch путь и вид операции задаёт сам патч, а не поле аргумента.
    for (const key of ['patch', 'input', 'diff']) {
      if (typeof args[key] === 'string') writes.push(...patchWrites(args[key]))
    }
  }
  return writes
}

/**
 * Decide what a tool does to the file it names.
 * @returns 'created' | 'modified' | 'unknown' | 'none' (does not touch the file).
 */
function writeKindOf(name, args, resultText) {
  const result = typeof resultText === 'string' ? resultText : ''
  if (name === 'write') {
    // DSH `write` возвращает конверт с `<content>Created file</content>` или
    // `<content>Updated file</content>` — самый точный признак создания.
    if (/\bCreated file\b/.test(result)) return 'created'
    if (/\bUpdated file\b/.test(result)) return 'modified'
    return 'unknown'
  }
  if (name === 'create_file') return 'created'
  if (name === 'str_replace_editor') {
    const command = args !== null && typeof args === 'object' && typeof args.command === 'string' ? args.command : ''
    if (command === 'view' || command === 'undo_edit') return 'none'
    return command === 'create' ? 'created' : 'modified'
  }
  if (name === 'apply_patch') return 'none'
  // edit/multi_edit/notebook_edit: правка существующего файла.
  return 'modified'
}

/**
 * Read the `*** Add|Update|Delete|Move File:` headers of a patch document.
 * @param text - patch body.
 * @returns tuples with the operation's origin kind.
 */
function patchWrites(text) {
  const writes = []
  for (const match of text.matchAll(/\*\*\* (Add|Update|Delete|Move) File: ([^\r\n]+)/g)) {
    writes.push({ path: match[2].trim(), kind: match[1] === 'Add' ? 'created' : 'modified' })
  }
  return writes
}

/**
 * Resolve one named path against the Session directory and prove it stays inside.
 * @param cwd - Session working directory.
 * @param raw - path exactly as the tool call spelled it.
 * @returns the absolute and workspace-relative spellings, or undefined when outside.
 */
function resolveInside(cwd, raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('~')) return undefined
  const absolute = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd, trimmed)
  const relative = path.relative(cwd, absolute)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined
  return { absolute, relative: relative.split(path.sep).join('/') }
}

/**
 * Move the created project files to a backup folder, then delete them.
 *
 * Копии кладутся в `<DSH_HOME>/dsh-sync/backups/<stamp>/project-files/<относительный
 * путь>`: так удаление обратимо, а GC убирает старые копии по тем же правилам,
 * что и бэкапы логов. Если копию сделать не удалось, файл не удаляется —
 * «безвозвратное удаление» без копии недопустимо.
 *
 * @param files - resolved candidates (only files created by the Session).
 * @param home - DSH home for the backup folder.
 * @returns deleted/failed counts and the backup folder.
 */
async function removeProjectFiles(files, home) {
  const result = { deleted: 0, failed: 0, backupDir: '' }
  if (!Array.isArray(files) || files.length === 0) return result
  const homeDir = typeof home === 'string' && home !== '' ? home : resolvedHome()
  if (homeDir === undefined) {
    result.failed = files.length
    console.warn('[session-delete] home is unavailable: project files are not removed')
    return result
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupRoot = path.join(homeDir, 'dsh-sync', 'backups', stamp, 'project-files')
  try {
    await fs.mkdir(backupRoot, { recursive: true })
  } catch (error) {
    result.failed = files.length
    console.warn('[session-delete] creating the project-files backup folder failed:', error)
    return result
  }
  result.backupDir = backupRoot
  for (const file of files) {
    try {
      const target = path.join(backupRoot, ...file.relative.split('/'))
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.copyFile(file.absolute, target)
      await fs.rm(file.absolute, { force: true })
      result.deleted += 1
    } catch (error) {
      result.failed += 1
      console.warn(`[session-delete] removing ${file.absolute} failed:`, error)
    }
  }
  return result
}

/**
 * Drop one Session's row from the persisted projection cache.
 *
 * The cache service keeps the `session_projcache` domain open, so its table is
 * the authoritative handle: deleting through it updates memory and disk
 * together and cannot be rewritten by a later checkpoint. The per-record
 * document is removed directly only when that domain is unavailable.
 *
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @param removedFiles - accumulator for the report.
 */
async function dropProjectionCache(ctx, sessionId, removedFiles) {
  const facility = ctx.get('storageDomain')
  const domain = facility !== undefined && typeof facility.get === 'function'
    ? facility.get('session_projcache')
    : undefined
  if (domain !== undefined && typeof domain.table === 'function') {
    try {
      await domain.table('sessions').delete(sessionId)
      return
    } catch (error) {
      console.warn('[session-delete] projection cache delete failed:', error)
    }
  }
  const home = resolvedHome()
  if (home === undefined) return
  const record = path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  await fs.rm(record, { force: true })
  removedFiles.push(record)
}

/**
 * Resolve the harness home the same way the rest of the installation does.
 * @returns the absolute home path, or undefined when neither source is usable.
 */
function resolvedHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (configured !== '') return configured
  const home = typeof os.homedir === 'function' ? os.homedir() : undefined
  return home === undefined ? undefined : path.join(home, '.dsh')
}

/**
 * Find the Workspace accounting that lists one Session.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns the Workspace entity, or undefined for an ungrouped Session.
 */
function findWorkspace(ctx, sessionId) {
  for (const candidate of ctx.workspaceRegistry.list()) {
    if (candidate.sessionIds.includes(sessionId)) return candidate
  }
  return undefined
}

/**
 * Resolve the directory a Session's file calls are relative to.
 * @param snapshot - persistence snapshot carrying the header.
 * @param workspace - Workspace accounting, when the Session has one.
 * @returns the absolute directory, or undefined when the Session has none.
 */
function sessionDirectoryOf(snapshot, workspace) {
  const cwd = snapshot.header !== undefined && typeof snapshot.header.cwd === 'string' && snapshot.header.cwd !== ''
    ? snapshot.header.cwd
    : undefined
  if (cwd !== undefined) return cwd
  return workspace === undefined ? undefined : workspace.path
}

/**
 * Read one Session's persisted title.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns the title, or an empty string when none is stored.
 */
async function sessionTitle(ctx, sessionId) {
  const titles = await sessionTitles(ctx, [sessionId])
  return titles.get(sessionId) ?? ''
}

/**
 * Read several Sessions' persisted titles.
 * @param ctx - owning plugin context.
 * @param ids - Session identities.
 * @returns a map of non-empty titles.
 */
async function sessionTitles(ctx, ids) {
  const titles = new Map()
  if (ids.length === 0) return titles
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined) return titles
  if (typeof sessionQuery.readTitleSnapshots === 'function') {
    try {
      const results = await sessionQuery.readTitleSnapshots(ids)
      for (const entry of results ?? []) {
        if (entry !== null && entry !== undefined && entry.status === 'fulfilled') {
          const title = entry.value?.title?.title
          if (typeof title === 'string' && title !== '') titles.set(entry.sessionId, title)
        }
      }
      return titles
    } catch (error) {
      console.warn('[session-delete] bulk title read failed:', error)
    }
  }
  if (typeof sessionQuery.readTitle === 'function') {
    for (const id of ids) {
      try {
        const snapshot = await sessionQuery.readTitle(id)
        if (typeof snapshot?.title === 'string' && snapshot.title !== '') titles.set(id, snapshot.title)
      } catch {
        /* A missing title is not a failure of the dialog. */
      }
    }
  }
  return titles
}

/**
 * List the Sessions related to one Session by lineage.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns ancestors and descendants with their titles and live state.
 */
async function relatedSessions(ctx, sessionId) {
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined || typeof sessionQuery.traceSession !== 'function') return []
  let trace
  try {
    trace = await sessionQuery.traceSession(sessionId)
  } catch (error) {
    console.warn('[session-delete] lineage trace failed:', error)
    return []
  }
  const rows = []
  for (const record of trace?.ancestors ?? []) {
    const id = record?.header?.id
    if (typeof id === 'string' && id !== sessionId) rows.push({ sessionId: id, relation: 'parent', depth: 0 })
  }
  const visit = (nodes, depth) => {
    for (const node of nodes ?? []) {
      const id = node?.session?.header?.id
      if (typeof id === 'string' && id !== sessionId) rows.push({ sessionId: id, relation: 'child', depth })
      visit(node?.descendants, depth + 1)
    }
  }
  visit(trace?.descendants, 1)
  const titles = await sessionTitles(ctx, rows.map((row) => row.sessionId))
  return rows.map((row) => ({
    sessionId: row.sessionId,
    title: titles.get(row.sessionId) ?? '',
    relation: row.relation,
    depth: row.depth,
    running: liveState(ctx, row.sessionId).running,
  }))
}

/**
 * Collect every descendant Session id of one Session.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns descendant ids in trace order; empty when lineage cannot be read.
 */
async function descendantIds(ctx, sessionId) {
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined || typeof sessionQuery.traceSession !== 'function') return []
  try {
    const trace = await sessionQuery.traceSession(sessionId)
    const ids = []
    const visit = (nodes) => {
      for (const node of nodes ?? []) {
        const id = node?.session?.header?.id
        if (typeof id === 'string' && id !== sessionId && !ids.includes(id)) ids.push(id)
        visit(node?.descendants)
      }
    }
    visit(trace?.descendants)
    return ids
  } catch (error) {
    console.warn('[session-delete] lineage trace failed:', error)
    return []
  }
}

/**
 * Report whether a Session still has a live Agent or Session object.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns live and running flags.
 */
function liveState(ctx, sessionId) {
  const agent = ctx.get('agents')?.get(sessionId)
  const session = ctx.get('sessions')?.get(sessionId)
  return {
    live: agent !== undefined || session !== undefined,
    running: agent !== undefined && agent.status === 'running',
  }
}

/**
 * Close a live Session the way the harness closes one: dispose the Agent's
 * scope, which runs the loop teardown that cancels the turn, flushes the log,
 * closes the write handle and detaches the Session from the store.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 * @returns success, or the stable refusal the client shows.
 */
async function closeLiveSession(ctx, sessionId) {
  const state = liveState(ctx, sessionId)
  if (!state.live) return { ok: true, closed: false }
  if (state.running) cancelTurn(ctx, sessionId)

  const agent = ctx.get('agents')?.get(sessionId)
  const lifecycle = agent === undefined ? undefined : lifecycleDisposer(agent, sessionId)
  if (lifecycle !== undefined) {
    try {
      await withTimeout(lifecycle(), 20000)
    } catch (error) {
      console.warn(`[session-delete] stopping ${sessionId} failed:`, error)
    }
  }

  let gone = await waitFor(() => liveState(ctx, sessionId).live === false, 8000)
  if (!gone && agent !== undefined) {
    /* Fallback: at least unwind the agent's own scope, then look again. */
    const scope = agent.scope
    if (scope !== undefined && typeof scope.dispose === 'function') {
      try {
        await withTimeout(scope.dispose(), 5000)
      } catch (error) {
        console.warn(`[session-delete] disposing the scope of ${sessionId} failed:`, error)
      }
      gone = await waitFor(() => liveState(ctx, sessionId).live === false, 3000)
    }
  }
  if (!gone) {
    return { ok: false, code: 'session/active', message: 'The session could not be closed.' }
  }
  return { ok: true, closed: true }
}

/**
 * Find the Agent Loop's lifecycle effect for one Agent and return its disposer.
 *
 * The loop registers `agentLoop.scope(<id>)` on its runtime context; disposing
 * that effect runs the exact teardown a Host shutdown would run for this Agent
 * (cancel the turn, flush the log, close the write handle, detach the Session
 * and the Agent) without touching any other Agent. Cordis exposes effect
 * metadata but not effect handles, so the wrapper is located by its label.
 *
 * @param agent - live Agent object.
 * @param sessionId - exact Session identity.
 * @returns the disposer, or undefined when the effect cannot be located.
 */
function lifecycleDisposer(agent, sessionId) {
  try {
    const fiber = agent.loopCtx !== undefined ? agent.loopCtx.fiber : undefined
    const list = fiber !== undefined ? fiber._disposables : undefined
    if (list === undefined || list === null) return undefined
    const values = Array.isArray(list)
      ? list
      : list.map instanceof Map
        ? [...list.map.values()]
        : []
    const label = `agentLoop.scope(${sessionId})`
    for (const value of values) {
      if (typeof value !== 'function') continue
      for (const symbol of Object.getOwnPropertySymbols(value)) {
        const meta = value[symbol]
        if (meta !== null && typeof meta === 'object' && meta.label === label) return value
      }
    }
  } catch (error) {
    console.warn('[session-delete] locating the agent lifecycle effect failed:', error)
  }
  return undefined
}

/**
 * Ask the Session Controller to stop one running turn before the Agent closes.
 * @param ctx - owning plugin context.
 * @param sessionId - exact Session identity.
 */
function cancelTurn(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.cancel !== 'function') return
  try {
    controller.cancel({ sessionId })
  } catch (error) {
    console.warn(`[session-delete] cancelling ${sessionId} failed:`, error)
  }
}

/**
 * Bound a promise with a timeout.
 * @param promise - work to bound.
 * @param ms - maximum wait.
 * @returns the promise result, or a rejection when the timeout wins.
 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(ms)} ms`))
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * Poll a synchronous predicate until it holds or the budget expires.
 * @param predicate - condition to observe.
 * @param ms - maximum wait.
 * @returns whether the predicate held.
 */
async function waitFor(predicate, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return predicate()
}

/**
 * Remove a directory only when it is already empty.
 * @param directory - candidate parent directory.
 */
async function removeEmptyDirectory(directory) {
  try {
    await fs.rmdir(directory)
  } catch {
    /* Still populated, or already gone: leaving it is the correct outcome. */
  }
}

/**
 * Run a best-effort cleanup step without failing the deletion.
 * @param operation - cleanup to attempt.
 * @param label - step name for the diagnostic.
 * @param sessionId - Session the step belongs to.
 */
async function ignore(operation, label, sessionId) {
  try {
    await operation()
  } catch (error) {
    console.warn(`[session-delete] ${label} failed for ${sessionId}:`, error)
  }
}

/**
 * Build a JSON response.
 * @param value - response payload.
 * @param status - HTTP status.
 * @returns the Fetch response.
 */
function json(value, status) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
