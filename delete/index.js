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
import { randomUUID } from 'node:crypto'
import { loadConfig, resolveDshHome } from '../lib/config.mjs'
import { withMirrorLock } from '../lib/mirror-write.mjs'
import { appendDeletion, isDeleted, readDeletionLedger } from '../lib/deletion-ledger.mjs'
import { readSecret, WEBDAV_SECRET, YANDEX_TOKEN_SECRET } from '../lib/secrets.mjs'
import { queueSecondarySync } from '../lib/replica.mjs'
import {
  normalizeDeleteRunId,
  readDeleteRun,
  writeDeleteRun,
} from '../lib/delete-runs.mjs'
import {
  GIT_HISTORY_WARNING,
  applyDeleteEverywhere,
  attachmentHashesOfEvents,
  normalizeDeleteIds,
  notifyExpensesSessionDeleted,
} from '../lib/delete-everywhere.mjs'

export const name = 'session-delete'

/** Services required before the routes can be mounted. */
export const inject = ['connection', 'sessionPersistence', 'workspaceRegistry']

const INSPECT_PATH = '/api/session-delete/inspect'
const DELETE_PATH = '/api/session-delete/delete'
const STATUS_PATH = '/api/session-delete/status'

/** Word the user must type in the last confirmation step. */
const CONFIRM_WORD = 'delete'

/** Сколько фоновая операция ждёт освобождения лока зеркала. */
const BACKGROUND_LOCK_WAIT_MS = 10 * 60 * 1000
/** Если запись «running» давно не обновлялась и в этом процессе её нет — возобновить. */
const BACKGROUND_RECOVERY_STALE_MS = 30 * 1000

/** Запуски, которые прямо сейчас идут в этом host-процессе. */
const activeDeleteRuns = new Set()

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
 * Потолок размера сжатого лога для необязательного сканирования файлов,
 * созданных сессией. `handle.read()` разворачивает весь лог в массив событий
 * в heap host-процесса; на больших/повреждённых логах это уводило Electron
 * host в OOM (~4 ГБ). Без сканирования удаление сессии работает как обычно,
 * просто не предлагает удалять созданные ею файлы.
 */
export const MAX_FILE_SCAN_LOG_BYTES = 8 * 1024 * 1024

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
  ctx.connection.fetch.register({
    path: STATUS_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => handleStatus(ctx, request),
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
 * Записать намерение удаления в ledger ДО удаления локальной копии.
 * Родитель — reason=user, субагенты — cascade. Без ledger-записи удаление не
 * начинается: иначе другое устройство вернуло бы сессию из зеркала.
 */
async function markDeletedInMirror(sessionId, title = '', options = {}) {
  void title
  const home = resolveDshHome()
  const outcome = await withMirrorLock(home, 'session-delete', async () => {
    try {
      const config = await loadConfig(home).catch(() => undefined)
      const device = config?.deviceId ?? 'device'
      const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
      const descendants = (Array.isArray(options.descendants) ? options.descendants : [])
        .filter(id => typeof id === 'string' && id !== '' && id !== sessionId)
      const jobId = typeof options.jobId === 'string' ? options.jobId : undefined
      const own = await appendDeletion({ home, repoDir: '', deviceId: device, ids: [sessionId], reason: 'user', jobId })
      if (own.ok !== true) return { marked: false, descendants: 0, message: 'журнал удалений не записан — ничего не удалено' }
      if (descendants.length > 0) {
        const cascade = await appendDeletion({ home, repoDir: '', deviceId: device, ids: descendants, reason: 'cascade', jobId })
        if (cascade.ok !== true) return { marked: false, descendants: 0, message: 'журнал удалений не записан — ничего не удалено' }
      }
      if (repoDir !== '') {
        // Копию в зеркало допишет движок после fetch/удаления; здесь — best-effort.
        const published = await appendDeletion({ home, repoDir, deviceId: device, ids: [sessionId, ...descendants], reason: 'user', jobId, writeRepo: true })
        void published
      }
      return { marked: true, descendants: descendants.length }
    } catch (error) {
      console.error('[session-delete] не удалось записать ledger:', error)
      return { marked: false, descendants: 0, message: 'журнал удалений не записан — ничего не удалено' }
    }
  })
  if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
    console.warn('[session-delete] зеркало занято, ledger не записан:', outcome.message)
    return { marked: false, descendants: 0, busy: true, message: outcome.message }
  }
  return outcome
}

/** Отказ фонового запуска в форме, понятной диалогу результата. */
function backgroundFailure(jobId, requested, code, message) {
  return {
    ok: false,
    code,
    action: 'delete',
    overall: 'failed',
    partial: true,
    jobId,
    ids: requested,
    layers: {},
    failures: [{ code, message }],
    message,
  }
}

/**
 * Принять запрос на удаление и сразу вернуть 202.
 *
 * Сама работа идёт в фоне; запись `session-delete-runs/<jobId>.json`
 * переживает перезагрузку страницы и перезапуск DSH. Клиент забирает
 * результат через STATUS_PATH.
 */
async function startBackgroundDelete(ctx, payload, requested, deleteFiles) {
  const home = resolveDshHome()
  let jobId = normalizeDeleteRunId(payload.jobId)
  if (jobId === '') jobId = `del-${Date.now()}-${randomUUID().slice(0, 8)}`
  const existing = await readDeleteRun(home, jobId)
  if (existing !== undefined && existing.status === 'running' && activeDeleteRuns.has(jobId)) {
    return json({ ok: true, background: true, jobId, status: 'running', ids: requested }, 202)
  }
  const now = Date.now()
  const run = {
    version: 1,
    kind: 'session-delete',
    jobId,
    status: 'running',
    stage: 'queued',
    sessionId: requested[0],
    ids: requested,
    deleteFiles: deleteFiles === true,
    title: typeof payload.title === 'string' ? payload.title.slice(0, 200) : '',
    startedAt: now,
  }
  await writeDeleteRun(home, run)
  scheduleDeleteRun(ctx, run)
  return json({ ok: true, background: true, jobId, status: 'running', ids: requested }, 202)
}

/** Поставить выполнение в фон (один активный запуск на jobId в процессе). */
function scheduleDeleteRun(ctx, run) {
  const jobId = normalizeDeleteRunId(run?.jobId)
  if (jobId === '') return false
  if (activeDeleteRuns.has(jobId)) return false
  activeDeleteRuns.add(jobId)
  void runDeleteJob(ctx, jobId)
    .catch((error) => console.error(`[session-delete] фоновая задача ${jobId}:`, error))
    .finally(() => activeDeleteRuns.delete(jobId))
  return true
}

async function runDeleteJob(ctx, jobId) {
  const home = resolveDshHome()
  const stored = await readDeleteRun(home, jobId)
  if (stored === undefined || stored.status !== 'running') return
  const requested = normalizeDeleteIds(Array.isArray(stored.ids) && stored.ids.length > 0 ? stored.ids : stored.sessionId)
  const run = { ...stored, stage: 'deleting' }
  await writeDeleteRun(home, run)
  let result
  try {
    // Ждём лок зеркала долго: пользователь уже не смотрит в блокирующий
    // диалог. Дождавшись, удаляем локально/в зеркале/primary; сетевой резерв
    // уходит в фон и не держит эту операцию.
    const outcome = await withMirrorLock(
      home,
      'session-delete',
      () => deleteEverywhere(ctx, requested, {
        deleteFiles: run.deleteFiles === true,
        jobId,
        backgroundSecondary: true,
      }),
      { waitMs: BACKGROUND_LOCK_WAIT_MS },
    )
    if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
      result = backgroundFailure(jobId, requested, 'mirror/busy', 'зеркало занято другой операцией (идёт синхронизация) — удаление не выполнено; запустите его ещё раз позже')
    } else if (outcome === null || typeof outcome !== 'object') {
      result = backgroundFailure(jobId, requested, 'delete/failed', 'удаление не выполнено')
    } else {
      result = outcome
      if (typeof result.jobId !== 'string' || result.jobId === '') result = { ...result, jobId }
    }
  } catch (error) {
    console.error(`[session-delete] удаление ${requested.join(', ')} в фоне не удалось:`, error)
    result = backgroundFailure(jobId, requested, 'delete/failed', error instanceof Error ? error.message : String(error))
  }
  const current = await readDeleteRun(home, jobId)
  await writeDeleteRun(home, {
    ...(current ?? run),
    status: 'done',
    stage: 'done',
    finishedAt: Date.now(),
    result,
  })
}

/** Статус фонового удаления для опроса из UI. */
async function handleStatus(ctx, request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return json({ ok: false, code: 'request/invalid', message: 'Malformed JSON body.' }, 400)
  }
  const jobId = normalizeDeleteRunId(payload?.jobId)
  if (jobId === '') {
    return json({ ok: false, code: 'request/invalid', message: 'A valid jobId is required.' }, 400)
  }
  const home = resolveDshHome()
  const run = await readDeleteRun(home, jobId)
  if (run === undefined) {
    return json({ ok: false, code: 'job/not-found', message: 'Фоновая задача не найдена.' }, 404)
  }
  // После перезапуска DSH активный запуск продолжит тот, кто первым спросит
  // статус (если запись успела устареть). Внутри одного процесса защищает Set.
  if (run.status === 'running' && !activeDeleteRuns.has(jobId)
    && Date.now() - Number(run.updatedAt ?? run.startedAt ?? 0) >= BACKGROUND_RECOVERY_STALE_MS) {
    scheduleDeleteRun(ctx, run)
  }
  return json({ ok: true, ...run }, 200)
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
  if (decoded.payload.background === true) {
    return startBackgroundDelete(ctx, decoded.payload, requested, deleteFiles)
  }
  try {
    if (localOnly) {
      // Удаление «только здесь» отменено: сессия удаляется безвозвратно везде
      // либо не удаляется вовсе. local-only сессии удаляются отдельным путём.
      return json({
        ok: false,
        code: 'delete/local-only-disabled',
        localOnly: true,
        message: 'режим «только здесь» отключён: удаление выполняется безвозвратно на всех устройствах',
      }, 409)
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
    // Полный отчёт со слоями — это результат операции, а не отказ запроса:
    // даже partial/failed возвращаем 200, чтобы UI показал слои, message и
    // «Повторить». Иначе частичное удаление выглядело как голый HTTP 409.
    const hasReport = outcome.layers !== undefined && outcome.layers !== null
      && typeof outcome.layers === 'object' && typeof outcome.overall === 'string'
    if (hasReport) return json(outcome, 200)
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

/** Человеческие названия слоёв — для верхнеуровневого message ответа. */
const DELETE_LAYER_LABELS = {
  ledger: 'Журнал удалений',
  local: 'Локальные сессии',
  mirror: 'Git-зеркало',
  primary: 'Основное хранилище',
  secondary: 'Резервный канал',
  attachments: 'Вложения',
  history: 'История Git',
}

/**
 * Подставить секреты из credential-сервиса DSH в объект config этого вызова.
 * Файл настроек секретов не содержит: без этого шага удаление в резерв
 * (WebDAV/Яндекс.Диск) падало с «не заданы логин и пароль приложения», хотя
 * обычная синхронизация работает. Значение остаётся только в config и не
 * печатается/не пишется в файлы.
 *
 * @param ctx - owning plugin context.
 * @param config - результат loadConfig.
 * @returns тот же config (мутируется) с подставленными секретами.
 */
export async function applyDeleteSecrets(ctx, config) {
  if (config === null || typeof config !== 'object') return config
  const stored = await readSecret(ctx, WEBDAV_SECRET)
  if (stored !== undefined) {
    if (config.secondary !== null && typeof config.secondary === 'object') {
      config.secondary = { ...config.secondary, webdavPassword: stored }
    }
    if (config.backend === 'webdav') config.webdavPassword = stored
  }
  const token = await readSecret(ctx, YANDEX_TOKEN_SECRET)
  if (token !== undefined) {
    config.yandexToken = token
    config.yandexTokenStored = true
  }
  return config
}

/** Перечислить незавершённые слои отчёта: «Название: причина». */
function describeUnfinishedLayers(layers) {
  if (layers === null || typeof layers !== 'object') return []
  return Object.entries(layers)
    .filter(([, info]) => info !== null && typeof info === 'object' && (info.status === 'failed' || info.status === 'pending'))
    .map(([name, info]) => {
      const label = DELETE_LAYER_LABELS[name] ?? name
      const error = typeof info.error === 'string' && info.error !== '' ? info.error : ''
      return `${label}: ${error !== '' ? error : (info.status === 'pending' ? 'не завершено' : 'ошибка')}`
    })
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
    config = await applyDeleteSecrets(ctx, await loadConfig(home))
  } catch {
    config = undefined
  }
  const deviceId = typeof config?.deviceId === 'string' ? config.deviceId : ''
  const deletedAt = new Date().toISOString()
  const failures = []
  const roots = []
  const deleted = new Set()
  // Уже удалённые локально, но известные ledger: повтор не ошибка, а
  // продолжение очистки оставшихся слоёв (session/not-found не возвращаем).
  const alreadyLocalIds = new Set()
  const repoDirForLedger = typeof config?.repoDir === 'string' ? config.repoDir : ''
  let ledger
  try {
    ledger = await readDeletionLedger({ home, repoDir: repoDirForLedger })
  } catch {
    ledger = { ok: false, ids: new Set(), entries: new Map(), errors: [] }
  }
  // 1) Проверить сессии и собрать группы: родитель тянет субагентов.
  for (const sessionId of requested) {
    if (deleted.has(sessionId)) continue
    const snapshot = await ctx.sessionPersistence.stat(sessionId).catch(() => undefined)
    if (snapshot === undefined) {
      if (ledger.ok === true && isDeleted(ledger, sessionId)) {
        alreadyLocalIds.add(sessionId)
        deleted.add(sessionId)
        continue
      }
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
    } catch (error) {
      if (error?.code === 'session-delete/log-too-large') {
        console.warn(`[session-delete] attachment scan skipped for ${sessionId}: ${error.message}`)
      }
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
  // История удаления остаётся в собственном журнале sessions; «Расходы» —
  // необязательная интеграция. Чужой `dsh-expenses/sessions.json` не трогаем:
  // плагин удаления должен работать и без установленного dsh-expenses.

  // 4) Ledger-first: фиксируем намерение ДО удаления локальных копий.
  {
    const ledgerCheck = ledger ?? await readDeletionLedger({ home, repoDir: repoDirForLedger })
    if (ledgerCheck.ok !== true) {
      return {
        ok: false,
        code: 'ledger/corrupt',
        message: 'журнал удалений повреждён или недоступен — удаление остановлено, ничего не изменено',
        failures: [{ code: 'ledger/corrupt', message: 'ledger corrupt' }],
      }
    }
    const ownIds = roots.map(root => root.sessionId).filter(id => typeof id === 'string' && id !== '')
    const childIds = [...new Set(roots.flatMap(root => root.descendants ?? []))]
      .filter(id => typeof id === 'string' && id !== '' && !ownIds.includes(id))
    const own = await appendDeletion({ home, repoDir: '', deviceId: deviceId === '' ? (config?.deviceId ?? 'device') : deviceId, ids: ownIds, reason: 'user' })
    if (own.ok !== true) {
      return {
        ok: false,
        code: 'ledger/write-failed',
        message: 'журнал удалений не записан — ничего не удалено, повторите позже',
        failures: [{ code: 'ledger/write-failed', message: 'ledger write failed' }],
      }
    }
    if (childIds.length > 0) {
      const cascade = await appendDeletion({ home, repoDir: '', deviceId: deviceId === '' ? (config?.deviceId ?? 'device') : deviceId, ids: childIds, reason: 'cascade' })
      if (cascade.ok !== true) {
        return {
          ok: false,
          code: 'ledger/write-failed',
          message: 'журнал удалений не записан — ничего не удалено, повторите позже',
          failures: [{ code: 'ledger/write-failed', message: 'ledger write failed' }],
        }
      }
    }
  }
  // 4б) Локальное удаление через DSH (закрывает сессию и её файлы).
  const results = []
  const marked = roots.length
  let markedDescendants = 0
  let tombstoneMessage = ''
  for (const root of roots) {
    const title = await sessionTitle(ctx, root.sessionId).catch(() => '')
    markedDescendants += root.descendants.length
    const result = await deleteSession(ctx, root.sessionId, { deleteFiles: options.deleteFiles === true })
    if (result.ok !== true) {
      failures.push({ sessionId: root.sessionId, code: result.code ?? 'delete/failed', message: result.message ?? '' })
      continue
    }
    for (const id of [root.sessionId, ...(result.descendantIds ?? [])]) {
      deleted.add(id)
      for (const childId of root.descendants) deleted.add(childId)
    }
    results.push({ ...result, title })
  }
  // 5) Очистка всех слоёв: зеркало, primary, secondary, вложения, история.
  //    Ledger уже durable; движок не пишет tombstones/карантин/бэкапы.
  let purge
  if (deleted.size > 0 && requested.length > 0) {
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
      jobId: typeof options.jobId === 'string' ? options.jobId : undefined,
      backgroundSecondary: options.backgroundSecondary === true,
      // Резерв не должен держать HTTP-удаление и лок зеркала минутами:
      // локально/зеркало уже удалены, облако — pending для повтора.
      secondaryTimeoutMs: 15_000,
    })
    // Сетевой резерв удалён из локального кеша; отправку в облако делает
    // отдельный процесс со своим локом и повторами, не задерживая UI.
    if (purge?.layers?.secondary?.status === 'queued') {
      try {
        const queued = await queueSecondarySync(home, config)
        if (queued === false) console.warn('[session-delete] резерв не поставлен в очередь: нет настроек/уже идёт')
      } catch (error) {
        console.warn('[session-delete] не удалось поставить резерв в очередь:', error)
      }
    }
  } else if (deleted.size > 0) {
    purge = {
      ok: false,
      skipped: 'nothing-to-purge',
      message: 'копий для очистки не найдено',
    }
  }
  // 6) Ответ: совместимые поля одиночного удаления + отчёт об очистке.
  const first = results[0] ?? {}
  const purgeFailed = Array.isArray(purge?.failed) ? purge.failed : []
  const ok = deleted.size > 0 && failures.length === 0 && (purge === undefined || purge.ok === true)
  const purgeOverall = purge?.overall ?? (purge === undefined ? 'failed' : 'partial')
  // Отказ по части запрошенных сессий не даёт overall=done, даже если очистка
  // слоёв для остальных прошла: иначе UI закрыл бы диалог как полный успех.
  const overall = failures.length > 0 && purgeOverall === 'done' ? 'partial' : purgeOverall
  const alreadyDeleted = marked === 0 && (alreadyLocalIds.size > 0 || purge?.alreadyDeleted === true)
  // Понятное сообщение верхнего уровня: UI не должен показывать голый HTTP 409
  // или «HTTP 409» вместо причины. Для partial перечисляем незавершённые слои.
  let message = ''
  if (ok) {
    message = alreadyDeleted
      ? 'сессия уже была удалена — оставшиеся копии очищены'
      : (deleted.size === 1 ? 'сессия удалена навсегда' : `сессии удалены навсегда: ${deleted.size}`)
  } else if (failures.length > 0 && deleted.size === 0) {
    const notFound = failures.every(item => item.code === 'session/not-found')
    message = notFound
      ? 'сессия не найдена: возможно, она уже удалена; запись об удалении в журнале отсутствует'
      : `удаление не выполнено: ${failures.map(item => item.message || item.code || 'ошибка').join('; ')}`
  } else {
    const reasons = [
      ...failures.map(item => item.message || item.code || 'ошибка'),
      ...describeUnfinishedLayers(purge?.layers),
    ]
    message = `${alreadyDeleted ? 'сессия уже удалена локально, но ' : ''}удаление не завершено: ${reasons.join('; ') || 'часть слоёв не подтверждена'}`
  }
  // Код отказа: для «не найдена» сохраняем session/not-found (UI показывает
  // «Сессия не найдена»), для частичного удаления — delete/partial.
  let code
  if (!ok) {
    if (failures.length > 0 && deleted.size === 0) {
      code = failures.length === 1 && typeof failures[0].code === 'string' ? failures[0].code : 'delete/failed'
    } else {
      code = 'delete/partial'
    }
  }
  return {
    ok,
    ...(code === undefined ? {} : { code }),
    message,
    partial: failures.length > 0 || purgeFailed.length > 0 || overall === 'partial' || overall === 'failed',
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
    projectFilesScanSkipped: first.projectFilesScanSkipped === true,
    ...(first.projectFilesBackup !== undefined ? { projectFilesBackup: first.projectFilesBackup } : {}),
    projectFilesFailed: first.projectFilesFailed ?? 0,
    markedInMirror: marked > 0 || alreadyLocalIds.size > 0,
    markedDescendants,
    layers: purge?.layers,
    overall,
    secondaryQueued: purge?.secondaryQueued === true || purge?.layers?.secondary?.status === 'queued',
    jobId: purge?.jobId ?? '',
    alreadyDeleted,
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
    : await collectSessionFiles(ctx, sessionId, cwd, snapshot)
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
    filesScanSkipped: files.skipped === true,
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
    ? await collectSessionFiles(ctx, sessionId, cwd, refreshed)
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
    projectFilesScanSkipped: projectFiles.skipped === true,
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
 * @returns {{ created: Array<{absolute: string, relative: string}>, protected: Array<{absolute: string, relative: string}>, skipped?: boolean }}
 */
async function collectSessionFiles(ctx, sessionId, cwd, snapshot) {
  const logBytes = Number(snapshot?.sizeBytes)
  if (Number.isFinite(logBytes) && logBytes > MAX_FILE_SCAN_LOG_BYTES) {
    console.warn(
      `[session-delete] file-call scan skipped for ${sessionId}: log size ${logBytes} bytes exceeds ${MAX_FILE_SCAN_LOG_BYTES} bytes; ` +
      'full log would be loaded into the host heap',
    )
    return { created: [], protected: [], skipped: true }
  }
  let events
  try {
    events = await readLogEvents(ctx, sessionId, snapshot)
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
async function readLogEvents(ctx, sessionId, snapshot) {
  let metadata = snapshot
  if (metadata === undefined) {
    try {
      metadata = await ctx.sessionPersistence.stat(sessionId)
    } catch {
      // stat недоступен — ниже open/read сами дадут понятную ошибку
    }
  }
  const logBytes = Number(metadata?.sizeBytes)
  if (Number.isFinite(logBytes) && logBytes > MAX_FILE_SCAN_LOG_BYTES) {
    const error = new Error(`log size ${logBytes} bytes exceeds ${MAX_FILE_SCAN_LOG_BYTES} bytes`)
    error.code = 'session-delete/log-too-large'
    throw error
  }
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
 * Удалить созданные сессией файлы проекта навсегда, без резервной копии.
 * Симлинки и пути вне рабочего каталога заранее отфильтрованы collectSessionFiles.
 * Изменённые существующие исходники в список не попадают и не трогаются.
 *
 * @param files - resolved candidates (only files created by the Session).
 * @returns deleted/failed counts.
 */
async function removeProjectFiles(files) {
  const result = { deleted: 0, failed: 0 }
  if (!Array.isArray(files) || files.length === 0) return result
  for (const file of files) {
    try {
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
