/**
 * Host half of `dsh-sync`: проверка окружения, настройки и запуск синхронизации
 * из интерфейса DSH.
 *
 * Плагин работает поверх готового движка из `lib/` (тот же, что у CLI):
 * карточка в настройках читает состояние через `ctx.connection.fetch`,
 * сохраняет параметры в `~/.dsh/dsh-sync.json` и запускает `pull`/`push`.
 * Секреты (GitHub-токен, пароль WebDAV) хранятся в credential store профиля и
 * передаются только в env конкретного дочернего процесса; глобальный
 * process.env host-процесса не мутируется, в файл настроек пароль не пишется.
 */
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLACEHOLDER, WEBDAV_SECRET, WEBDAV_SECONDARY_SECRET, YANDEX_TOKEN_SECRET, hasSecret, readSecret, writeSecret } from './lib/secrets.mjs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { readFile as readFileText } from 'node:fs/promises'

import { CONFIG_FILE, canonicalCwd, configFileBroken, defaultConfig, filterConflictsForBadge, isPullOnlyProject, loadConfig, normalizeAttachmentsRetentionDays, normalizeBlankQuarantineHours, normalizeProjectId, primaryProjectEntry, projectSummaries, saveConfig, validateProjects } from './lib/config.mjs'
import { encodeSegment, isForkHeader, projectKey, samePath } from './lib/format.mjs'
import { collectDiagnostics } from './lib/diagnostics.mjs'
import { HISTORY_FILE, readHistory, localSkipStats, recordRun, removalDetails, subagentStats } from './lib/history.mjs'
import { ALERTS_FILE, compactMetrics, evaluateAlerts, readAlert, readMetrics } from './lib/metrics.mjs'
import { LEDGER_FILE, readLedger, sessionState } from './lib/ledger.mjs'
import { probeYandex } from './lib/yandex.mjs'
import { classifyReserveError, probeWebdav } from './lib/webdav.mjs'
import { sameFolder } from './lib/folder.mjs'
import { backupProgress, uploadProgressPath } from './lib/progress.mjs'
import { apply as applyDeletePlugin } from './delete/index.js'
import { exportSessionArchive, importSessionArchive } from './lib/archive.mjs'
import { matchProjectPath } from './lib/mirror-meta.mjs'
import { listLocalSessions, listMirrorSessionsCached, localSessionDir, remapTo, sessionsOfProject, splitLog } from './lib/store.mjs'
import { decodeFrame, frameSlices } from './lib/frames.mjs'
import { canonicalRestoreId, chooseCanonical, findQuarantineProject, quarantineSupersededCopy, rankCandidates, resolveTombstoneIds, restoredFromOf } from './lib/deletions.mjs'
import {
  GIT_HISTORY_WARNING,
  applyDeleteEverywhere,
  applySecondaryPrune,
  collectDeleteEverywherePlan,
  collectSecondaryPrunePlan,
} from './lib/delete-everywhere.mjs'
import { planPermanentDelete } from './lib/permanent-delete.mjs'
import { deriveSubagentTitles, resolveSessionTitle, resolveTombstoneTitle, titleOfLog } from './lib/titles.mjs'
import { rememberAppliedTitles, titlesToApply } from './lib/session-meta.mjs'
import { projectionCacheFile, projectionIdentityOf, projectionRecordMatchesHeader } from './lib/projection-cache.mjs'
import { acceptLocalVersion, acceptRemoteVersion, collectDuplicateGroups, createForkFromRemote, quarantineDuplicates, quarantineSessionCopies } from './lib/sync.mjs'
import {
  CONFLICTS_FILE,
  CONFLICT_RESOLUTIONS,
  ConflictResolveError,
  conflictsSnapshot,
  ingestPullConflicts,
  markConflictResolved,
  noteConflictError,
  readConflicts,
  syncConflictBadge,
  validateResolutionRequest,
} from './lib/conflicts.mjs'
import {
  BACKOFF_CAP_MS,
  backoffSnapshot,
  emptyBackoff,
  registerBackoffBusy,
  registerBackoffFailure,
  registerBackoffSuccess,
} from './lib/backoff.mjs'
import {
  clearBlankCache,
  inspectBlankLogFile,
  quarantineBlankSessions,
} from './lib/blank.mjs'
import {
  OUTBOX_DROPPED_FILE,
  OUTBOX_FILE,
  OUTBOX_QUARANTINE_FILE,
  OUTBOX_SHUTDOWN_TIMEOUT_MS,
  backendSupports,
  classifyBackendFailure,
  describeOutboxDropped,
  enqueueOutbox,
  flushOutbox,
  outboxLimitFromConfig,
  outboxSummary,
  readOutboxDropped,
  unsupportedBackendMessage,
} from './lib/outbox.mjs'
import { buildSessionGroups, descendantsOf, rootOf } from './lib/session-groups.mjs'
import { pullReplicated, pushReplicated, queueSecondarySync, secondaryConfig } from './lib/replica.mjs'
import {
cancelSecondaryInit,
initializeSecondaryChannel,
probeSecondaryChannel,
readSecondaryInitJob,
readSecondaryInitStatus,
readSecondaryState,
readSecondaryStatus,
resetSecondaryInitialization,
secondaryInitSnapshot,
secondarySignature,
SECONDARY_STATUS_FILE,
writeSecondaryInitJob,
} from './lib/secondary-init.mjs'
import { applyUpdate, checkForUpdate, describeUpdate, updateState } from './lib/update.js'
import { buildLabels, rulePresetLabel } from './lib/labels.mjs'
import {
  LOCAL_ONLY_FILE,
  MODE_LOCAL,
  MODES_FILE,
  applyWorkspaceDefaults,
  existingSessionIds,
  normalizeSessionId,
  readSessionModes,
  sessionBadge,
  sessionModeOf,
  setSessionMode,
  setWorkspaceDefaultMode,
  workspaceDefaultMode,
} from './lib/session-modes.mjs'
import {
  OWNER_RULE_MESSAGE,
  PRESET_NAMES,
  clearSessionRule,
  isoTime,
  mergeRulesFromProfile,
  mergeSessionRules,
  normalizeRuleId,
  protectsFromBlankCleanup,
  readRulesHistory,
  readRulesProfile,
  readSessionRules,
  resolveRulesForSession,
  resolveRulesForSessions,
  ruleFields,
  rulesCounts,
  rulesHistoryPath,
  setSessionRule,
  writeRulesProfile,
} from './lib/session-rules.mjs'
import { autoAssignOwners, firstSeenProjects, migrateOwnerRules, planOwnerRules, releaseLegacyAutoOwners } from './lib/owner-rules.mjs'
import { WORKSPACE_STORE, clearWorkspacePending, planWorkspace, readLocalWorkspaces, readWorkspacePending, restoreWorkspaceSessionIds, snapshotWorkspaceStore, workspaceAttachedSessionIds } from './lib/workspace.mjs'
import { applyWorkspaceGlobals, commitWorkspaceGlobalsPull, matchesProjectPath } from './lib/workspace-globals.mjs'
import { readStartupState, resumeAutoSyncIfRequested, startupBoot, startupComplete, startupFail, startupIsActive, startupEnabledFromConfig, updateStartupState } from './lib/startup.mjs'
import { PANEL_LOCAL_ONLY_NOTICE, applyPendingProfile, clearPendingBrowserSettings, discardProfilePlan, formatScheduleProtection, readJournal, readPendingBrowserSettings, readProfileStatus, refreshProfilePlan, writeBrowserSettings } from './lib/profile.mjs'
import { QUARANTINE_DAYS, TOMBSTONES_FILE, isActiveTombstone, listTombstones, readTombstones, restoreTombstones, writeTombstones } from './lib/tombstones.mjs'
import { applyGc, gcSettings, planGc, readGcStatus } from './lib/gc.mjs'
import {
  cloudCopyPath,
  deleteCloudCopy,
  enforceLocalOnly,
  inspectCloudCopy,
  localOnlyMigrationCandidates,
  localOnlyState,
  makeSessionCloud,
  makeSessionLocal,
} from './lib/cloud-copy.mjs'
import { createRemote } from './lib/remote.mjs'
import { hasChanges, setAuthToken } from './lib/git.mjs'
import { MIRROR_BUSY_CODE, mirrorLockBusy, withMirrorLock } from './lib/mirror-write.mjs'
import { collectOnboarding } from './lib/onboarding.mjs'
import { SNAPSHOT_TTL_MS, createStateSnapshot, fileSignature } from './lib/state-snapshot.mjs'
import { attachRunChild, beginActiveRun, cancelActiveRuns, finishActiveRun, terminateProcessTree } from './lib/active-runs.mjs'
import { STATE_FILE, readAutomationStateSync, writeAutomationState } from './lib/sync-state.mjs'

export const name = 'dsh-sync'
// sessionPersistence даёт список сессий с путями к логам: обходим каталог
// приходится только как запасной вариант.
export const inject = ['connection', 'tools', 'sessionPersistence', 'workspaceRegistry']

const STATE_PATH = '/api/dsh-sync/state'
const METRICS_PATH = '/api/dsh-sync/metrics'
// Центр конфликтов: GET — открытые конфликты и счётчики, POST — разрешение.
const CONFLICTS_PATH = '/api/dsh-sync/conflicts'
const CONFLICTS_RESOLVE_PATH = '/api/dsh-sync/conflicts/resolve'
const CONFIG_PATH = '/api/dsh-sync/config'
  const RUN_PATH = '/api/dsh-sync/run'
  const CANCEL_PATH = '/api/dsh-sync/cancel'
// План «Проверить»: только чтение, ничего не меняет.
const PLAN_PATH = '/api/dsh-sync/plan'
// Подтверждённые удаления: единственный путь удаления из зеркала.
const PRUNE_PATH = '/api/dsh-sync/prune'
// GC: без confirm — план старых бэкапов/карантина, с confirm:true — уборка.
const GC_PATH = '/api/dsh-sync/gc'
const CREATE_REPO_PATH = '/api/dsh-sync/create-repo'
const ARCHIVE_EXPORT_PATH = '/api/dsh-sync/archive/export'
const ARCHIVE_IMPORT_PATH = '/api/dsh-sync/archive/import'
const DIAG_PATH = '/api/dsh-sync/diagnostics'
const SESSIONS_PATH = '/api/dsh-sync/sessions'
const NOTIFICATIONS_PATH = '/api/dsh-sync/notifications'
const ACK_UPDATE_PATH = '/api/dsh-sync/ack-update'
const YANDEX_CHECK_PATH = '/api/dsh-sync/yandex-check'
const SESSION_MODE_PATH = '/api/dsh-sync/session-mode'
// M6: правила сессий. GET — сводка и разбор, POST — правка/снятие правила.
const SESSION_RULES_PATH = '/api/dsh-sync/session-rules'
/** P1-2C: назначение владельцев сессиям (dry-run без confirm, apply с confirm). */
const OWNER_RULES_PATH = '/api/dsh-sync/rules/owners'
// «Проверить правила»: только чтение, ответ — корзины и конфликты.
const SESSION_RULES_VERIFY_PATH = '/api/dsh-sync/session-rules/verify'
// Удаление только облачной копии локальной сессии (локальная остаётся).
const SESSION_CLOUD_COPY_PATH = '/api/dsh-sync/session-cloud-copy'
// «Убрать облачные копии локальных сессий»: миграция режима «локальная навсегда».
const LOCAL_ONLY_MIGRATION_PATH = '/api/dsh-sync/local-only-migration'
const PROFILE_PATH = '/api/dsh-sync/profile'
// «Сначала показать, потом применить»: отдельный маршрут применения плана.
const PROFILE_APPLY_PATH = '/api/dsh-sync/profile/apply'
const BROWSER_SETTINGS_PATH = '/api/dsh-sync/browser-settings'
const TOMBSTONES_PATH = '/api/dsh-sync/tombstones'
const RESTORE_PATH = '/api/dsh-sync/restore'
/** Задача 48: «удалить навсегда» на уровне хранилищ (зеркало/резерв/вложения). */
const DELETE_EVERYWHERE_PATH = '/api/dsh-sync/delete-everywhere'
/** Задача 48 (D6): чистка лишних каталогов резервного канала. */
const SECONDARY_PRUNE_PATH = '/api/dsh-sync/secondary-prune'
// «Найти дубли»: только чтение — группы копий одной сессии и канонические id.
const DUPLICATES_PATH = '/api/dsh-sync/duplicates'
// «Убрать дубли в карантин»: подтверждённое действие, канонические не трогаются.
const DUPLICATES_QUARANTINE_PATH = '/api/dsh-sync/duplicates/quarantine'
// Сверка резервного канала: сравнить локальное с облаком и разрешить выгрузку.
const SECONDARY_INIT_PATH = '/api/dsh-sync/secondary-init'
// Прогресс полной сверки резерва (GET): файлы/байты/текущий файл и состояние.
const SECONDARY_INIT_STATUS_PATH = '/api/dsh-sync/secondary-init/status'
// Отмена полной сверки резерва: скачивание останавливается, `.part` остаётся.
const SECONDARY_INIT_CANCEL_PATH = '/api/dsh-sync/secondary-init/cancel'
// Лёгкая сверка резерва: только PROPFIND корня и profile/manifest.json,
// без скачивания логов (timeout 10–30 с). «Сверить» в карточке резерва.
const SECONDARY_PROBE_PATH = '/api/dsh-sync/secondary-probe'
// M4: онбординг нового устройства — только чтение, без секретов в ответе.
// GET: карточка «Это новое устройство» забирает шаги по кнопке «Проверить».
const ONBOARDING_PATH = '/api/dsh-sync/onboarding'
// P1-4: «Убрать пустые сейчас» — пустые сессии (только заголовок, без названия)
// в карантин. Без confirm возвращает план и просит подтверждение.
const BLANK_QUARANTINE_PATH = '/api/dsh-sync/blank-quarantine'
// Стартовая сверка: плашка прогресса и обязательный перезапуск после обновления логов.
const STARTUP_PATH = '/api/dsh-sync/startup'
// Компактный индикатор контекста активной сессии в доке композера.
const CONTEXT_PATH = '/api/dsh-sync/context'

// --- уведомления -----------------------------------------------------------
// Кольцевой буфер: клиент забирает всё, что появилось после его курсора, и
// показывает всплывающие карточки. Так ошибки и обновления видно без захода
// в карточку плагина.
const NOTICE_LIMIT = 50
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60_000
const notices = []
let noticeSeq = 0
let announcedVersion = null
const noticeDedupe = new Map()

/** Токен GitHub из хранилища DSH (или окружения) — для git и обновлений. */
async function resolveGitHubToken(ctx) {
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

function pushNotice(kind, text) {
  const key = `${kind}:${text}`
  const last = noticeDedupe.get(key) ?? 0
  if (Date.now() - last < 10 * 60_000) return
  noticeDedupe.set(key, Date.now())
  noticeSeq += 1
  notices.push({ id: noticeSeq, at: Date.now(), kind, text })
  if (notices.length > NOTICE_LIMIT) notices.shift()
}
const UPDATE_PATH = '/api/dsh-sync/update'
const UPDATE_APPLY_PATH = '/api/dsh-sync/update/apply'

/** Инструменты возвращают текст: DSH требует явное описание вывода. */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

const LAST_RUN_FILE = 'last-run.json'
const PLUGIN_STATUS_FILE = 'plugin-status.json'
const INSTALLED_VERSION_FILE = 'installed-version.json'
const PENDING_UPDATE_FILE = 'pending-update.json'

// Версия, с которой плагин обновился при этом запуске (для окна «что нового»).
let updatedFromVersion
let packageVersion

/** Состояние фоновой синхронизации (в памяти процесса). */
const automation = {
  enabled: false,
  running: false,
  flushing: false,
  // Машина состояний фоновой синхронизации для /state и панели:
  // idle | running | backoff | error | paused.
  state: 'idle',
  // Экспоненциальный backoff при ошибках pull/push: 60 с → 2 → 5 → 15 мин.
  // Busy lock не ошибка: счётчик и пауза не меняются.
  backoff: emptyBackoff(),
  lastPullAt: 0,
  lastPushAt: 0,
  lastTickAt: 0,
  lastError: '',
  fingerprint: '',
  lastPullOk: true,
  lastPushOk: true,
  timer: null,
  // P1-4: авто-карантин пустых сессий (часовой проход host-части).
  blankRunning: false,
  lastBlankAt: 0,
  lastBlankError: '',
  // P1-2C: автоназначение владельца новым локальным сессиям.
  ownerNoticeShown: false,
  ownerSettled: new Set(),
  ownerAssignedLast: 0,
  // P2-3: снимок последнего сохранённого backoff — чтобы не писать state.json
  // на каждом такте, когда ничего не изменилось.
  persistedSnapshot: '',
  persistPending: false,
  // Восстановлен ли сохранённый backoff из state.json (один раз за процесс).
  stateRestored: false,
}

/** Кеш сетевого опроса зеркала (ls-remote дорогой). */
const REMOTE_PROBE_TTL_MS = 60_000
let remoteProbe = null

/**
 * Применить итог запуска к машине состояний автоматизации.
 *
 * - busy — зеркало держит другой процесс: не ошибка, пауза не растёт;
 * - ok:false — ошибка pull/push: экспоненциальный backoff (60 с → 15 мин);
 * - ok:true — успех: лестница сбрасывается, состояние idle.
 */
function noteAutomationRun(record) {
  if (record === null || record === undefined || typeof record !== 'object') return
  if (record.busy === true) {
    // Занятое зеркало — не ошибка: счётчик и пауза остаются прежними.
    automation.backoff = registerBackoffBusy(automation.backoff, { now: Date.now() })
    if (automation.state === 'running') {
      automation.state = Number(automation.backoff.nextAt ?? 0) > Date.now() ? 'backoff' : 'idle'
    }
    return
  }
  if (record.ok === false) {
    automation.backoff = registerBackoffFailure(automation.backoff, {
      message: typeof record.message === 'string' ? record.message : '',
      now: Date.now(),
    })
    automation.lastError = String(record.message ?? '')
    automation.state = 'backoff'
    return
  }
  automation.backoff = registerBackoffSuccess()
  automation.lastError = ''
  if (!automation.running) automation.state = 'idle'
}

// --- P2-3: персистентный backoff между перезапусками ------------------------

/** Ключ снимка: состояние «running» на диск не сохраняется (это прошлый процесс). */
function automationPersistKey() {
  return JSON.stringify({
    state: automation.state === 'running' ? 'idle' : automation.state,
    backoff: automation.backoff,
    lastError: automation.lastError,
  })
}

/**
 * Восстановить backoff/состояние автоматизации после перезапуска DSH.
 *
 * Пауза после серии ошибок переживает рестарт: иначе DSH, перезапускаемый
 * каждую минуту, «долбил» бы недоступное зеркало без backoff. `running`
 * восстанавливается как `idle` — выполнявшегося процесса уже нет.
 */
export function restoreAutomationState(home = dshHome()) {
  let restored
  try {
    restored = readAutomationStateSync(home)
  } catch {
    return undefined
  }
  if (restored === undefined) return undefined
  automation.backoff = restored.backoff
  automation.lastError = restored.lastError
  automation.state = restored.state
  automation.persistedSnapshot = JSON.stringify({
    state: automation.state,
    backoff: automation.backoff,
    lastError: automation.lastError,
  })
  return restored
}

/**
 * Сохранить state/backoff автоматизации в `dsh-sync/state.json`.
 *
 * Пишем только при изменении снимка (иначе каждый минутный такт писал бы
 * файл), ошибка записи не влияет на саму синхронизацию.
 */
export async function persistAutomationState(home = dshHome()) {
  const key = automationPersistKey()
  if (key === automation.persistedSnapshot) return automation.persistedSnapshot
  if (automation.persistPending) return automation.persistedSnapshot
  automation.persistPending = true
  try {
    const saved = await writeAutomationState(home, {
      state: automation.state === 'running' ? 'idle' : automation.state,
      backoff: automation.backoff,
      lastError: automation.lastError,
    })
    automation.persistedSnapshot = JSON.stringify({
      state: saved.state,
      backoff: saved.backoff,
      lastError: saved.lastError,
    })
  } catch {
    // state.json — вспомогательные данные, сбой записи не отменяет синхронизацию
  } finally {
    automation.persistPending = false
  }
  return automation.persistedSnapshot
}

/**
 * Итог запуска для панели: состояние машины, backoff и центр конфликтов.
 *
 * Детали приёма (`summary.conflictDetails`) переезжают в постоянный inbox
 * `dsh-sync/conflicts.json`. Без конфликтов файл не создаётся; ошибка inbox не
 * отменяет саму синхронизацию.
 */
async function finalizeRunOutcome(home, config, record) {
  noteAutomationRun(record)
  // Backoff/состояние переживают перезапуск: сохраняем после каждого прогона.
  void persistAutomationState(home)
  try {
    const details = Array.isArray(record?.conflictDetails)
      ? record.conflictDetails
      : Array.isArray(record?.pull?.conflictDetails) ? record.pull.conflictDetails : []
    if (details.length > 0) {
      await ingestPullConflicts(home, { conflictDetails: details }, config)
      // Бейдж строки — по открытым конфликтам inbox: разрешённый пользователем
      // конфликт не должен «возвращаться» красной строкой на следующем приёме.
      await syncConflictBadge(home, config)
      invalidateStateSnapshot()
    }
  } catch {
    // центр конфликтов — вспомогательный слой, обмен уже выполнен
  }
  return record
}

/** Состояние фоновой синхронизации для /state: idle/running/backoff/error/paused. */
function automationStateOf(config) {
  const enabled = config?.autoSync?.enabled !== false
  if (!enabled) return { state: 'paused', backoff: backoffSnapshot(automation.backoff) }
  // Пока первый такт не прошёл, state 'idle': конфиг уже прочитан, ошибок нет.
  const state = automation.state === 'paused' ? 'idle' : automation.state
  return { state, backoff: backoffSnapshot(automation.backoff) }
}

/** Снимок центра конфликтов для /state; битый inbox не ломает состояние. */
/** Добавить к конфликтам человеческие названия сессий (как в левой панели). */
async function withConflictTitles(view, home, config) {
  if (view === null || typeof view !== 'object' || !Array.isArray(view.items)) return view
  await Promise.all(view.items.map(async item => {
    try {
      const project = config?.projects?.[item.projectId]
      const resolved = await resolveSessionTitle({
        id: item.id,
        home,
        repoDir: config?.repoDir,
        projectId: item.projectId,
        projectPath: typeof project?.path === 'string' ? project.path : '',
      })
      if (resolved?.titleSource !== 'fallback' && typeof resolved?.title === 'string' && resolved.title !== '') {
        item.title = resolved.title
      }
    } catch {
      // Название — украшение: ошибка чтения не должна ломать центр конфликтов.
    }
  }))
  return view
}

async function readConflictsSnapshot(home, config) {
  const empty = { open: 0, resolved: 0, total: 0, badgeIds: [], items: [] }
  try {
    return await withConflictTitles(conflictsSnapshot(await readConflicts(home), config), home, config)
  } catch {
    return empty
  }
}

/** Известные сторонние плагины синхронизации сессий (проверяются в профиле). */
const KNOWN_SYNC_PLUGINS = [
  'dsh-session-sync',
  '@perrylink/dsh-session-sync',
  'dsh-cloud-sync',
  'dsh-sessions-sync',
]

/** Имена сервисов, через которые сторонний плагин может отдавать API. */
const EXTERNAL_SERVICES = ['session-sync', 'dsh-session-sync', 'sessionSync']

function looksLikeSyncPackage(name) {
  const lower = String(name).toLowerCase()
  if (lower === 'dsh-sync') return false
  if (KNOWN_SYNC_PLUGINS.includes(lower)) return true
  return /(session|sessions)[-_]?sync/.test(lower) && !/^@deepseek-ai\//.test(lower)
}

function looksLikeSyncService(value) {
  return value !== null
    && typeof value === 'object'
    && (typeof value.push === 'function' || typeof value.pull === 'function' || typeof value.sync === 'function')
}

/**
 * Найти установленный сторонний плагин синхронизации.
 *
 * Сначала ищем живой сервис в cordis (тогда синхронизацию можно провести через
 * него), затем — запись в профиле: установлен ли пакет и задан ли у него
 * репозиторий. Код стороннего плагина не вызывается, если он не опубликовал
 * сервис с методами pull/push/sync.
 */
async function discoverExternal(ctx) {
  for (const name of EXTERNAL_SERVICES) {
    let service
    try {
      service = ctx?.get?.(name)
    } catch {
      service = undefined
    }
    if (looksLikeSyncService(service)) {
      return {
        found: true,
        callable: true,
        name,
        source: 'service',
        configured: true,
        methods: ['push', 'pull', 'sync'].filter(method => typeof service[method] === 'function'),
        service,
      }
    }
  }

  const profilesRoot = join(dshHome(), 'profiles')
  let profiles = []
  try {
    profiles = await (await import('node:fs/promises')).readdir(profilesRoot, { withFileTypes: true })
  } catch {
    profiles = []
  }

  for (const entry of profiles) {
    if (!entry.isDirectory()) continue
    const dir = join(profilesRoot, entry.name)
    let manifest
    try {
      manifest = JSON.parse(await readFileText(join(dir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    const dependencies = Object.keys(manifest?.dependencies ?? {})
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
    const installed = [...new Set([...dependencies, ...bundles])]
      .filter(packageName => looksLikeSyncPackage(packageName))

    for (const name of installed) {
      let configured = false
      try {
        const patch = await readFileText(join(dir, 'cordis.patch.yml'), 'utf8')
        const block = patch.split(/\n(?=- insert:)/).find(part => part.includes(name))
        configured = block !== undefined && /\n\s+remote:\s*\S+/.test(block)
      } catch {
        configured = false
      }
      return { found: true, callable: false, name, source: `profile:${entry.name}`, configured, methods: [] }
    }
  }

  return { found: false, callable: false, name: null, source: null, configured: false, methods: [] }
}

/** DSH home: та же папка, что использует CLI. */
function dshHome() {
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '') return process.env.DSH_HOME.trim()
  return join(homedir(), '.dsh')
}

/**
 * Запись в зеркало под единым межпроцессным локом (M9-B).
 *
 * Все писатели зеркала идут через эту обёртку: лок один и тот же, что у
 * дочернего процесса синхронизации (`lib/mirror-write.mjs`). Занятый лок
 * ждём до 30 с, затем возвращаем `{ ok:false, busy:true, code:'mirror/busy',
 * message }` — действие не выполняется, ошибка не бросается.
 */
function mirrorWrite(action, fn, options = {}) {
  return withMirrorLock(dshHome(), action, fn, options)
}

/** Тело ответа «зеркало занято»: маршруты отдают 409 и понятный текст. */
function mirrorBusyBody(result, extra = {}) {
  return {
    ok: false,
    busy: true,
    code: MIRROR_BUSY_CODE,
    ...extra,
    message: result?.message ?? 'зеркало занято другой операцией — повторите через минуту',
  }
}

/**
 * Запуск команды с захватом вывода через временные файлы: так одинаково
 * работает и в обычном процессе, и под ограничениями, где нельзя открыть pipe.
 */
async function runCapture(command, args, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sync-env-'))
  const outPath = join(dir, 'out')
  const errPath = join(dir, 'err')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    const code = await new Promise((resolvePromise) => {
      const child = spawn(command, args, {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...options.env },
        stdio: ['ignore', out.fd, err.fd],
        windowsHide: true,
        shell: false,
      })
      options.onSpawn?.(child)
      const timer = options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            terminateProcessTree(child)
            resolvePromise({ code: -2, message: 'timeout' })
          }, options.timeoutMs)
      child.on('error', (error) => {
        if (timer !== undefined) clearTimeout(timer)
        resolvePromise({ code: -1, message: String(error.message) })
      })
      child.on('close', (exitCode) => {
        if (timer !== undefined) clearTimeout(timer)
        resolvePromise({ code: exitCode })
      })
    })
    const [stdout, stderr] = await Promise.all([readFileText(outPath, 'utf8'), readFileText(errPath, 'utf8')])
    return { code: code.code, stdout, stderr: code.message ?? stderr }
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Проверка окружения: node, git, remote, путь проекта. */
async function checkEnvironment(config) {
  const checks = []
  const nodeMajor = Number(process.versions.node.split('.')[0])
  const nodeMinor = Number(process.versions.node.split('.')[1] ?? 0)
  checks.push({
    id: 'node',
    title: 'Node.js',
    ok: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 15),
    detail: `v${process.versions.node}`,
    hint: 'Нужен Node.js 22.15 или новее. В DSH уже есть встроенный рантайм — обновите приложение.',
  })

  const gitVersion = await runCapture('git', ['--version'])
  const gitOk = gitVersion.code === 0
  checks.push({
    id: 'git',
    title: 'git',
    ok: gitOk,
    detail: gitOk ? gitVersion.stdout.trim().replace(/^git version\s*/, '') : 'не найден',
    hint: 'Установите Git for Windows (git-scm.com) — без него зеркало не обновить.',
  })

  // Путь проверяем у основного (writable) проекта: pullOnly-алиасы смотрят на
  // тот же локальный путь и отдельной проверки не требуют.
  const projectPath = primaryProjectEntry(config)?.[1]?.path
  const projectOk = typeof projectPath === 'string' && projectPath.length > 0 && existsSync(projectPath)
  checks.push({
    id: 'project',
    title: 'Папка проекта',
    ok: projectOk,
    detail: projectPath ?? 'не указана',
    hint: 'Укажите путь к проекту ниже — папка должна существовать.',
  })

  // Для папки облака проверяем саму папку: git и сеть не нужны вовсе.
  if (config?.backend === 'yandex') {
    const token = (config.yandexToken ?? process.env.YANDEX_DISK_TOKEN ?? '').trim()
    checks.push({
      id: 'remote',
      title: 'Яндекс.Диск (API)',
      ok: token.length > 0,
      detail: token.length > 0 ? `папка /${config.yandexPath ?? 'dsh-sync'}` : 'токен не задан',
      hint: 'Вставьте OAuth-токен с доступом к Диску — инструкция в README плагина.',
    })
    return checks
  }

  if (config?.backend === 'webdav') {
    const login = (config.webdavLogin ?? '').trim()
    const pass = (config.webdavPassword ?? '').trim()
    const ready = login !== '' && pass !== ''
    checks.push({
      id: 'remote',
      title: 'Яндекс.Диск (WebDAV)',
      ok: ready,
      detail: ready ? `папка /${config.webdavPath ?? 'dsh-sync'}` : 'не заданы логин или пароль приложения',
      hint: 'Пароль приложения создаётся на id.yandex.ru → Безопасность → Пароли приложений (тип «Файлы»).',
    })
    return checks
  }

  if (config?.backend === 'folder') {
    const folder = config.repoDir ?? ''
    let ok = false
    let detail = 'не задана'
    if (folder !== '') {
      try {
        const info = await stat(folder)
        ok = info.isDirectory()
        detail = ok ? 'папка доступна' : 'это не папка'
      } catch {
        detail = 'папки нет'
      }
    }
    checks.push({
      id: 'remote',
      title: 'Папка облачного диска',
      ok,
      detail,
      hint: 'Укажите папку, которую синхронизирует Яндекс.Диск (обычно C:\\Users\\вы\\YandexDisk\\dsh-sync).',
    })
    return checks
  }

  const remote = config?.remote ?? ''
  if (remote.length > 0 && gitOk) {
    // Сетевой опрос кешируем: карточка перерисовывается часто, а ls-remote
    // занимает секунды.
    const cached = remoteProbe
    const fresh = cached !== null && cached.remote === remote && Date.now() - cached.at < REMOTE_PROBE_TTL_MS
    const reachable = fresh ? cached.ok : (await runCapture('git', ['ls-remote', '--heads', remote])).code === 0
    if (!fresh) remoteProbe = { remote, at: Date.now(), ok: reachable }
    checks.push({
      id: 'remote',
      title: 'Репозиторий зеркала',
      ok: reachable,
      detail: reachable ? 'доступен' : 'нет доступа',
      hint: 'Проверьте адрес и войдите в GitHub один раз в терминале: git ls-remote <адрес>',
    })
  } else {
    checks.push({
      id: 'remote',
      title: 'Репозиторий зеркала',
      ok: false,
      detail: remote.length === 0 ? 'не задан' : 'проверка недоступна без git',
      hint: 'Укажите https-адрес приватного репозитория для сессий.',
    })
  }

  return checks
}

// --- M4: онбординг нового устройства, песочница и секреты -------------------

/**
 * Наличие одного рефа credential store: только «есть/нет».
 * Значение, маска и источник секрета наружу не отдаются ни при каком API.
 */
async function credentialPresence(ctx, id) {
  try {
    const credentials = ctx?.get?.('credentials')
    if (credentials === undefined || credentials === null) return { configured: false }
    if (typeof credentials.describe === 'function') {
      const info = await credentials.describe(id)
      return { configured: info?.configured === true }
    }
    if (typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(id)
      return { configured: typeof hit?.value === 'string' && hit.value.length > 0 }
    }
    return { configured: false }
  } catch {
    return { configured: false }
  }
}

/**
 * Политика песочницы из `ctx.sandboxPolicy` (если сервис есть).
 * Нет сервиса или он не ответил — `{available:false}`: карточка покажет
 * «состояние неизвестно» вместо выдуманного статуса.
 */
function sandboxFacts(ctx) {
  try {
    const policy = ctx?.get?.('sandboxPolicy')
    if (policy === undefined || policy === null) return { available: false }
    const mode = typeof policy.defaultMode === 'string' ? policy.defaultMode : ''
    let resolved
    if (typeof policy.resolve === 'function') {
      try {
        resolved = policy.resolve({})
      } catch {
        resolved = undefined
      }
    }
    const effective = typeof resolved?.mode === 'string' && resolved.mode !== '' ? resolved.mode : mode
    if (effective === '') return { available: false }
    const roots = Array.isArray(resolved?.additionalWritableRoots)
      ? resolved.additionalWritableRoots
      : (Array.isArray(policy.additionalWritableRoots) ? policy.additionalWritableRoots : [])
    return {
      available: true,
      mode: effective,
      workspaceRoot: typeof resolved?.workspaceRoot === 'string'
        ? resolved.workspaceRoot
        : (typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : ''),
      additionalWritableRoots: roots.length,
    }
  } catch {
    return { available: false }
  }
}

/** Есть ли у локальных сессий облачные копии (кандидаты миграции). */
async function localCopyFacts(home, config) {
  try {
    const candidates = await localOnlyMigrationCandidates({ home, config })
    const count = Math.max(0, Number(candidates?.count ?? 0) || 0)
    return { checked: true, count }
  } catch {
    return { checked: false, count: 0 }
  }
}

/**
 * Факты для чистого `collectOnboarding`: версии, рефы, профиль, синхронизация,
 * рабочее пространство и песочница. Секреты читаются только как «есть/нет».
 */
async function onboardingFactsOf(ctx, options = {}) {
  const home = options.home ?? dshHome()
  // Секреты — из хранилища: иначе шаги «WebDAV/Яндекс.Диск» и проверка
  // доступности врут на устройстве, где пароль уже сохранён в сейфе.
  const config = options.config ?? await applySecret(ctx, await loadConfig(home))
  const checks = Array.isArray(options.checks) ? options.checks : await checkEnvironment(config)
  const node = checks.find(check => check.id === 'node')
  const git = checks.find(check => check.id === 'git')
  const remote = checks.find(check => check.id === 'remote')
  const [GITHUB_TOKEN, DEEPSEEK_API_KEY, DSH_SYNC_WEBDAV_PASSWORD, DSH_VAULT_PASSPHRASE] = await Promise.all([
    credentialPresence(ctx, 'GITHUB_TOKEN'),
    credentialPresence(ctx, 'DEEPSEEK_API_KEY'),
    credentialPresence(ctx, 'DSH_SYNC_WEBDAV_PASSWORD'),
    credentialPresence(ctx, 'DSH_VAULT_PASSPHRASE'),
  ])
  let profileStatusValue = options.profileStatus
  if (profileStatusValue === undefined || profileStatusValue === null) {
    try {
      profileStatusValue = await profileStatus(ctx)
    } catch {
      profileStatusValue = { profile: { available: false }, workspace: {} }
    }
  }
  const localCopies = options.localCopies ?? await localCopyFacts(home, config)
  const workspace = options.workspace ?? profileStatusValue?.workspace ?? {}
  // «Настроено» — по выбранному бэкенду: для git это адрес репозитория, а не
  // локальная папка зеркала по умолчанию (иначе новый компьютер сразу получал
  // бы «репозиторий недоступен» вместо честного «ещё не настроено»).
  const backend = config?.backend ?? 'git'
  const remoteAddress = typeof config?.remote === 'string' ? config.remote.trim() : ''
  const repoDirValue = typeof config?.repoDir === 'string' ? config.repoDir.trim() : ''
  const webdavLogin = typeof config?.webdavLogin === 'string' ? config.webdavLogin.trim() : ''
  const yandexToken = typeof config?.yandexToken === 'string' ? config.yandexToken.trim() : ''
  // Токен может лежать в сейфе — тогда в файле его нет; считаем «задан» по флагу.
  const yandexTokenReady = yandexToken !== '' || config?.yandexTokenStored === true
  const configured = backend === 'git'
    ? remoteAddress !== ''
    : backend === 'folder'
      ? repoDirValue !== ''
      : backend === 'webdav'
        ? webdavLogin !== ''
        : backend === 'yandex'
          ? yandexTokenReady
          : remoteAddress !== '' || repoDirValue !== ''
  return {
    tools: {
      node: { ok: node?.ok === true, version: node?.detail ?? '' },
      git: { ok: git?.ok === true, version: git?.detail ?? '' },
    },
    dshVersion: await hostDshVersion(),
    refs: { GITHUB_TOKEN, DEEPSEEK_API_KEY, DSH_SYNC_WEBDAV_PASSWORD, DSH_VAULT_PASSPHRASE },
    profile: profileStatusValue?.profile ?? { available: false, conflictCount: 0 },
    sync: {
      backend,
      remote: remoteAddress,
      repoDir: repoDirValue,
      configured,
      reachable: remote?.ok === true,
    },
    localCopies,
    workspace: {
      enabled: config?.workspace?.enabled !== false,
      matched: Number(workspace?.matched ?? 0) || 0,
      localWorkspaces: Number(workspace?.localWorkspaces ?? 0) || 0,
      hints: Array.isArray(workspace?.hints) ? workspace.hints : [],
      pending: Number(workspace?.pending ?? 0) || 0,
    },
    sandbox: sandboxFacts(ctx),
  }
}

/** Полный отчёт онбординга: его отдаёт GET /api/dsh-sync/onboarding. */
async function onboardingReport(ctx, options = {}) {
  return collectOnboarding(await onboardingFactsOf(ctx, options))
}

// --- группы «родитель + субагенты»: счётчики и отчёт -------------------------

/** Русская форма «вместе с N субагентами»: 1 субагентом, 2 субагентами, 11 субагентами, 21 субагентом. */
export function subagentsPhrase(count) {
  const value = Math.abs(Number(count) || 0)
  const tail = value % 100
  const last = value % 10
  if (tail >= 11 && tail <= 14) return `${value} субагентами`
  if (last === 1) return `${value} субагентом`
  return `${value} субагентами`
}

/**
 * Сводка групп по списку сессий: `[{ id, parentSession }]`.
 *
 * `groups` — сколько семей «родитель + дети» (одиночные сессии не считаются),
 * `subagents` — сессии с родителем, `orphans` — субагенты, чьего родителя в
 * списке нет. Возвращает готовую строку отчёта «групп: N, субагентов: M,
 * сирот: K» для журнала и панели.
 */
export function computeSessionGroupStats(entries = []) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter(entry => entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== '')
    .map(entry => ({
      id: entry.id,
      parentSession: typeof entry.parentSession === 'string' ? entry.parentSession.trim() : '',
    }))
  const ids = new Set(list.map(entry => entry.id))
  const groups = buildSessionGroups(list.map(entry => ({
    id: entry.id,
    header: entry.parentSession === '' ? undefined : { id: entry.id, parentSession: entry.parentSession },
  })))
  const subagents = list.filter(entry => entry.parentSession !== '').length
  const roots = new Set()
  let groupsWithChildren = 0
  for (const entry of list) {
    if (roots.has(entry.id)) continue
    const rawRoot = rootOf(groups.parentById, entry.id)
    const root = ids.has(rawRoot) ? rawRoot : entry.id
    if (roots.has(root)) continue
    roots.add(root)
    if ((groups.childrenByParent.get(root) ?? []).length > 0) groupsWithChildren += 1
  }
  let orphans = 0
  for (const parent of groups.parentById.values()) if (!ids.has(parent)) orphans += 1
  return {
    sessions: list.length,
    groups: groupsWithChildren,
    subagents,
    orphans,
    groupLine: `групп: ${groupsWithChildren}, субагентов: ${subagents}, сирот: ${orphans}`,
  }
}

/**
 * Дописать в запись журнала строку групп и счётчики.
 * Строка добавляется один раз: повторный запуск в дочернем процессе её уже мог
 * поставить, второй раз сообщение не дублируем.
 */
export function decorateSessionGroupReport(record, entries = []) {
  if (record === null || typeof record !== 'object') return record
  const stats = computeSessionGroupStats(entries)
  // Записи об ошибке строку не получают: там важна причина, а не состав групп.
  if (record.ok === false) {
    record.groupsCount = stats.groups
    record.orphanCount = stats.orphans
    return record
  }
  record.groupsCount = stats.groups
  record.orphanCount = stats.orphans
  record.groupLine = stats.groupLine
  const message = typeof record.message === 'string' ? record.message : ''
  if (!message.includes('групп:')) record.message = message === '' ? stats.groupLine : `${message}; ${stats.groupLine}`
  return record
}

/**
 * Дописать в отчёт удаления «вместе с N субагентами»: родитель уходит в
 * карантин не один, причина у детей — `children`.
 */
export function decoratePruneChildren(record) {
  if (record === null || typeof record !== 'object') return record
  const children = Number(record.childrenQuarantined
    ?? record.prune?.childrenQuarantined
    ?? 0) || 0
  record.childrenQuarantined = children
  if (children <= 0) return record
  const message = typeof record.message === 'string' ? record.message : ''
  if (!message.includes('вместе с')) {
    record.message = `${message}${message === '' ? '' : '; '}удалено в карантин вместе с ${subagentsPhrase(children)}`
  }
  return record
}

/** Список локальных сессий `{ id, parentSession }` для сводки по группам. */
async function localGroupEntries(ctx, home, config) {
  const byId = new Map()
  for (const entry of Object.values(config?.projects ?? {})) {
    const projectPath = typeof entry?.path === 'string' ? entry.path : ''
    if (projectPath === '') continue
    try {
      const located = await localSessionsFor(ctx, home, projectPath)
      for (const session of located.sessions) {
        if (typeof session.id !== 'string' || session.id === '' || byId.has(session.id)) continue
        byId.set(session.id, {
          id: session.id,
          parentSession: typeof session.parent === 'string' ? session.parent : '',
        })
      }
    } catch {
      // сводка по группам вспомогательная: один проект не должен ломать отчёт
    }
  }
  return [...byId.values()]
}

/** `children` из описания сессии в зеркале: чего не хватает локально. */
async function mirrorSessionChildren({ repoDir, projectId, sessionId }) {
  if (typeof repoDir !== 'string' || repoDir === '' || projectId === '' || sessionId === '') return []
  try {
    const raw = await readFile(join(cloudCopyPath(repoDir, projectId, sessionId), 'session.json'), 'utf8')
    const data = JSON.parse(raw)
    return Array.isArray(data?.children)
      ? data.children.filter(id => typeof id === 'string' && id !== '')
      : []
  } catch {
    return []
  }
}

/**
 * Группа удалённых сессий по меткам: корень вверх по `parent`, затем все активные
 * потомки вниз. Нужна, чтобы восстановление по id ребёнка возвращало всю семью.
 * `expired`/`restored`/`superseded` в группу не входят: их вернуть нельзя.
 */
export function tombstoneGroup({ tombstones, id } = {}) {
  const entries = tombstones?.sessions ?? {}
  const byCanonical = new Map()
  for (const [storedId, entry] of Object.entries(entries)) {
    const key = normalizeSessionId(storedId)
    if (key !== '') byCanonical.set(key, { storedId, entry })
  }
  const active = key => byCanonical.has(key) && isActiveTombstone(byCanonical.get(key).entry)
  const parentOf = key => {
    const entry = byCanonical.get(key)?.entry
    if (entry === null || typeof entry !== 'object') return ''
    return typeof entry.parent === 'string' ? normalizeSessionId(entry.parent.trim()) : ''
  }
  const requested = normalizeSessionId(typeof id === 'string' ? id : '')
  if (requested === '') return { requested: '', root: '', ids: [], children: 0, size: 0 }
  // Вверх до активного корня: ребёнок без родителя остаётся собственным корнем.
  let root = requested
  const seen = new Set([requested])
  for (let depth = 0; depth < 32; depth++) {
    const parent = parentOf(root)
    if (parent === '' || seen.has(parent) || !active(parent)) break
    seen.add(parent)
    root = parent
  }
  if (!active(root)) root = requested
  // Вниз: все активные потомки корня.
  const ids = [root]
  const queue = [root]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const [key] of byCanonical) {
      if (ids.includes(key) || !active(key) || parentOf(key) !== current) continue
      ids.push(key)
      queue.push(key)
    }
  }
  return {
    requested,
    root,
    ids,
    children: Math.max(0, ids.length - 1),
    size: ids.length,
  }
}

/**
 * Человеческий совет к ошибке лёгкой сверки резерва: что именно сделать.
 *
 * Коды и тексты приходят от бэкенда (`reserve/unauthorized`, `reserve/timeout`,
 * `reserve/unsupported`) или из сетевого исключения (401/403, TLS). Панель
 * показывает не «HTTP 403», а действие: проверить пароль приложения, повторить
 * позже, включить полную сверку.
 */
export function reserveHint(result) {
  const code = String(result?.code ?? '')
  const message = String(result?.message ?? '')
  const both = `${code} ${message}`
  if (/secondary\/not-configured/.test(code)) {
    return 'Резерв не включён: выберите режим в карточке «Резервный канал» и нажмите «Сохранить».'
  }
  if (/reserve\/unsupported/.test(code) || result?.skipped === true) {
    return 'Этот канал не умеет лёгкую сверку (только PROPFIND и манифест). Нажмите «Синхронизировать резерв» — она выполнит полную сверку с загрузкой.'
  }
  if (/reserve\/unauthorized|\b401\b|\b403\b|не принял логин|пароль приложения/i.test(both)) {
    return 'Логин или пароль приложения не принят (401/403). Проверьте логин Яндекс.Диска и пароль приложения «Файлы», затем сохраните настройки и повторите «Сверить».'
  }
  if (/reserve\/timeout|Timeout|уложилась|истекло/i.test(both)) {
    return 'Облако не ответило за отведённое время (10–30 с). Проверьте интернет и повторите «Сверить»; для крупного облака используйте «Синхронизировать резерв».'
  }
  if (/TLS|SSL|certificate|schannel|EPROTO|сертификат/i.test(both)) {
    return 'Соединение TLS не установлено: проверьте системные сертификаты и время на компьютере, затем повторите «Сверить».'
  }
  if (result?.ok === true) return ''
  return 'Сверка резерва не удалась: проверьте путь/логин резерва и повторите. Полная сверка — кнопка «Синхронизировать резерв».'
}

/** Текущее состояние: окружение, настройки, счётчики и последний запуск. */
async function readState(ctx) {
  const home = dshHome()
  let config
  try {
    // Секреты подставляем до проверки окружения: иначе статус WebDAV/Яндекс.Диска
    // врал бы «не задан пароль», хотя он лежит в хранилище секретов.
    config = await applySecret(ctx, await loadConfig(home))
  } catch (error) {
    return {
      ok: false,
      message: `Не удалось прочитать конфигурацию: ${error instanceof Error ? error.message : String(error)}`,
      checks: [],
      config: null,
      status: null,
      // Словари подписей отдаём и при ошибке конфигурации: клиенту нужны
      // подписи для уже загруженных данных (удалённые, значки).
      labels: buildLabels(),
    }
  }

  // Карточка «Хранилище» показывает основной (writable) проект: pullOnly-алиасы
  // смотрят на тот же локальный путь и в полях формы не дублируются.
  const [projectId, project] = primaryProjectEntry(config) ?? [undefined, undefined]
  const projects = projectSummaries(config)
  const checks = await checkEnvironment(config)

  let local = 0
  let mirror = 0
  let onlyLocal = 0
  let onlyMirror = 0
  let subagents = 0
  let subagentsAvailable = 0
  let scanned = 0
  let scanError = ''
  const cwds = new Set()

  const located = await localSessionsFor(ctx, home, project?.path ?? '')
  scanned = located.total
  scanError = located.error
  for (const session of located.sessions) cwds.add(session.cwd)
  // P1-4: пустые сессии (только заголовок) не считаем «ждут отправки»: push их
  // не отправляет, а через blankQuarantineHours часов локальная копия уходит в
  // карантин. Отдельный счётчик для строки статуса.
  const blankIds = []
  for (const session of located.sessions) {
    if (typeof session.path !== 'string' || session.path === '') continue
    try {
      const inspected = await inspectBlankLogFile(session.path)
      if (inspected.blank) blankIds.push(session.id)
    } catch {
      // нечитаемый лог не считаем пустым
    }
  }
  const blankSet = new Set(blankIds)
  const blankHours = normalizeBlankQuarantineHours(config.blankQuarantineHours)
  // Объявленные «локальными навсегда» сессии push не отправляет. Они не
  // должны попадать в счётчик «ждут отправки»: иначе панель обещает отправку,
  // которой по объявлению не будет.
  const declaredLocalIds = new Set(
    (await localOnlyState({ home, config }).catch(() => ({ ids: [] }))).ids.map(normalizeSessionId),
  )
  // Группы «родитель + субагенты» — по заголовкам локальных сессий, без чтения
  // логов: этого достаточно для счётчиков в шапке карточки.
  const groupStats = computeSessionGroupStats(located.sessions.map(session => ({
    id: session.id,
    parentSession: typeof session.parent === 'string' ? session.parent : '',
  })))

  try {
    const mine = located.sessions
    local = mine.length
    if (projectId && existsSync(config.repoDir)) {
      // Метаданные зеркала без чтения логов целиком: заголовки берутся из
      // кэша стора по path+mtime+size (lib/store.mjs).
      const mirrored = await listMirrorSessionsCached(config.repoDir, projectId)
      mirror = mirrored.length
      const localIds = new Set(mine.map(session => session.id))
      const mirrorIds = new Set(mirrored.map(session => session.id))
      onlyLocal = mine.filter(session => !mirrorIds.has(session.id)
        && !blankSet.has(session.id)
        && !declaredLocalIds.has(normalizeSessionId(session.id))).length
      onlyMirror = mirrored.filter(session => !localIds.has(session.id)).length
      // Субагенты: сессии с родителем в заголовке. «Доступны» — те, что уже
      // лежат локально. Заголовок уже разобран при чтении списка — байты лога
      // для этого не нужны.
      subagents = 0
      subagentsAvailable = 0
      for (const item of mirrored) {
        const parent = item.header?.parentSession
        if (typeof parent === 'string' && parent !== '') {
          subagents += 1
          if (localIds.has(item.id)) subagentsAvailable += 1
        }
      }
    }
  } catch {
    // счётчики — вспомогательная информация, карточка работает и без них
  }

  let lastRun = null
  try {
    lastRun = JSON.parse(await readFile(join(home, 'dsh-sync', LAST_RUN_FILE), 'utf8'))
  } catch {
    lastRun = null
  }
  const history = await readHistory(home, 5)

  // Наблюдаемость: компактная строка метрик за 24 ч и актуальный алерт.
  // Только чтение: alerts.json пишет host после прогона (evaluateAlerts).
  let metrics = null
  try {
    const collected = await readMetrics(home)
    metrics = compactMetrics(collected, { config, alert: await readAlert(home) })
  } catch {
    // метрики — вспомогательные данные: без них карточка работает
    metrics = null
  }
  // GC: сколько старых бэкапов и карантина можно убрать. Только чтение:
  // ничего не удаляется, манифест не пишется — это делает /api/dsh-sync/gc
  // по подтверждению или CLI `dsh-sync gc --apply`.
  let gc = null
  try {
    const settings = gcSettings(config)
    gc = await readGcStatus({ home, ...settings })
  } catch {
    // уборка — вспомогательная информация: карточка работает и без неё
    gc = null
  }

  const external = await discoverExternal(ctx)
  // Итог пишем в журнал: при сбое видно, что и когда запускалось.
  const preferExternal = config.useExternal !== false
  const mode = external.found && external.callable && preferExternal ? 'external' : 'builtin'

  const pendingUpdate = await readPendingUpdate()
  const backup = await readBackupProgress(config)
  const backupStatus = await readSecondaryStatus(home)
  const secondaryState = await readSecondaryState(home)
  // Живой прогресс полной сверки резерва: пока она идёт, карточка показывает
  // полосу «N из M файлов, X из Y МБ, сейчас: файл» и кнопку «Отменить».
  const secondaryActive = secondaryInitSnapshot()
  // H6: очередь невыполненных операций — счётчик «в очереди: N» для панели.
  // Аудит 23, п.8: лимит из конфига, история вытеснений и карантин битого файла.
  const outbox = await outboxSummary(home, { limit: outboxLimitFromConfig(config) })
  const outboxDropped = outbox.dropped === null
    ? null
    : { count: outbox.dropped.count, kinds: outbox.dropped.kinds, at: outbox.dropped.at }
  if (outboxDropped !== null) {
    // Свежее вытеснение показываем тостом; статус отдаёт поле в любом случае.
    const age = Date.now() - Date.parse(outboxDropped.at)
    if (!Number.isFinite(age) || age < 10 * 60_000) pushNotice('error', describeOutboxDropped(outboxDropped))
    if (lastRun !== null && typeof lastRun === 'object' && lastRun.outboxDropped === undefined) {
      lastRun.outboxDropped = outboxDropped
    }
  }
  if (outbox.warning !== undefined) pushNotice('error', outbox.warning.message)
  if (outbox.quarantine !== undefined) {
    pushNotice('error', 'Очередь повторов была повреждена: файл убран в карантин, очередь пуста. Проверьте папку dsh-sync вручную.')
  }
  const currentFingerprint = await computeFingerprint(ctx)
  const pending = automation.fingerprint !== '' && currentFingerprint !== '' && currentFingerprint !== automation.fingerprint

  // Подсказка для папки облака: ищем установленный клиент Яндекс.Диска.
  const suggestedFolder = (() => {
    const names = ['YandexDisk', 'Яндекс.Диск', 'Yandex.Disk', 'OneDrive']
    for (const name of names) {
      const candidate = join(homedir(), name)
      if (existsSync(candidate)) return join(candidate, 'dsh-sync')
    }
    return ''
  })()
  // Резерв по умолчанию — отдельная папка рядом с основным зеркалом облака.
  const suggestedSecondaryFolder = (() => {
    if (suggestedFolder === '') return ''
    const parent = suggestedFolder.replace(/[\\/]dsh-sync$/, '')
    return parent === suggestedFolder ? '' : join(parent, 'dsh-sync-backup')
  })()

  // Диагностика расхождения счётчиков: если локальных сессий не видно, а в
  // зеркале они есть, сохраняем, что именно просканировано.
  if (local === 0 && mirror > 0) {
    void writeStatus({ debug: { home, sessionsScanned: scanned, cwds: [...cwds], projectPath: project?.path ?? '' } })
  }

  // Профильный слой и рабочие пространства: краткая сводка для панели.
  let profile = null
  let workspace = null
  try {
    profile = await profileStatus(ctx)
    workspace = profile.workspace
  } catch (error) {
    profile = { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  // M4: сводка онбординга для чипа в шапке карточки «Сессии и режим».
  // Полные шаги отдаёт отдельный маршрут — здесь только счётчики без секретов.
  let onboarding = null
  try {
    const report = await onboardingReport(ctx, { home, config, checks, profileStatus: profile })
    onboarding = {
      ready: report.ready,
      warn: report.warn,
      fail: report.fail,
      todo: report.todo,
      count: report.count,
    }
  } catch {
    onboarding = null
  }
  let modes = { local: 0, cloud: 0 }
  try {
    // Новые сессии получают умолчание своего рабочего пространства и здесь:
    // иначе сводка «локальных/облачных» отставала бы от списка сессий.
    const sessionModes = (await applyWorkspaceDefaults(home)).modes
    // Явные записи теперь бывают и 'cloud': локальными считаем только 'local'.
    const localModes = Object.values(sessionModes.sessions).filter(mode => mode === MODE_LOCAL).length
    modes = { local: localModes, cloud: Math.max(0, local - localModes) }
  } catch {
    // режимы — вспомогательные данные
  }

  return {
    ok: true,
    deviceId: config.deviceId,
    // Аудит 23, п.9: единый контракт «коды → подписи». Клиент не держит своих
    // реестров и рисует эти подписи; смена словаря здесь видна без релиза
    // клиента. Поле аддитивное — старые клиенты его просто игнорируют.
    labels: buildLabels(),
    mode,
    preferExternal,
    external: {
      found: external.found,
      callable: external.callable,
      name: external.name,
      source: external.source,
      configured: external.configured,
      methods: external.methods,
    },
    config: {
      remote: config.remote ?? '',
      backend: config.backend ?? 'git',
      branch: config.branch ?? 'main',
      repoDir: config.repoDir,
      attachments: config.attachments === true,
      // Срок хранения вложений в облаке: 0 — не хранить (только локально),
      // максимум 3650 дней. Значение нормализуется на чтении и записи.
      attachmentsRetentionDays: normalizeAttachmentsRetentionDays(config.attachmentsRetentionDays),
      // P1-4: через сколько часов пустые сессии уходят в авто-карантин.
      // 0 — авто-карантин выключен; push/pull пустые всё равно пропускают.
      blankQuarantineHours: normalizeBlankQuarantineHours(config.blankQuarantineHours),
      useExternal: config.useExternal !== false,
      // Автоочистка зеркала: по умолчанию выключена, удаления — только по
      // подтверждённой кнопке «Применить удаления».
      sync: { autoPrune: config.sync?.autoPrune === true },
      // GC: сроки уборки бэкапов и карантина (0 — не трогать; enabled:false —
      // уборка выключена). Отдаётся панели для строки «Убрать старые бэкапы».
      gc: gcSettings(config),
      profile: config.profile ?? { enabled: true },
      workspace: config.workspace ?? { enabled: true },
      projectId: projectId ?? '',
      projectPath: project?.path ?? '',
      // P0-3: основной проект пишется этим устройством (pullOnly: false), а
      // список проектов показывает пометку «только приём» для алиасов.
      pullOnly: isPullOnlyProject(project),
      projects,
      // A4: уведомления об ошибках синхронизации через общий канал dsh-notify.
      // Клиент шлёт записанный алерт в /api/dsh-notify/push, если notify !== false;
      // enabled=false выключает и алерты, и уведомления (алерта в снимке нет).
      alerts: {
        enabled: config.alerts?.enabled !== false,
        notify: config.alerts?.notify !== false,
      },
      // Резерв без секретов: пароль приложения в браузер не отдаём.
      secondary: config.secondary === undefined || config.secondary === null
        ? undefined
        : {
            backend: config.secondary.backend ?? 'none',
            folderDir: config.secondary.folderDir ?? '',
            webdavLogin: config.secondary.webdavLogin ?? '',
            webdavPath: config.secondary.webdavPath ?? '',
            remote: config.secondary.remote ?? '',
            passwordStored: config.secondary.passwordStored === true || config.secondary.webdavPassword !== undefined,
          },
      // Несекретные поля облачных бэкендов: по ним карточка восстанавливает
      // форму после перезагрузки. Секреты — только флагами «есть/нет»:
      // в браузер не отдаются ни пароль WebDAV, ни OAuth-токен.
      webdavLogin: config.webdavLogin ?? '',
      webdavPath: config.webdavPath ?? 'dsh-sync',
      webdavPasswordStored: config.webdavPassword !== undefined || config.webdavPasswordStored === true || await hasSecret(ctx),
      yandexPath: config.yandexPath ?? 'dsh-sync',
      yandexTokenStored: config.yandexTokenStored === true || (typeof config.yandexToken === 'string' && config.yandexToken !== ''),
    },
    checks,
    ready: checks.every(check => check.ok),
    // Группы «родитель + субагенты»: счётчики для шапки карточки и строки отчёта.
    status: {
      local,
      mirror,
      onlyLocal,
      onlyMirror,
      subagents,
      subagentsAvailable,
      groups: groupStats.groups,
      orphans: groupStats.orphans,
      groupLine: groupStats.groupLine,
      // P1-4: пустые сессии основного проекта, часы авто-карантина и id.
      blank: { count: blankIds.length, ids: blankIds.slice(0, 100), hours: blankHours },
    },
    modes,
    profile,
    workspace,
    // M4: чип «Это новое устройство? N шагов» и статусы в карточке онбординга.
    onboarding,
    suggestedFolder,
    version: packageVersion,
    updatedFrom: pendingUpdate !== undefined && pendingUpdate !== null && pendingUpdate.to === packageVersion ? pendingUpdate.from : updatedFromVersion,
    backup,
    backupStatus,
    // Очередь операций: count — «в очереди: N», pending — последние ошибки.
    // Поле dropped — последнее вытеснение {count, kinds, at} (аддитивное поле
    // внутри существующего outbox; набор ключей ответа /state прежний).
    outbox,
    outboxCount: outbox.count,
    suggestedSecondaryFolder,
    // Резервный канал: выбранный бэкенд, статус сверки и последней выгрузки.
    secondary: {
      enabled: config?.secondary !== undefined && config?.secondary !== null && config?.secondary.enabled !== false,
      backend: config?.secondary?.backend ?? 'none',
      folderDir: config?.secondary?.folderDir ?? '',
      webdavPath: config?.secondary?.webdavPath ?? '',
      recommended: 'folder',
      initialized: secondaryState?.initialized === true,
      compare: secondaryState?.plan ?? null,
      initializedAt: secondaryState?.at,
      // Файлы и байты, скачанные в кеш резерва при сверке (итог операции).
      files: secondaryState?.files ?? 0,
      bytes: secondaryState?.bytes ?? 0,
      pulled: secondaryState?.pulled ?? null,
      lastPushAt: secondaryState?.lastPushAt ?? null,
      lastPushOk: secondaryState?.lastPushOk,
      lastPushUploaded: secondaryState?.lastPushUploaded ?? 0,
      lastPushMessage: secondaryState?.lastPushMessage ?? '',
      status: backupStatus,
      // Живой прогресс полной сверки (в памяти): running, progress, отмена.
      init: {
        running: secondaryActive.running === true,
        cancelRequested: secondaryActive.cancelRequested === true,
        startedAt: secondaryActive.startedAt,
        progress: secondaryActive.progress ?? null,
      },
    },
    // Тип резервного хранилища без секретов: по нему карточка подписывает полосу.
    secondaryBackend: config?.secondary?.backend ?? 'none',
    // Пароль в настройках не хранится: карточка показывает только факт.
    secondaryPasswordStored: await hasSecret(ctx),
    pending,
    history,
    // P2: агрегированные метрики за 24 ч (ok/ошибки/среднее/конфликты/алерт).
    // Поле аддитивное: старые клиенты его не знают и просто не показывают.
    metrics,
    // P2-GC: сводка уборки старых бэкапов/карантина (только чтение).
    // {candidates, files, bytes, oldest, enabled, backupDays, quarantineDays,
    //  groups:{backups,deleted}}; поле аддитивное.
    gc,
    automation: {
      enabled: automation.enabled,
      running: automation.running,
      // Машина состояний: idle | running | backoff | error | paused.
      // `backoff` — пауза перед повтором после ошибки (`retryInMs` для панели).
      ...automationStateOf(config),
      lastPullAt: automation.lastPullAt === 0 ? null : new Date(automation.lastPullAt).toISOString(),
      lastPushAt: automation.lastPushAt === 0 ? null : new Date(automation.lastPushAt).toISOString(),
      lastError: automation.lastError,
      // P1-4: когда последний раз проходил авто-карантин пустых сессий.
      lastBlankAt: automation.lastBlankAt === 0 ? null : new Date(automation.lastBlankAt).toISOString(),
      lastBlankError: automation.lastBlankError,
      settings: config.autoSync ?? {},
    },
    // Центр конфликтов: открытые записи inbox, счётчики и id для бейджа.
    // Файла нет — пустой снимок; конфликт в pullOnly-проекте виден в списке,
    // но в badgeIds не попадает (строка не краснеет).
    conflicts: await readConflictsSnapshot(home, config),
    debug: { home, sessionsScanned: scanned, cwds: [...cwds], projectPath: project?.path ?? '', scanError, source: located.source },
    lastRun,
  }
}

/**
 * Сессии проекта так, как их видит сам DSH: через `sessionPersistence`, который
 * отдаёт и заголовок, и путь к логу. Обход каталога — запасной путь: в
 * host-процессе `readdir` может быть недоступен, а чтение известного файла — нет.
 */
async function localSessionsFor(ctx, home, projectPath) {
  const persistence = ctx?.get?.('sessionPersistence')
  if (persistence !== undefined && persistence !== null && typeof persistence.list === 'function') {
    try {
      const snapshots = await persistence.list()
      const sessions = []
      let total = 0
      for (const snapshot of snapshots ?? []) {
        const header = snapshot?.header
        const path = snapshot?.location?.path
        if (header === null || header === undefined || typeof header.id !== 'string' || typeof header.cwd !== 'string') continue
        total += 1
        if (typeof path !== 'string') continue
        if (projectPath === '' || !samePath(header.cwd, projectPath)) continue
        sessions.push({
          id: header.id,
          cwd: header.cwd,
          path,
          parent: header.parentSession ?? '',
          // R3: форк из заголовка лога (`isSeeded` или историческая ссылка на
          // родителя без origin субагента) — панель показывает бейдж «форк».
          isFork: isForkHeader(header),
          // Заголовок сессии может прийти от презентационного слоя DSH; если
          // его нет, панель покажет короткий идентификатор.
          title: typeof snapshot.title === 'string'
            ? snapshot.title
            : typeof snapshot.displayTitle === 'string'
              ? snapshot.displayTitle
              : '',
        })
      }
      return { sessions, total, source: 'persistence', error: '' }
    } catch (error) {
      // падаем в следующий источник
    }
  }

  // Второй источник: реестр workspace — он знает id сессий каждого проекта,
  // а путь к логу вычисляется из id без чтения каталога.
  const registry = ctx?.get?.('workspaceRegistry')
  if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
    try {
      const sessions = []
      for (const workspace of registry.list() ?? []) {
        const workspacePath = workspace?.path ?? workspace?.record?.path
        if (typeof workspacePath !== 'string' || (projectPath !== '' && !samePath(workspacePath, projectPath))) continue
        for (const id of workspace?.sessionIds ?? []) {
          if (typeof id !== 'string') continue
          sessions.push({
            id,
            cwd: workspacePath,
            path: join(home, 'sessions', projectKey(workspacePath), encodeSegment(id), 'session.v4.jsonl.zstd'),
          })
        }
      }
      if (sessions.length > 0) return { sessions, total: sessions.length, source: 'registry', error: '' }
    } catch {
      // падаем в файловый обход
    }
  }

  {
    const fsSessions = await listLocalSessions(home).catch(() => [])
    return {
      sessions: projectPath === '' ? fsSessions : sessionsOfProject(fsSessions, projectPath),
      total: fsSessions.length,
      source: 'fs',
      error: '',
    }
  }
}

/** Понятная ошибка, если хранилище секретов DSH недоступно (plaintext не пишем). */
const SECRET_STORE_REQUIRED = 'Хранилище секретов DSH недоступно: пароль WebDAV нельзя сохранить открытым текстом в dsh-sync.json. Включите сейф/credential store DSH (Settings → Plugins) и сохраните настройки снова.'
const YANDEX_SECRET_STORE_REQUIRED = 'Хранилище секретов DSH недоступно: OAuth-токен Яндекс.Диска нельзя сохранить открытым текстом в dsh-sync.json. Включите сейф/credential store DSH (Settings → Plugins) и сохраните настройки снова.'

/** Сохранить параметры, введённые в карточке. */
async function saveSettings(ctx, payload) {
  const home = dshHome()
  const config = existsSync(join(home, 'dsh-sync.json'))
    ? await loadConfig(home)
    : { ...defaultConfig(home) }
  // Настройки резерва менялись? Тогда сверка с облаком снова обязательна.
  const previousSecondaryJson = JSON.stringify(config.secondary ?? null)

  // Перед изменением сохраняем копию: настройки содержат адреса и пароли
  // приложений, и случайная перезапись не должна их терять.
  try {
    if (existsSync(join(home, 'dsh-sync.json'))) {
      await writeFile(join(home, 'dsh-sync.json.bak-last'), await readFile(join(home, 'dsh-sync.json'), 'utf8'), 'utf8')
    }
  } catch {
    // копия — страховка, не критично
  }

  // Быстрый тумблер «Автосинхронизация»: отдельный payload не содержит формы
  // проекта и не должен проходить по обычному пути saveSettings (иначе
  // projectId по умолчанию перезаписал бы projects). Меняем только блок
  // autoSync, сохраняя остальные поля и секреты.
  if (typeof payload.autoSyncEnabled === 'boolean' && Object.keys(payload).length === 1) {
    const enabled = payload.autoSyncEnabled === true
    config.autoSync = {
      ...(config.autoSync ?? {}),
      enabled,
      // При включении возвращаем приём на старте; при выключении не трогаем
      // пользовательский pullOnStart, чтобы он применился после включения.
      ...(enabled ? { pullOnStart: true } : {}),
    }
    await saveConfig(home, config)
    automation.enabled = enabled
    automation.state = enabled ? 'idle' : 'paused'
    if (enabled) automation.backoff = emptyBackoff()
    invalidateStateSnapshot()
    return readState(ctx)
  }

  const remote = typeof payload.remote === 'string' ? payload.remote.trim() : config.remote
  const folder = typeof payload.repoDir === 'string' ? payload.repoDir.trim() : config.repoDir
  const projectIdRaw = typeof payload.projectId === 'string' ? payload.projectId.trim() : ''
  const projectPath = typeof payload.projectPath === 'string' ? payload.projectPath.trim() : ''
  const projectId = normalizeProjectId(projectIdRaw === '' ? 'default' : projectIdRaw)
  // P0-3: «Только принимать (pull-only)» — проект не отправляется. Пометка
  // хранится в записи config.projects[<id>].pullOnly.
  const pullOnly = payload.pullOnly === true

  // Бэкенд меняется только явно присланным значением: клиент не отправляет
  // `backend`, если пользователь его не трогал (иначе сохранение формы
  // молча переключало webdav/yandex на git).
  if (['git', 'folder', 'yandex', 'webdav'].includes(payload.backend)) {
    config.backend = payload.backend
  } else if (config.backend === undefined) {
    config.backend = 'git'
  }
  if (config.backend === 'folder') {
    if (folder !== '') config.repoDir = folder
  } else if (config.backend === 'yandex') {
    // Для API-бэкенда локальный каталог — это кеш, а не git-зеркало.
    const cacheDefault = join(home, 'dsh-sync', 'yandex-cache')
    config.repoDir = folder !== '' && folder !== join(home, 'dsh-sync', 'repo') ? folder : cacheDefault
    const token = typeof payload.yandexToken === 'string' ? payload.yandexToken.trim() : ''
    if (token !== '') {
      // OAuth-токен — секрет: только в хранилище секретов, plaintext-fallback
      // для новых значений убран. Старые файлы читаются как раньше и мигрируют
      // при первом доступном запуске сейфа.
      const stored = await writeSecret(ctx, token, YANDEX_TOKEN_SECRET)
      if (!stored) throw new Error(YANDEX_SECRET_STORE_REQUIRED)
      delete config.yandexToken
      config.yandexTokenStored = true
    } else {
      config.yandexTokenStored = config.yandexTokenStored === true
        || (typeof config.yandexToken === 'string' && config.yandexToken !== '')
    }
    const yandexPath = typeof payload.yandexPath === 'string' ? payload.yandexPath.trim() : ''
    if (yandexPath !== '') config.yandexPath = yandexPath
  } else if (config.backend === 'webdav') {
    const cacheDefault = join(home, 'dsh-sync', 'webdav-cache')
    config.repoDir = folder !== '' && folder !== join(home, 'dsh-sync', 'repo') ? folder : cacheDefault
    const login = typeof payload.webdavLogin === 'string' ? payload.webdavLogin.trim() : ''
    if (login !== '') config.webdavLogin = login
    const pass = typeof payload.webdavPassword === 'string' ? payload.webdavPassword.trim() : ''
    if (pass !== '' && pass !== PLACEHOLDER) {
      // Пароль в файл не пишем: только в хранилище секретов профиля.
      // Если хранилища нет — понятная ошибка, а не plaintext-фолбэк.
      const saved = await writeSecret(ctx, pass)
      if (saved === false) throw new Error(SECRET_STORE_REQUIRED)
      delete config.webdavPassword
    } else {
      delete config.webdavPassword
    }
    config.webdavPasswordStored = await hasSecret(ctx)
    const wpath = typeof payload.webdavPath === 'string' ? payload.webdavPath.trim() : ''
    if (wpath !== '') config.webdavPath = wpath
  } else if (remote !== '') {
    config.remote = remote
  }
  // Ветка git-репозитория: в карточке «Хранилище» рядом с адресом.
  if (typeof payload.branch === 'string' && payload.branch.trim() !== '') {
    config.branch = payload.branch.trim().replace(/\s+/g, '').slice(0, 120)
  }
  config.attachments = payload.attachments === true
  // «Хранить вложения в облаке (дней)»: 0–3650, 0 — не хранить в облаке.
  // Пустое/нечисловое поле не сбрасывает сохранённое значение.
  if (payload.attachmentsRetentionDays !== undefined) {
    config.attachmentsRetentionDays = normalizeAttachmentsRetentionDays(
      payload.attachmentsRetentionDays,
      normalizeAttachmentsRetentionDays(config.attachmentsRetentionDays),
    )
  }
  // P1-4: «Убирать пустые сессии через (часов)»: 0 — авто-карантин выключен.
  // Пустое/нечисловое поле не сбрасывает сохранённое значение.
  if (payload.blankQuarantineHours !== undefined) {
    config.blankQuarantineHours = normalizeBlankQuarantineHours(
      payload.blankQuarantineHours,
      normalizeBlankQuarantineHours(config.blankQuarantineHours),
    )
  }
  // A4: «Уведомлять об ошибках синхронизации» — дублировать записанный алерт в
  // общий канал dsh-notify. Выключено может быть только явным false.
  if (payload.alertsNotify !== undefined) {
    config.alerts = { ...(config.alerts ?? {}), notify: payload.alertsNotify === true }
  }
  config.autoUpdate = payload.autoUpdate === true
  // Удаления из зеркала выполняются только подтверждённым действием
  // «Применить удаления»; автоочистка (sync.autoPrune) по умолчанию выключена
  // и push её не использует.
  config.sync = { ...(config.sync ?? {}), autoPrune: typeof payload.autoPrune === 'boolean' ? payload.autoPrune : config.sync?.autoPrune === true }

  // Резервное хранилище: туда дублируются сессии (без вложений).
  if (typeof payload.secondaryBackend === 'string' && payload.secondaryBackend !== '') {
    const kind = payload.secondaryBackend.trim()
    if (kind === '' || kind === 'none') {
      delete config.secondary
    } else if (['git', 'folder', 'yandex', 'webdav'].includes(kind)) {
      const previous = config.secondary
      // При смене типа резерва кеш начинается заново: старые файлы чужого
      // бэкенда в новом кеше только мешают прогрессу.
      const switching = previous?.backend !== kind
      const repoDir = switching || typeof previous?.repoDir !== 'string' || previous.repoDir === ''
        ? join(home, 'dsh-sync', `replica-${kind}`)
        : previous.repoDir
      const secondary = { enabled: true, backend: kind, repoDir }
      if (kind === 'git') {
        secondary.remote = typeof payload.secondaryRemote === 'string' ? payload.secondaryRemote.trim() : previous?.remote
      }
      if (kind === 'folder') {
        // Папка облачного клиента: рекомендуемый резерв «из коробки»
        // (OneDrive, Яндекс.Диск, Syncthing). Путь обязателен и полный.
        const requested = typeof payload.secondaryFolder === 'string' ? payload.secondaryFolder.trim() : ''
        const folderDir = requested !== '' ? requested : (previous?.folderDir ?? '')
        if (folderDir === '') {
          throw new Error('Укажите папку облака для резервного канала — в неё будет дублироваться зеркало.')
        }
        if (!isAbsolute(folderDir)) {
          throw new Error('Папка облака должна быть указана полным путём, например C:\\Users\\me\\OneDrive\\dsh-sync-backup.')
        }
        if (sameFolder(folderDir, config.repoDir)) {
          throw new Error('Папка резерва совпадает с основным хранилищем — выберите отдельную папку.')
        }
        if (sameFolder(folderDir, repoDir)) {
          // Папка облака = кеш: локальную копию выносим в служебный каталог.
          secondary.repoDir = join(home, 'dsh-sync', `replica-${kind}`)
        }
        // Сменилась папка облака — нужен новый кеш: иначе старые файлы другого
        // облака смешаются с новыми и сверка покажет ложные расхождения.
        if (previous?.backend === 'folder' && (previous.folderDir ?? '') !== folderDir) {
          const digest = createHash('sha256').update(folderDir.toLowerCase()).digest('hex').slice(0, 8)
          secondary.repoDir = join(home, 'dsh-sync', `replica-folder-${digest}`)
        }
        secondary.folderDir = folderDir
      }
      if (kind === 'webdav') {
        const login = typeof payload.secondaryLogin === 'string' ? payload.secondaryLogin.trim() : ''
        const password = typeof payload.secondaryPassword === 'string' ? payload.secondaryPassword.trim() : ''
        if (login !== '') secondary.webdavLogin = login
        else if (previous?.webdavLogin) secondary.webdavLogin = previous.webdavLogin
        if (password !== '' && password !== PLACEHOLDER) {
          // Пароль резерва — только в хранилище секретов; plaintext-фолбэка нет.
          const saved = await writeSecret(ctx, password, WEBDAV_SECONDARY_SECRET)
          if (saved === false) throw new Error(SECRET_STORE_REQUIRED)
          delete secondary.webdavPassword
          secondary.passwordStored = true
        } else {
          secondary.passwordStored = await hasSecret(ctx, WEBDAV_SECONDARY_SECRET)
            || (previous?.passwordStored === true && await hasSecret(ctx, WEBDAV_SECRET))
        }
        if (previous?.webdavPassword !== undefined && secondary.webdavPassword === undefined) {
          // Старое значение из файла переносим в хранилище и убираем из файла.
          // Хранилища нет — не перезаписываем файл с секретом молча.
          const savedOld = await writeSecret(ctx, previous.webdavPassword, WEBDAV_SECONDARY_SECRET)
          if (savedOld === false) throw new Error(SECRET_STORE_REQUIRED)
          delete secondary.webdavPassword
          secondary.passwordStored = true
        }
        secondary.webdavPath = typeof payload.secondaryPath === 'string' && payload.secondaryPath.trim() !== ''
          ? payload.secondaryPath.trim()
          : previous?.webdavPath ?? 'dsh-sync'
      }
      config.secondary = secondary
    }
  }
  if (typeof payload.useExternal === 'boolean') config.useExternal = payload.useExternal
  // Профильный слой: авто-применение по умолчанию выключено (ручной режим).
  if (typeof payload.autoApplyProfile === 'boolean') {
    config.profile = { ...(config.profile ?? { enabled: true }), enabled: true, autoApply: payload.autoApplyProfile }
  }
  // P0-3: сохраняем маппинг проектов, не растеряв pullOnly-алиасы: форма
  // редактирует основной проект, остальные записи конфига остаются на месте.
  // Пометка «только приём» пишется в запись проекта. Два writable-проекта на
  // один путь — понятная ошибка конфигурации, а не тихая отправка в два зеркала.
  const projects = { ...(config.projects ?? {}) }
  const previousPrimary = primaryProjectEntry(config)
  if (previousPrimary !== undefined && previousPrimary[0] !== projectId) delete projects[previousPrimary[0]]
  const previousPath = typeof projects[projectId]?.path === 'string' ? projects[projectId].path : ''
  projects[projectId] = {
    path: projectPath === '' ? previousPath : projectPath,
    title: projectId,
    ...(pullOnly ? { pullOnly: true } : {}),
  }
  config.projects = projects
  validateProjects(config)
  await saveConfig(home, config)
  // Резерв настроен заново или изменён — старый отчёт сверки больше не
  // относится к делу: push в резерв снова требует «Сверить».
  if (JSON.stringify(config.secondary ?? null) !== previousSecondaryJson) {
    await resetSecondaryInitialization(home, 'настройки резервного канала изменились')
  }
  // Настройки изменились — снапшот /state и /sessions устарел. Ответ маршрута
  // собирается напрямую (readState), а следующий опрос панели увидит новое.
  invalidateStateSnapshot()
  return readState(ctx)
}

/** Node с рабочим zstd: host-процесс DSH может быть собран иначе. */
let cachedNode

async function resolveNodeWithZstd() {
  if (cachedNode !== undefined) return cachedNode
  const probeCode = "process.exit(typeof require('node:zlib').zstdDecompressSync==='function'?0:1)"
  const candidates = []

  if (process.env.DSH_SYNC_NODE) candidates.push({ path: process.env.DSH_SYNC_NODE, env: {} })

  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources.length > 0) {
    candidates.push({ path: join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'), env: {} })
    candidates.push({ path: join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node'), env: {} })
  }

  // Запасной путь к встроенному рантайму, если resourcesPath недоступен.
  const localAppData = process.env.LOCALAPPDATA
  if (typeof localAppData === 'string' && localAppData.length > 0) {
    candidates.push({
      path: join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
      env: {},
    })
  }

  candidates.push({ path: 'node', env: {} })
  // Electron в режиме Node: свой исполняемый файл запускается как Node.
  candidates.push({ path: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } })

  for (const candidate of candidates) {
    const probe = await runCapture(candidate.path, ['-e', probeCode], { env: candidate.env, timeoutMs: 15_000 })
    if (probe.code === 0) {
      cachedNode = candidate
      return candidate
    }
  }
  cachedNode = null
  return null
}

/**
 * Выполнить синхронизацию в отдельном процессе на штатном Node: там доступны и
 * полный файловый обход, и zstd. Возвращает undefined, если подходящего Node нет.
 * extraEnv дополняет окружение дочернего процесса (токен GitHub и т. п.);
 * options.confirmPrune — прежний признак подтверждения (совместимость);
 * options.ids — сузить подтверждённые удаления списком из плана;
 * options.record=false — не писать last-run и уведомления (для плана: он
 * только читает).
 */
async function runViaChild(action, extraEnv = {}, options = {}) {
  const node = await resolveNodeWithZstd()
  if (node === null) return undefined
  const childPath = fileURLToPath(new URL('./lib/sync-child.mjs', import.meta.url))
  const args = [childPath, action]
  if (options?.confirmPrune === true) args.push('--confirm-prune')
  // Версия DSH читается из app.asar только в host-процессе: дочернему Node
  // она передаётся через окружение, чтобы сверка версий работала и там.
  const versionEnv = { ...(extraEnv ?? {}) }
  const dshVersion = await hostDshVersion()
  if (dshVersion !== undefined) versionEnv.DSH_SYNC_DSH_VERSION = dshVersion
  if (Array.isArray(options?.ids) && options.ids.length > 0) {
    versionEnv.DSH_SYNC_PRUNE_IDS = JSON.stringify(options.ids)
  }

  const started = Date.now()
  const activeRun = beginActiveRun(action)
  let result
  try {
    result = await runCapture(node.path, args, {
      env: { ...node.env, ...versionEnv },
      timeoutMs: 600_000,
      onSpawn: child => attachRunChild(activeRun, child),
    })
  } finally {
    finishActiveRun(activeRun)
  }
  if (activeRun.cancelled === true) {
    const cancelled = {
      ok: false,
      cancelled: true,
      code: 'sync/cancelled',
      at: new Date().toISOString(),
      action,
      mode: 'child',
      message: 'Синхронизация отменена пользователем',
      nodePath: node.path,
      durationMs: Date.now() - started,
    }
    if (options?.record !== false) await writeLastRun(cancelled)
    return cancelled
  }
  const line = result.stdout.trim().split('\n').filter(part => part.trim().startsWith('{')).pop()

  let parsed
  try {
    parsed = line === undefined ? undefined : JSON.parse(line)
  } catch {
    parsed = undefined
  }

  const record = parsed === undefined
    ? {
        ok: false,
        at: new Date().toISOString(),
        action,
        mode: 'child',
        message: `дочерний процесс не ответил (код ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`,
        durationMs: Date.now() - started,
      }
    : {
        ...parsed,
        // Время запуска оставляем то, что записал дочерний процесс: last-run и
        // последняя строка журнала тогда описывают один и тот же момент (H10).
        at: typeof parsed.at === 'string' && parsed.at !== '' ? parsed.at : new Date().toISOString(),
        nodePath: node.path,
        durationMs: parsed.durationMs ?? Date.now() - started,
      }

  if (options?.record === false) return record
  // Пропущенный такт (зеркало занято другим процессом) — не запуск: ни журнал,
  // ни last-run не обновляем. Иначе один такт autoTick + ручной push попадает
  // в историю двумя строками, а «последняя синхронизация» показывает отказ
  // вместо реального итога (H10). Внешний вызов ответ всё равно получает.
  if (record.busy === true) return record
  await writeLastRun(record)
  if (record.ok !== true) {
    pushNotice('error', `Синхронизация не удалась: ${record.message}`)
  } else {
    if ((record.pull?.imported ?? 0) > 0) {
      pushNotice('sync', `Принято новых сессий: ${record.pull.imported}. Откройте DSH заново, чтобы увидеть их в списке.`)
    }
    if ((record.prune?.removed ?? 0) > 0) {
      pushNotice('sync', `Удалено в карантин: ${record.prune.removed}. Вернуть можно в карточке «Удалённые».`)
    }
  }
  return record
}

/**
 * Что умеет резервный backend. `secondary-init`/`webdav` обещают единый
 * интерфейс, но старые конфигурации могут указать backend без метода: тогда
 * операцию не вызываем вслепую (H5), а объясняем и ставим в очередь (H6).
 */
const SECONDARY_BACKEND_METHODS = {
  folder: ['list', 'sync', 'commit'],
  git: ['sync', 'commit'],
  webdav: ['list', 'sync', 'commit', 'remove'],
  yandex: ['list', 'sync', 'commit'],
}

function secondaryOperationSupported(config, operation) {
  const secondary = config?.secondary
  if (secondary === undefined || secondary === null || secondary.enabled === false) return { ok: true }
  const backend = typeof secondary.backend === 'string' ? secondary.backend : ''
  const methods = SECONDARY_BACKEND_METHODS[backend]
  if (methods === undefined) {
    return { ok: false, message: unsupportedBackendMessage(operation, `резерв «${backend || 'не задан'}»`) }
  }
  if (!methods.includes(operation)) {
    return { ok: false, message: unsupportedBackendMessage(operation, `резерв «${backend}»`) }
  }
  return { ok: true }
}

/** Положить неудачную операцию в очередь, не ломая основной сценарий. */
async function queueFailedOperation(home, { type, payload, error = '', errorKind = '' }) {
  try {
    // Аудит 23, п.8: лимит очереди настраивается конфигом (outbox.limit).
    const config = await loadConfig(home).catch(() => undefined)
    const result = await enqueueOutbox(home, {
      type,
      payload,
      error,
      errorKind,
      limit: outboxLimitFromConfig(config),
    })
    return result.count > 0
  } catch {
    return false
  }
}

/**
 * Предварительная проверка бэкенда перед вызовом методов единого интерфейса.
 * Возвращает понятное сообщение вместо сырого TypeError (H5).
 */
function backendGuard(backend, operation, kind = 'хранилище') {
  if (backendSupports(backend, operation)) return { ok: true }
  return { ok: false, code: 'reserve/unsupported', message: unsupportedBackendMessage(operation, kind) }
}

/** Короткое имя backend для сообщений. */
function backendLabel(backend, config) {
  const kind = typeof backend?.kind === 'string' && backend.kind !== '' ? backend.kind : (config?.backend ?? '')
  return kind === '' ? 'хранилище' : `хранилище «${kind}»`
}

/**
 * Подставить пароль WebDAV и OAuth-токен Яндекс.Диска из хранилища секретов в
 * память настроек.
 *
 * В файле настроек секретов нет — они приходят из хранилища (старый профиль
 * мог оставить токен в файле: тогда он используется как есть). Значение
 * попадает только в объект config этого вызова (для host-пути) и в env
 * конкретного дочернего процесса (см. syncChildEnv); process.env host-процесса
 * не меняем. В `/state` секреты не отдаются — только флаги «есть/нет».
 */
async function applySecret(ctx, config) {
  const stored = await readSecret(ctx)
  const storedSecondary = await readSecret(ctx, WEBDAV_SECONDARY_SECRET)
  if (stored !== undefined) {
    if (config.backend === 'webdav') config.webdavPassword = stored
  }
  if (storedSecondary !== undefined) {
    if (config.secondary !== undefined) {
      config.secondary = { ...config.secondary, webdavPassword: storedSecondary }
    }
  } else if (stored !== undefined && config.secondary?.backend === 'webdav' && config.secondary?.passwordStored !== false) {
    // Старая версия хранила оба пароля в одном слоте (побеждал последний
    // записанный). Копируем его резерву и дальше храним пароли раздельно.
    config.secondary = { ...config.secondary, webdavPassword: stored, passwordStored: true }
    await writeSecret(ctx, stored, WEBDAV_SECONDARY_SECRET)
  }
  // OAuth-токен Яндекс.Диска: сейф профиля важнее файла настроек.
  const token = await readSecret(ctx, YANDEX_TOKEN_SECRET)
  if (token !== undefined) {
    config.yandexToken = token
    config.yandexTokenStored = true
  } else if (typeof config.yandexToken === 'string' && config.yandexToken.trim() !== '') {
    config.yandexTokenStored = true
  }
  return config
}

/**
 * Секреты для env одного дочернего процесса синхронизации.
 *
 * Токен GitHub и пароль WebDAV нужны дочернему Node (git и облачные бэкенды
 * читают их из env), но в process.env host-процесса их быть не должно: иначе
 * секрет унаследуют все дочерние процессы, включая чужие плагины. Поэтому env
 * собирается точечно и передаётся в runViaChild/queueSecondaryPush.
 */
export function syncChildEnv(config, githubToken) {
  const env = {}
  if (typeof githubToken === 'string' && githubToken !== '') env.GITHUB_TOKEN = githubToken
  // Пароль один на хранилище секретов; основной WebDAV важнее резервного.
  const webdavPassword = config?.backend === 'webdav' && typeof config?.webdavPassword === 'string'
    ? config.webdavPassword
    : typeof config?.secondary?.webdavPassword === 'string' ? config.secondary.webdavPassword : ''
  if (webdavPassword !== '') env.DSH_SYNC_WEBDAV_PASSWORD = webdavPassword
  // OAuth-токен Яндекс.Диска тоже живёт в сейфе: child читает настройки из
  // файла, а секрета там нет — передаём точечно через env своего процесса.
  if (typeof config?.yandexToken === 'string' && config.yandexToken !== '') env.YANDEX_DISK_TOKEN = config.yandexToken
  return env
}

// Вложенные host-операции с токеном: сбрасываем токен только на выходе из
// внешней, чтобы параллельная внутренняя операция не потеряла авторизацию.
let hostTokenDepth = 0

/**
 * Выполнить host-операцию с токеном git в памяти модуля (lib/git.mjs).
 * process.env при этом не меняется: токен уходит только в env git-child.
 */
async function withHostGitToken(token, run) {
  if (typeof token !== 'string' || token === '') return await run()
  setAuthToken(token)
  hostTokenDepth += 1
  try {
    return await run()
  } finally {
    hostTokenDepth -= 1
    if (hostTokenDepth === 0) setAuthToken('')
  }
}

/**
 * Один раз перенести секреты из файла настроек в хранилище секретов.
 *
 * Нужно для профилей, где пароль/токен ещё лежат открытым текстом: после
 * переноса файл перезаписывается без них.
 */
async function migrateSecret(ctx) {
  try {
    const home = dshHome()
    const configPath = join(home, 'dsh-sync.json')
    if (!existsSync(configPath)) return
    const config = await loadConfig(home)
    const changed = { webdav: false, yandex: false }
    if (typeof config.webdavPassword === 'string' && config.webdavPassword !== '') {
      if ((await writeSecret(ctx, config.webdavPassword, WEBDAV_SECRET)) === false) return
      changed.webdav = true
    }
    if (typeof config.secondary?.webdavPassword === 'string' && config.secondary.webdavPassword !== '') {
      if ((await writeSecret(ctx, config.secondary.webdavPassword, WEBDAV_SECONDARY_SECRET)) === false) return
      changed.webdav = true
    }
    // OAuth-токен Яндекс.Диска — тоже секрет: переносим в сейф, если он есть.
    if (typeof config.yandexToken === 'string' && config.yandexToken.trim() !== '') {
      if ((await writeSecret(ctx, config.yandexToken.trim(), YANDEX_TOKEN_SECRET)) === false) return
      changed.yandex = true
    }
    if (config.webdavPassword !== undefined) {
      delete config.webdavPassword
      config.webdavPasswordStored = true
    }
    if (config.secondary?.webdavPassword !== undefined) {
      const { webdavPassword, ...rest } = config.secondary
      config.secondary = { ...rest, passwordStored: true }
    }
    if (changed.yandex) {
      delete config.yandexToken
      config.yandexTokenStored = true
    }
    if (!changed.webdav && !changed.yandex) return
    await saveConfig(home, config)
    console.log('[dsh-sync] секреты перенесены в хранилище секретов')
  } catch (error) {
    console.warn('[dsh-sync] не удалось перенести пароль:', error)
  }
}


/** Предел общего журнала плагина: дальше одна ротация в `.1` (P2-наблюдаемость). */
export const LOG_ROTATE_BYTES = 2 * 1024 * 1024

/** Записать событие в общий журнал плагина (с ротацией при росте). */
export async function appendLog(kind, ok, text) {
  try {
    const dir = join(dshHome(), 'dsh-sessions')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'log.jsonl')
    // Журнал пишется на каждый прогон и не должен расти без предела: 2 МиБ —
    // одна ротация в log.jsonl.1, дальше перезапись старого файла.
    try {
      const info = await stat(file)
      if (info.size > LOG_ROTATE_BYTES) await rename(file, join(dir, 'log.jsonl.1'))
    } catch {
      // файла ещё нет — ротировать нечего
    }
    await appendFile(file, JSON.stringify({ at: new Date().toISOString(), plugin: 'dsh-sessions', kind, ok, text }) + '\n', 'utf8')
  } catch {
    // журнал необязателен
  }
}

/**
 * Запуск синхронизации: pull → push (или что-то одно).
 *
 * Токен GitHub нужен host-пути (дочерние процессы получают его в env) и живёт
 * в памяти модуля git: process.env host-процесса не мутируем, иначе секрет
 * унаследуют все его дочерние процессы.
 */
async function runSync(ctx, action, options = {}) {
  const githubToken = await resolveGitHubToken(ctx)
  return withHostGitToken(githubToken, () => runSyncWithToken(ctx, action, options, githubToken))
}

async function runSyncWithToken(ctx, action, options = {}, githubToken = '') {
  const home = dshHome()
  const confirmPrune = options?.confirmPrune === true
  const config = await applySecret(ctx, await loadConfig(home))
  const projectEntries = Object.keys(config.projects ?? {})
  if (projectEntries.length === 0) {
    return { ok: false, message: 'Сначала укажите проект в настройках плагина.' }
  }

  // P1-2C: перед отправкой назначаем владельца новым локальным сессиям (у них
  // ещё нет sidecar'а в зеркале). В автотакте это уже сделано до push, поэтому
  // повторно не сканируем; ручной push без автосинхронизации тоже получает
  // владельца. Импортированные сессии не трогаются.
  if (!automation.running && (action === 'push' || action === 'sync')) {
    if (config.rules?.autoOwner === false) {
      try {
        await releaseLegacyAutoOwners({ home: dshHome(), repoDir: config.repoDir })
      } catch {
        // очистка правил не должна отменять саму отправку
      }
    }
    try {
      await autoAssignOwnersTick(ctx, dshHome(), config)
    } catch {
      // назначение владельца не должно отменять саму отправку
    }
  }

  const external = await discoverExternal(ctx)
  void appendLog('sync-start', true, `запуск: ${action}`)
  if (external.found && external.callable && config.useExternal !== false) {
    return runViaExternal(external, action)
  }

  // M9-B: лок — источник истины. Если зеркало уже пишет другой процесс (child
  // синхронизации, восстановление, режимы), второй child не запускаем: он всё
  // равно подождёт лок и вернёт skipped, а панель сразу получит понятный ответ.
  const busyLock = await mirrorLockBusy(home)
  if (busyLock !== undefined) {
    return finalizeRunOutcome(home, config, {
      ok: true,
      skipped: true,
      busy: true,
      action,
      mode: 'host',
      message: `синхронизация уже выполняется: ${busyLock.owner === '' ? 'другая операция' : `операция ${busyLock.owner}`} — повторите позже`,
      durationMs: 0,
    })
  }

  // Основной путь — отдельный процесс: в host-процессе DSH файловый обход и
  // разбор логов могут вести себя иначе, чем в обычном Node.
  // До запуска публикуем объявления «локальная навсегда»: дочерний процесс
  // прочитает их из зеркала, а режимы уже стоят локальными — push/pull такие
  // сессии пропускают.
  await prepareLocalOnlyState(home, config)
  const viaChild = await runViaChild(action, syncChildEnv(config, githubToken), { confirmPrune })
  if (viaChild !== undefined) {
    // Пропущенный такт (зеркало занято): сам запуск не состоялся, и запись в
    // last-run/журнал уже не сделана. Доводку host-части тоже не выполняем —
    // привязка и сверка «локальная навсегда» относятся к реальному обмену (H10).
    const skippedTick = viaChild.busy === true
    // Приём выполняет дочерний процесс, а привязать новые сессии к рабочему
    // пространству может только host-часть: у неё есть реестр.
    if (action !== 'push' && viaChild.ok === true && !skippedTick) {
      try {
        const attached = await attachAllProjects(ctx, config)
        if (attached > 0) {
          viaChild.message = `${viaChild.message}; привязано к рабочему пространству: ${attached}`
          // H10: запуск уже записан дочерним путём — обновляем только last-run,
          // журнал дублями не засоряем.
          await updateLastRun({ ...viaChild })
        }
        const queued = await applyWorkspacePending(ctx, config)
        if (queued > 0) {
          viaChild.message = `${viaChild.message}; привязано из зеркала: ${queued}`
          await updateLastRun({ ...viaChild })
        }
        // Новые/обновлённые сессии уже в кеше на диске; обновляем и память
        // storage-domain, иначе sidebar покажет «Без названия» до открытия.
        try {
          await repairProjectionTitles(ctx, home)
        } catch {
          // кеш производный — не повод проваливать синхронизацию
        }
        const deletedIds = viaChild.pull?.deletedIds ?? []
        if (deletedIds.length > 0) {
          const detached = await detachSessions(ctx, deletedIds)
          viaChild.message = `${viaChild.message}; убрано из пространств: ${detached}`
          await updateLastRun({ ...viaChild })
        }
      } catch {
        // привязка — вспомогательный шаг, синхронизация уже прошла
      }
    }
    invalidateSessionStates()
    if (viaChild.ok !== true && action !== 'pull') {
      // H6: неудачная отправка не теряется — ждёт в очереди и повторится.
      await queueFailedOperation(home, {
        type: 'push',
        payload: { action: action === 'push' ? 'push' : 'sync' },
        error: typeof viaChild.message === 'string' ? viaChild.message : '',
        errorKind: viaChild.errorKind ?? '',
      })
    }
    if (viaChild.ok === true && typeof viaChild.secondaryError === 'string' && viaChild.secondaryError !== '') {
      const failure = classifyBackendFailure(viaChild.secondaryError, { operation: 'sync' })
      viaChild.secondaryError = failure.message
      if (failure.unsupported) {
        viaChild.message = `${viaChild.message}; ${failure.message}`
        await queueFailedOperation(home, {
          type: 'push',
          payload: { action: 'push', secondary: true },
          error: failure.message,
          errorKind: 'reserve',
        })
      }
    }
    if (viaChild.ok === true && !skippedTick) {
      // Объявления «локальная навсегда»: чужое устройство могло вернуть копию
      // в зеркало — убираем её в карантин и коммитим. Ошибка не отменяет sync.
      // Журнал не дублируем: запуск уже записан дочерним процессом (H10).
      const localOnly = await reconcileLocalOnlyState(ctx, home, config)
      if (localOnly.ok === true) {
        viaChild.localOnly = localOnlySummary(localOnly)
        if (localOnly.removed > 0) {
          viaChild.message = `${viaChild.message}; облачных копий локальных сессий убрано: ${localOnly.removed}`
        }
        if (typeof localOnly.warning === 'string' && localOnly.warning !== '') {
          viaChild.message = `${viaChild.message}; ${localOnly.warning}`
        }
      }
      try {
        const metaApplied = await applySessionMetaTitles(ctx, home, config)
        if (metaApplied > 0) viaChild.metaTitlesApplied = metaApplied
      } catch {
        // названия — метаданные: сбой применения не отменяет обмен
      }
      // Строка отчёта «групп: N, субагентов: M, сирот: K» — по локальному
      // составу сессий: дочерний процесс считает только обмен, а не группы.
      decorateSessionGroupReport(viaChild, await localGroupEntries(ctx, home, config))
      // Удаление родителя уносит детей: в ответе видно, сколько субагентов.
      if (action === 'prune') decoratePruneChildren(viaChild)
    }
    // P2: после прогона проверяем серию ошибок / success rate и при срабатывании
    // пишем dsh-sync/alerts.json (не чаще раза в 6 ч). Ошибка записи не влияет
    // на результат синхронизации.
    void evaluateAlerts(home, { config }).catch(() => {})
    // Машина состояний/backoff и центр конфликтов — по итогу дочернего прогона.
    return finalizeRunOutcome(home, config, viaChild)
  }

  // Host-путь (дочернего Node нет) пишет в зеркало сам — только под общим
  // локом: ждём до 30 с, затем busy вместо выполнения.
  const hostResult = await mirrorWrite('sync-host', () => runSyncInHost({ ctx, home, config, action, confirmPrune }))
  if (hostResult?.busy === true) {
    return finalizeRunOutcome(home, config, {
      ...mirrorBusyBody(hostResult, { action, at: new Date().toISOString(), mode: 'host' }),
      durationMs: Number(hostResult.waitedMs ?? 0) || 0,
    })
  }
  try {
    const metaApplied = await applySessionMetaTitles(ctx, home, config)
    if (metaApplied > 0) hostResult.metaTitlesApplied = metaApplied
  } catch {
    // названия — метаданные: сбой применения не отменяет обмен
  }
  // P2: алерты и по host-пути (дочернего Node нет) — данные уже в last-run.
  void evaluateAlerts(home, { config }).catch(() => {})
  return finalizeRunOutcome(home, config, hostResult)
}

/**
 * Обмен pull → push в самом host-процессе: запасной путь, когда подходящего
 * дочернего Node нет. Пишет в зеркало, поэтому вызывается только внутри
 * `mirrorWrite('sync-host')` — лок берёт обёртка.
 */
async function runSyncInHost({ ctx, home, config, action, confirmPrune }) {
  const started = Date.now()
  // Идентификатор запуска нужен и host-пути: по нему запись идемпотентна
  // (повторный recordRun того же запуска не плодит строки в журнале, H10).
  const runId = randomUUID()
  const result = { pull: null, push: null }
  const messages = []
  try {
    const dshVersion = await hostDshVersion()
    if (action !== 'push') {
      result.pull = await pull({ home, config, dshVersion })
      messages.push(`принято: ${result.pull.imported}, обновлено: ${result.pull.updated}, конфликтов: ${result.pull.conflicts}`)
      if (result.pull.errors?.length) messages.push(`ошибок чтения: ${result.pull.errors.length} (${result.pull.errors[0].message})`)
      if ((result.pull.deleted ?? 0) > 0) messages.push(`удалено по отметкам других устройств: ${result.pull.deleted}${(result.pull.childrenDeleted ?? 0) > 0 ? ` (субагентов вместе с родителями: ${result.pull.childrenDeleted})` : ''}`)
      if ((result.pull.subagents ?? 0) > 0) messages.push(`субагентов принято: ${result.pull.subagents}`)
      if (result.pull.childrenMissing?.length) messages.push(`субагентов нет локально: ${result.pull.childrenMissing.length} (защищены от удаления)`)
      if ((result.pull.blank?.skipped ?? 0) > 0) messages.push(`пустых копий из зеркала не принято: ${result.pull.blank.skipped}`)
      if (result.pull.warning) messages.push(result.pull.warning)

      // В зеркале могут быть проекты, которых здесь ещё нет: подхватываем по имени.
      const adopted = await adoptMirrorProjects(ctx, config, result.pull)
      if (adopted > 0) {
        result.pull = await pullReplicated({ home, config, dshVersion })
        messages.push(`подхвачено проектов из зеркала: ${adopted}; принято: ${result.pull.imported}`)
        if (result.pull.errors?.length) messages.push(`ошибок чтения: ${result.pull.errors.length} (${result.pull.errors[0].message})`)
      }

      // Привязать к рабочему пространству и импортированное, и то, что уже
      // лежало на диске после прошлых синхронизаций.
      const attached = await attachAllProjects(ctx, config)
      if (attached > 0) messages.push(`привязано к рабочему пространству: ${attached}`)
      const queued = await applyWorkspacePending(ctx, config)
      if (queued > 0) messages.push(`привязано из зеркала: ${queued}`)
      try {
        await repairProjectionTitles(ctx, home)
      } catch {
        // кеш производный — не повод проваливать синхронизацию
      }
      if ((result.pull.localSkipped ?? 0) > 0) messages.push(`локальных сессий пропущено: ${result.pull.localSkipped}`)
      // D2: копия уже была локально — второй не создавали, причина `duplicate`.
      if ((result.pull.duplicatesSkipped ?? 0) > 0) messages.push(`пропущено копий-дублей при импорте: ${result.pull.duplicatesSkipped}`)
      if (result.pull.profile !== undefined && result.pull.profile.skipped !== true) {
        messages.push(`профиль: применено ${result.pull.profile.applied ?? 0}, конфликтов ${result.pull.profile.conflicts ?? 0}`)
        if (result.pull.profile.pendingPlan === true) {
          messages.push(`профиль: план ждёт применения в панели (${result.pull.profile.plan?.files ?? 0} файлов)`)
        }
      }
      if (result.pull.workspace !== undefined) {
        messages.push(`рабочие пространства: к привязке ${result.pull.workspace.toAttach ?? 0}`)
      }
      const deletedIds = result.pull?.deletedIds ?? []
      if (deletedIds.length > 0) {
        const detached = await detachSessions(ctx, deletedIds)
        messages.push(`удалено по отметкам других устройств: ${deletedIds.length}; убрано из пространств: ${detached}`)
      }
    }
    if (action !== 'pull') {
      // H5: резерв не умеет операцию — не зовём метод, объясняем и в очередь.
      const secondaryCheck = secondaryOperationSupported(config, 'sync')
      if (secondaryCheck.ok !== true) {
        messages.push(secondaryCheck.message)
        await queueFailedOperation(home, {
          type: 'push',
          payload: { action: 'push', secondary: true },
          error: secondaryCheck.message,
          errorKind: 'reserve',
        })
      }
      // Отправляем сессии основного (writable) проекта; pullOnly-проекты push
      // пропускает внутри движка (pushProjects в lib/sync.mjs).
      const entry = primaryProjectEntry(config)?.[1]
      const located = await localSessionsFor(ctx, home, entry?.path ?? '')
      result.push = await pushReplicated({ home, config, sessions: located.sessions, confirmPrune, dshVersion })
      messages.push(`отправлено: ${result.push.pushed}${result.push.committed ? ', коммит создан' : ', изменений нет'}`)
      if (result.push.failures?.length) {
        const first = result.push.failures[0]
        messages.push(`не прочитано: ${result.push.failures.length} (${first.id}: ${first.message})`)
      }
      if ((result.push.removed ?? 0) > 0) messages.push(`удалено из зеркала: ${result.push.removed} — ${result.push.removedReason ?? ''}`)
      if ((result.push.childrenQuarantined ?? 0) > 0) messages.push(`субагентов ушли в карантин вместе с родителями: ${result.push.childrenQuarantined}`)
      if (result.push.childrenMissing?.length) messages.push(`субагентов нет локально: ${result.push.childrenMissing.length} (в зеркале оставлены)`)
      if (result.push.orphansProtected?.length) messages.push(`осиротевших субагентов не удаляем: ${result.push.orphansProtected.length}`)
      if ((result.push.localSkipped ?? 0) > 0) messages.push(`локальных сессий не отправлено: ${result.push.localSkipped}`)
      if ((result.push.blank?.skipped ?? 0) > 0) messages.push(`пустых сессий не отправлено: ${result.push.blank.skipped}`)
      if (Array.isArray(result.push.pullOnlySkipped) && result.push.pullOnlySkipped.length > 0) {
        messages.push(`только приём (pull-only): отправка пропущена — ${result.push.pullOnlySkipped.join(', ')}`)
      }
      // Задача 45: причина пропусков числом — «pull-only не отправляется: 10».
      const hostSkipCounts = result.push.skipReasons?.counts ?? {}
      if ((hostSkipCounts.pullOnly ?? 0) > 0) messages.push(`pull-only не отправляется: ${hostSkipCounts.pullOnly}`)
      if ((hostSkipCounts.parentMissing ?? 0) > 0) messages.push(`субагентов ждут локального родителя: ${hostSkipCounts.parentMissing}`)
      if ((result.push.localMirrorProtected ?? 0) > 0) messages.push(`в зеркале защищено локальных копий: ${result.push.localMirrorProtected}`)
      if (result.push.profile !== undefined) messages.push(`профиль: записей ${result.push.profile.patchEntries ?? 0}`)
      if (result.push.profileError !== undefined) messages.push(`профиль не отправлен: ${result.push.profileError}`)
      if (result.push.workspace !== undefined) messages.push(`рабочие пространства: ${result.push.workspace.workspaces ?? 0}`)
      if (result.push.requireConfirmation !== undefined) {
        messages.push(`удаление ${result.push.skippedDeletions?.removed ?? result.push.requireConfirmation.removed} сессий ждёт подтверждения — ничего не удалено`)
      }
      if (result.push.secondary !== undefined) messages.push(`резерв (${config.secondary?.backend ?? 'дубль'}): отправлено ${result.push.secondary.pushed}`)
      if (result.push.secondaryBlocked !== undefined) messages.push(result.push.secondaryBlocked.message)
      if (result.push.secondaryError !== undefined) {
        // H5: сырое «remote.sync is not a function» до панели не доводим.
        const failure = classifyBackendFailure(result.push.secondaryError, { operation: 'sync' })
        result.push.secondaryError = failure.message
        messages.push(`резерв недоступен: ${failure.message}`)
        if (failure.unsupported) {
          await queueFailedOperation(home, {
            type: 'push',
            payload: { action: 'push', secondary: true },
            error: failure.message,
            errorKind: 'reserve',
          })
        }
      }
      if (result.push.warning) messages.push(result.push.warning)
    }
  } catch (error) {
    // H5: ошибка единого интерфейса превращается в понятное сообщение.
    const failure = classifyBackendFailure(error, { operation: 'sync' })
    const message = failure.unsupported ? failure.message : (error instanceof Error ? error.message : String(error))
    const record = {
      ok: false,
      at: new Date().toISOString(),
      action,
      mode: 'builtin',
      runId,
      message,
      ...(failure.unsupported ? { errorKind: 'reserve' } : {}),
      durationMs: Date.now() - started,
    }
    await writeLastRun(record)
    if (action !== 'pull') {
      // H6: не теряем операцию из-за офлайна — повторим из очереди.
      await queueFailedOperation(home, {
        type: 'push',
        payload: { action },
        error: message,
        errorKind: failure.unsupported ? 'reserve' : '',
      })
    }
    pushNotice('error', `Синхронизация не удалась: ${message}`)
    return record
  }

  const pullDeletions = result.pull?.deletedIds ?? []
  const pushDeletions = result.push?.removedIds ?? []
  const removedIds = [...pullDeletions, ...pushDeletions]
  const removed = (result.pull?.deleted ?? 0) + (result.push?.removed ?? 0)
  const removedReason = [result.pull?.deletedReason, result.push?.removedReason].filter(reason => typeof reason === 'string' && reason !== '').join(', ')
  // Коды причин и авторов удаления — отдельно от человекочитаемого текста:
  // по ним видно, удалил пользователь (manual/owner) или автоочистка (prune/sync).
  const removal = removalDetails(result)
  // Единица обмена «родитель + субагенты»: сколько сессий и субагентов
  // обменяно и каких детей не хватило локально (см. history.jsonl).
  const groups = subagentStats(result)
  // Сводка «локальная» для журнала и панели: skippedLocal + защита копий.
  const skipped = localSkipStats(result)
  // D2: импорт-дубли — сколько копий не создали и какие id пропущены.
  const duplicatesSkipped = Number(result.pull?.duplicatesSkipped ?? 0) || 0
  const duplicateIds = Array.isArray(result.pull?.duplicateIds) ? result.pull.duplicateIds.slice(0, 100) : []
  // «Локальная навсегда»: после обмена объявления могли вернуть копию в
  // зеркало — убираем её в карантин и коммитим (идемпотентно).
  const localOnlyResult = await reconcileLocalOnlyState(ctx, home, config)
  const localOnly = localOnlyResult.ok === true ? localOnlySummary(localOnlyResult) : localOnlySummary({})
  if (localOnlyResult.ok === true && localOnlyResult.removed > 0) {
    messages.push(`облачных копий локальных сессий убрано: ${localOnlyResult.removed}`)
  }
  if (typeof localOnlyResult.warning === 'string' && localOnlyResult.warning !== '') {
    messages.push(`объявления локальности: ${localOnlyResult.warning}`)
  }

  const record = {
    ok: true,
    at: new Date().toISOString(),
    action,
    mode: 'host',
    runId,
    ...groups,
    ...skipped,
    duplicatesSkipped,
    duplicateIds,
    localOnly,
    // P1-4: итог по пустым сессиям за прогон (push/pull). Карантин — отдельный
    // часовой проход host-части, здесь quarantined всегда 0.
    blank: {
      skipped: (result.pull?.blank?.skipped ?? 0) + (result.push?.blank?.skipped ?? 0),
      quarantined: 0,
      ids: [...new Set([
        ...(Array.isArray(result.pull?.blank?.ids) ? result.pull.blank.ids : []),
        ...(Array.isArray(result.push?.blank?.ids) ? result.push.blank.ids : []),
      ])].slice(0, 100),
      hours: normalizeBlankQuarantineHours(config.blankQuarantineHours),
    },
    message: `дочерний Node не найден, работал host-процесс. ${messages.join('; ')}`,
    durationMs: Date.now() - started,
    removed,
    removedIds: removedIds.slice(0, 100),
    removedReason,
    reasons: duplicatesSkipped > 0 ? [...new Set([...removal.reasons, 'duplicate'])] : removal.reasons,
    by: removal.by,
    removedDetails: removal.removedDetails,
    expired: removal.expired,
    expiredIds: removal.expiredIds,
    replaced: removal.replaced,
    replacedIds: removal.replacedIds,
    // Бейдж «конфликт» — только по writable-проектам: расхождение в pullOnly
    // зеркале (старая копия HOME) не красит строку (см. filterConflictsForBadge).
    conflictIds: filterConflictsForBadge(result.pull?.conflictDetails ?? [], config?.projects),
    // Центр конфликтов: детали приёма host-пути (только длины/сообщения) —
    // по ним заполняется dsh-sync/conflicts.json.
    conflictDetails: (Array.isArray(result.pull?.conflictDetails) ? result.pull.conflictDetails : [])
      .slice(0, 100)
      .map((item) => ({
        id: item?.id,
        projectId: item?.projectId,
        kind: item?.kind,
        ownerDevice: item?.ownerDevice,
        ruleSource: item?.ruleSource,
        message: item?.message,
        localTail: item?.localTail,
        remoteTail: item?.remoteTail,
        forkExists: item?.forkExists,
        originDevice: item?.originDevice,
        originAt: item?.originAt,
        baseEvents: item?.baseEvents,
        localEvents: item?.localEvents,
        remoteEvents: item?.remoteEvents,
        localAdded: item?.localAdded,
        remoteAdded: item?.remoteAdded,
        lastLocal: item?.lastLocal,
        lastRemote: item?.lastRemote,
      })),
    // Сводка плана и отложенные удаления — в журнал последнего запуска:
    // панель и sync_status показывают «удалений: N (ждёт подтверждения)».
    plan: result.push?.plan,
    skippedDeletions: result.push?.skippedDeletions,
    requireConfirmation: result.push?.requireConfirmation,
    guarded: (result.push?.guarded ?? []).length,
    secondaryBlocked: result.push?.secondaryBlocked,
    secondaryError: result.push?.secondaryError,
    secondary: result.push?.secondary === undefined
      ? null
      : { pushed: result.push.secondary.pushed, committed: result.push.secondary.committed === true },
    pull: result.pull
      ? { imported: result.pull.imported, updated: result.pull.updated, conflicts: result.pull.conflicts, attachments: result.pull.attachments?.restored ?? 0, skippedLocal: skipped.pullSkippedLocal, duplicatesSkipped }
      : null,
    // P0-4: итог сверки импортированных логов с logHash (в панели и sync_status).
    verify: result.pull?.verify ?? null,
    pullOnlySkipped: result.push?.pullOnlySkipped,
    // Задача 45: понятные числа и причины отправки («отправлено X из N»
    // и «пропущено N: pull-only родитель / локальная по режиму / …»).
    skipReasons: result.push?.skipReasons,
    skippedDetails: result.push?.skippedDetails,
    byProject: result.push?.byProject,
    unsent: result.push?.unsent,
    considered: result.push?.considered,
    push: result.push
      ? {
          pushed: result.push.pushed,
          committed: result.push.committed,
          attachments: result.push.attachments?.added ?? 0,
          skippedLocal: skipped.pushSkippedLocal,
          localMirrorProtected: skipped.localMirrorProtected,
          skipReasons: result.push.skipReasons,
          skippedDetails: result.push.skippedDetails,
          byProject: result.push.byProject,
          unsent: result.push.unsent,
          considered: result.push.considered,
        }
      : null,
  }
  // Строка отчёта по группам: «групп: N, субагентов: M, сирот: K».
  decorateSessionGroupReport(record, await localGroupEntries(ctx, home, config))
  await writeLastRun(record)
  invalidateSessionStates()
  return record
}

/**
 * H2: подставить названия в план «Проверить» (удаления и корзины).
 * В плане title пришёл из `session.json` зеркала, поэтому лог сильнее
 * (`preferLog: true`): событие `session/title` — исходное название.
 */
export async function decoratePlanTitles(plan, { home, config } = {}) {
  if (plan === null || typeof plan !== 'object') return plan
  const projects = config?.projects ?? {}
  const decorate = async (item) => {
    if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || item.id === '') return
    const projectId = typeof item.projectId === 'string' ? item.projectId : ''
    const projectPath = typeof projects?.[projectId]?.path === 'string' ? projects[projectId].path : ''
    const resolved = await resolveSessionTitle({
      id: item.id,
      title: '',
      preferLog: true,
      repoDir: config?.repoDir,
      projectId,
      home,
      projectPath,
    })
    if (resolved.titleSource === 'fallback') {
      // Удалённая сессия лежит в карантине `_deleted`: активного лога нет.
      const fromTombstone = await resolveTombstoneTitle({
        sessionId: item.id,
        title: '',
        repoDir: config?.repoDir,
        projectId,
        home,
        projectPath,
      })
      if (fromTombstone.titleSource !== 'fallback') Object.assign(resolved, fromTombstone)
    }
    item.title = resolved.title
    item.shortId = resolved.shortId
    item.titleSource = resolved.titleSource
  }
  for (const item of Array.isArray(plan.deletions) ? plan.deletions : []) await decorate(item)
  for (const items of Object.values(plan.buckets ?? {})) {
    if (!Array.isArray(items)) continue
    for (const item of items) await decorate(item)
  }
  return plan
}

/**
 * Довести план до ответа /plan: названия сессий и поля «что реально отправится»
 * (`pushCounts`/`pushSizes`, `pullOnlyProjects`/`pullOnlyCounts`). Поля считает
 * buildPlan; `ensurePlanPushFields` страхует их на обоих путях (child и host) —
 * клиент не должен показывать «к отправке» по общим корзинам, включая pull-only.
 */
async function finishPlan(plan, { home, config } = {}) {
  await decoratePlanTitles(plan, { home, config })
  const { ensurePlanPushFields } = await import('./lib/plan.mjs')
  return ensurePlanPushFields(plan, config)
}

/**
 * План «Проверить»: только чтение.
 *
 * Сравнивает локальные сессии с зеркалом по id и хвостам логов и возвращает
 * шесть корзин плюс список сессий, которые были бы удалены. Ничего не пишет:
 * ни last-run, ни состояние, ни карантин.
 */
async function runPlan(ctx) {
  const githubToken = await resolveGitHubToken(ctx)
  return withHostGitToken(githubToken, () => runPlanWithToken(ctx, githubToken))
}

async function runPlanWithToken(ctx, githubToken = '') {
  const home = dshHome()
  const config = await applySecret(ctx, await loadConfig(home))
  if (Object.keys(config.projects ?? {}).length === 0) {
    return { ok: false, action: 'plan', message: 'Сначала укажите проект в настройках плагина.' }
  }
  // Лок занят записью (child синхронизации, восстановление и т. п.): второй
  // процесс не запускаем и не ждём 30 с — сразу говорим, что зеркало занято.
  const busyLock = await mirrorLockBusy(home)
  if (busyLock !== undefined) {
    return {
      ok: false,
      busy: true,
      skipped: true,
      code: MIRROR_BUSY_CODE,
      action: 'plan',
      message: `синхронизация уже выполняется: ${busyLock.owner === '' ? 'другая операция' : `операция ${busyLock.owner}`} — повторите проверку`,
    }
  }
  const viaChild = await runViaChild(
    'plan',
    syncChildEnv(config, githubToken),
    { record: false },
  )
  if (viaChild !== undefined) {
    // Синхронизация уже идёт другим процессом — это не план, а отказ.
    if (viaChild.skipped === true) return { ok: false, action: 'plan', message: viaChild.message }
    // H2: названия вместо id — в списке удалений и корзинах плана.
    // P0-3 (1.1.14): плюс поля pushCounts/pushSizes/pullOnly* — их читает клиент.
    return finishPlan(viaChild, { home, config })
  }

  // Запасной путь без отдельного Node: host-процесс тоже умеет читать zstd,
  // если сборка это позволяет.
  const started = Date.now()
  try {
    const { buildPlan } = await import('./lib/plan.mjs')
    const plan = await buildPlan({ home, config, dshVersion: await hostDshVersion() })
    return finishPlan({ ...plan, mode: 'host', durationMs: Date.now() - started }, { home, config })
  } catch (error) {
    return {
      ok: false,
      action: 'plan',
      message: `план не построен: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * «Применить удаления (N)»: подтверждённое удаление из зеркала в карантин.
 * Без `confirm: true` ничего не делает и просит подтверждение.
 */
async function runPrune(ctx, payload = {}) {
  const githubToken = await resolveGitHubToken(ctx)
  return withHostGitToken(githubToken, () => runPruneWithToken(ctx, payload, githubToken))
}

async function runPruneWithToken(ctx, payload = {}, githubToken = '') {
  const home = dshHome()
  if (payload?.confirm !== true) {
    return {
      ok: false,
      action: 'prune',
      code: 'confirm-required',
      message: 'удаление из зеркала выполняется только с подтверждением: нажмите «Применить удаления» и подтвердите',
    }
  }
  const config = await applySecret(ctx, await loadConfig(home))
  if (Object.keys(config.projects ?? {}).length === 0) {
    return { ok: false, action: 'prune', message: 'Сначала укажите проект в настройках плагина.' }
  }
  const requestedIds = normalizeIdList(payload.ids)
  const ids = requestedIds.length > 0 ? requestedIds : undefined
  // Лок — источник истины: если зеркало уже пишет другой процесс, второй child
  // не запускаем (он всё равно подождёт и вернёт skipped).
  const busyLock = await mirrorLockBusy(home)
  if (busyLock !== undefined) {
    return {
      ok: false,
      busy: true,
      skipped: true,
      code: MIRROR_BUSY_CODE,
      action: 'prune',
      message: `зеркало занято: ${busyLock.owner === '' ? 'другая операция' : `операция ${busyLock.owner}`} выполняется — повторите позже`,
    }
  }
  const viaChild = await runViaChild(
    'prune',
    syncChildEnv(config, githubToken),
    { record: true, ids },
  )
  if (viaChild !== undefined) {
    invalidateSessionStates()
    if (viaChild.skipped === true) return { ok: false, action: 'prune', message: viaChild.message }
    // «Вместе с N субагентами»: родитель уходит в карантин не один.
    decoratePruneChildren(viaChild)
    return viaChild
  }

  const started = Date.now()
  try {
    // Host-путь (дочерний Node не найден): подтверждённое удаление пишет в
    // зеркало — только под общим локом.
    const outcome = await mirrorWrite('prune', async () => {
      const { applyDeletions } = await import('./lib/sync.mjs')
      return applyDeletions({ home, config, confirm: true, ids, dshVersion: await hostDshVersion() })
    })
    if (outcome?.busy === true) {
      return {
        ...mirrorBusyBody(outcome, { action: 'prune' }),
        skipped: true,
        at: new Date().toISOString(),
        mode: 'host',
        durationMs: Date.now() - started,
      }
    }
    const summary = outcome
    if (summary?.layers?.secondary?.status === 'queued') {
      try {
        await queueSecondarySync(home, config)
      } catch (error) {
        console.warn('[dsh-sync] не удалось поставить резерв в очередь после prune:', error)
      }
    }
    const record = {
      ok: true,
      at: new Date().toISOString(),
      action: 'prune',
      mode: 'host',
      message: summary.message ?? `удалено в карантин: ${summary.removed}`,
      removed: summary.removed,
      removedIds: summary.removedIds ?? [],
      removedReason: summary.removedReason ?? '',
      reasons: summary.reasons ?? ['manual'],
      by: summary.by ?? ['owner'],
      removedDetails: summary.removedDetails ?? [],
      committed: summary.committed === true,
      skippedDeletions: summary.skippedDeletions,
      childrenQuarantined: summary.childrenQuarantined ?? 0,
      childrenMissing: summary.childrenMissing ?? [],
      orphanIds: summary.orphanIds ?? summary.orphansProtected ?? [],
      durationMs: Date.now() - started,
    }
    decoratePruneChildren(record)
    await writeLastRun(record)
    invalidateSessionStates()
    if (record.removed > 0) pushNotice('sync', `Удалено в карантин: ${record.removed}. Вернуть можно в карточке «Удалённые».`)
    return record
  } catch (error) {
    const record = {
      ok: false,
      at: new Date().toISOString(),
      action: 'prune',
      mode: 'host',
      message: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    }
    await writeLastRun(record)
    pushNotice('error', `Удаление не выполнено: ${record.message}`)
    return record
  }
}

/**
 * Синхронизация через сторонний плагин: вызываем только опубликованные им
 * методы и не заглядываем внутрь. Ошибки внешнего плагина не роняют карточку —
 * они попадают в отчёт.
 */
async function runViaExternal(external, action) {
  const service = external.service
  const started = Date.now()
  const calls = []
  try {
    if (action !== 'push' && typeof service.pull === 'function') {
      await service.pull()
      calls.push('pull')
    }
    if (action !== 'pull' && typeof service.push === 'function') {
      await service.push()
      calls.push('push')
    }
    if (calls.length === 0 && typeof service.sync === 'function') {
      await service.sync()
      calls.push('sync')
    }
    const record = {
      ok: true,
      at: new Date().toISOString(),
      action,
      mode: 'external',
      external: external.name,
      message: `синхронизация выполнена через ${external.name} (${calls.join(' + ')})`,
      durationMs: Date.now() - started,
      pull: null,
      push: null,
    }
    await writeLastRun(record)
    return record
  } catch (error) {
    const record = {
      ok: false,
      at: new Date().toISOString(),
      action,
      mode: 'external',
      external: external.name,
      message: `внешний плагин ${external.name} вернул ошибку: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Date.now() - started,
    }
    await writeLastRun(record)
    return record
  }
}

/** Готовность резервной копии; считается не чаще раза в 10 секунд. */
let backupProgressCache = { at: 0, key: '', value: undefined }

async function readBackupProgress(config) {
  const secondary = config?.secondary
  if (secondary === undefined || secondary === null || secondary.enabled === false) return undefined
  const repoDir = secondary.repoDir
  if (typeof repoDir !== 'string' || repoDir === '') return undefined

  const key = `${repoDir}:${secondary.backend}`
  if (backupProgressCache.value !== undefined && backupProgressCache.key === key && Date.now() - backupProgressCache.at < 10_000) {
    return backupProgressCache.value
  }
  try {
    // Для папки облака крупные сессии тоже доезжают: локальное копирование
    // не ограничено «полутора мегабайтами» WebDAV.
    const value = await backupProgress(repoDir, {
      maxFileBytes: secondary.backend === 'folder' ? Number.POSITIVE_INFINITY : Number(secondary.maxFileBytes ?? 1_500_000),
    })
    backupProgressCache = { at: Date.now(), key, value }
    return value
  } catch {
    return backupProgressCache.value
  }
}

/** Запомнить версию пакета и вернуть предыдущую, если она изменилась. */
async function noteInstalledVersion() {
  try {
    const manifest = fileURLToPath(new URL('./package.json', import.meta.url))
    const current = JSON.parse(await readFile(manifest, 'utf8')).version
    packageVersion = current
    const file = join(dshHome(), 'dsh-sync', INSTALLED_VERSION_FILE)
    let previous
    try {
      previous = JSON.parse(await readFile(file, 'utf8')).version
    } catch {
      previous = undefined
    }
    await mkdir(join(dshHome(), 'dsh-sync'), { recursive: true })
    await writeFile(file, `${JSON.stringify({ version: current, at: new Date().toISOString() }, null, 2)}\n`, 'utf8')

    if (typeof previous !== 'string' || previous === current) return undefined
    // Отметку об обновлении храним на диске: окно должно появиться и после
    // перезапуска DSH, а не только в том процессе, где менялась версия.
    await writeFile(
      join(dshHome(), 'dsh-sync', PENDING_UPDATE_FILE),
      `${JSON.stringify({ from: previous, to: current }, null, 2)}\n`,
      'utf8',
    )
    return previous
  } catch {
    return undefined
  }
}

/** Незакрытая отметка об обновлении (если окно ещё не подтвердили). */
async function readPendingUpdate() {
  try {
    return JSON.parse(await readFile(join(dshHome(), 'dsh-sync', PENDING_UPDATE_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

/** Убрать отметку об обновлении: пользователь нажал «Готово». */
async function clearPendingUpdate() {
  try {
    await rm(join(dshHome(), 'dsh-sync', PENDING_UPDATE_FILE), { force: true })
  } catch {
    // файла нет — и хорошо
  }
}

async function writeLastRun(record) {
  // Аудит 23, п.8: событие вытеснения из очереди видно и в last-run.json.
  const dropped = await readOutboxDropped(dshHome())
  const withDropped = dropped !== null && (record?.outboxDropped === undefined)
    ? { ...record, outboxDropped: { count: dropped.count, kinds: dropped.kinds, at: dropped.at } }
    : record
  await recordRun(dshHome(), withDropped)
}

/**
 * Обновить только `last-run.json`, не дописывая журнал.
 *
 * Нужно для «доводки» результата дочернего процесса (привязка к рабочим
 * пространствам): запуск уже записан один раз, и повторные `recordRun` давали
 * бы дубли в истории (H10).
 */
export async function updateLastRun(record) {
  try {
    await mkdir(join(dshHome(), 'dsh-sync'), { recursive: true })
    // Аудит 23, п.8: доводка результата сохраняет и событие вытеснения очереди.
    const dropped = await readOutboxDropped(dshHome())
    const next = dropped !== null && record !== null && typeof record === 'object' && record.outboxDropped === undefined
      ? { ...record, outboxDropped: { count: dropped.count, kinds: dropped.kinds, at: dropped.at } }
      : record
    await writeFile(
      join(dshHome(), 'dsh-sync', LAST_RUN_FILE),
      `${JSON.stringify(next, null, 2)}\n`,
      'utf8',
    )
  } catch {
    // last-run — вспомогательные данные
  }
}

/**
 * Версия DSH, в котором работает host-часть. Читается из package.json пакета
 * `@deepseek-ai/dsh` по DSH_INSTALL_DIR (внутри app.asar доступно только
 * host-процессу Electron); дочернему процессу передаётся через окружение.
 */
async function hostDshVersion() {
  const env = [process.env.DSH_VERSION, process.env.DSH_SYNC_DSH_VERSION].find(value => typeof value === 'string' && value.trim() !== '')
  if (env !== undefined) return env.trim()
  const dir = process.env.DSH_INSTALL_DIR
  if (typeof dir === 'string' && dir !== '') {
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
      if (typeof manifest?.version === 'string' && manifest.version !== '') return manifest.version
    } catch {
      // версию не знаем — предупреждения не будет
    }
  }
  return undefined
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Максимум тела JSON-запроса: ручные действия присылают на порядки меньше. */
export const MAX_REQUEST_BODY_BYTES = 1_000_000
/** Максимум ids в одном запросе: защита от гигантских списков. */
export const MAX_REQUEST_IDS = 500

/** Ошибка «тело запроса слишком большое»: route() отдаёт её как 413. */
function requestBodyTooLarge(bytes) {
  const error = new Error(`тело запроса больше ${MAX_REQUEST_BODY_BYTES} байт (${bytes})`)
  error.code = 'request/body-too-large'
  error.status = 413
  return error
}

/** Ошибка «битый JSON в теле запроса»: route() отдаёт её как 400. */
function requestBodyInvalid(message) {
  const error = new Error(message)
  error.code = 'request/invalid-json'
  error.status = 400
  return error
}

/** Разобранное тело запроса: маршрут читает поток один раз, handler — из кэша. */
const parsedBodies = new WeakMap()

async function readBody(request) {
  if (request !== null && typeof request === 'object' && parsedBodies.has(request)) {
    const cached = parsedBodies.get(request)
    if (cached instanceof Error) throw cached
    return cached
  }
  let value
  try {
    const declared = Number(request?.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) throw requestBodyTooLarge(declared)
    const raw = typeof request?.text === 'function' ? await request.text() : JSON.stringify(await request.json())
    const text = typeof raw === 'string' ? raw : ''
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > MAX_REQUEST_BODY_BYTES) throw requestBodyTooLarge(bytes)
    if (text.trim() === '') {
      value = {}
    } else {
      try {
        const parsed = JSON.parse(text)
        value = parsed !== null && typeof parsed === 'object' ? parsed : {}
      } catch {
        // Битый JSON — ошибка вызова (400), а не «пустой запрос»: иначе действие
        // молча выполнялось бы с настройками по умолчанию.
        throw requestBodyInvalid('тело запроса — не JSON: запрос отклонён, действие не выполнялось')
      }
    }
  } catch (error) {
    if (request !== null && typeof request === 'object') parsedBodies.set(request, error)
    throw error
  }
  if (request !== null && typeof request === 'object') parsedBodies.set(request, value)
  return value
}

/** Тело запроса как объект: пустое тело — `{}`, битый JSON — ошибка 400. */
async function body(request) {
  return readBody(request)
}

/**
 * Нормализовать список id из тела запроса.
 *
 * Принимает массив или одиночный id, отбрасывает не-строки и дубли, обрезает
 * до MAX_REQUEST_IDS: ручные действия не оперируют тысячами сессий, а огромный
 * список — повод не обрабатывать его целиком.
 */
export function normalizeIdList(value, limit = MAX_REQUEST_IDS) {
  const raw = Array.isArray(value) ? value : value !== undefined && value !== null ? [value] : []
  const ids = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id === '' || ids.includes(id)) continue
    ids.push(id)
    if (ids.length >= limit) break
  }
  return ids
}

/**
 * Отпечаток локального стора: меняется, когда в сессиях появляются события.
 * Берётся у сервиса сессий, поэтому не зависит от доступа к каталогу.
 */
async function computeFingerprint(ctx) {
  const persistence = ctx?.get?.('sessionPersistence')
  if (persistence === undefined || persistence === null || typeof persistence.list !== 'function') return ''
  try {
    const list = await persistence.list()
    return (list ?? [])
      .map(snapshot => `${snapshot?.header?.id ?? '?'}:${snapshot?.sizeBytes ?? 0}:${Math.trunc(Number(snapshot?.mtimeMs) || 0)}`)
      .sort()
      .join('|')
  } catch {
    return ''
  }
}

/**
 * Локальные сессии для назначения владельца: сначала через сервис DSH
 * (`sessionPersistence`), затем обход каталога `sessions` — как в
 * `localSessionsFor`. Возвращает идентификаторы, а не логи: план владельцев
 * читает только `session.json` зеркала.
 */
async function localSessionIdsForOwners(ctx, home) {
  try {
    const located = await localSessionsFor(ctx, home, '')
    const ids = (located?.sessions ?? [])
      .map((session) => session?.id)
      .filter((id) => typeof id === 'string' && id !== '')
    if (ids.length > 0) return ids
  } catch {
    // сервис недоступен — падаем в обход каталога
  }
  return [...await existingSessionIds(home)]
}

/**
 * P1-2C: в одном такте назначаем владельца только тем локальным сессиям,
 * у которых ещё нет `session.json` в зеркале (новая локальная). Импортированные
 * и старые локальные (со своим sidecar'ом) не трогаем — для них есть явная
 * миграция `dsh-sync rules owners --apply`.
 *
 * Сессии, которые такт уже рассмотрел и не назначил, запоминаются в памяти
 * (`automation.ownerSettled`), чтобы не перечитывать sidecar'ы каждую минуту.
 */
async function autoAssignOwnersTick(ctx, home, config) {
  if (config?.rules?.autoOwner === false) return { assigned: 0, disabled: true }
  const localSessions = await localSessionIdsForOwners(ctx, home)
  if (localSessions.length === 0) return { assigned: 0 }
  const rules = await readSessionRules(home)
  const settled = automation.ownerSettled
  const candidates = []
  for (const rawId of localSessions) {
    const id = normalizeSessionId(rawId)
    if (id === '' || settled.has(id)) continue
    const owner = rules?.sessions?.[id]?.ownerDevice
    if (typeof owner === 'string' && owner.trim() !== '') continue
    candidates.push(id)
  }
  if (candidates.length === 0) return { assigned: 0 }
  const result = await autoAssignOwners({ home, config, localSessions: candidates })
  const assignedIds = new Set((result.entries ?? []).map((entry) => normalizeSessionId(entry.id)))
  for (const id of candidates) {
    if (!assignedIds.has(id)) settled.add(id)
  }
  return result
}

/** Дописать итог автоназначения в last-run (панель «Правила» видит счётчик). */
async function noteOwnerAssignment(home, assigned) {
  if (!Number.isFinite(assigned) || assigned <= 0) return
  automation.ownerAssignedLast = (Number(automation.ownerAssignedLast) || 0) + assigned
  const last = await readLastRunInfo(home)
  if (last === null || typeof last !== 'object') return
  const patched = {
    ...last,
    ownerAssigned: (Number(last.ownerAssigned ?? 0) || 0) + assigned,
  }
  if (patched.rules !== null && typeof patched.rules === 'object') {
    patched.rules = {
      ...patched.rules,
      ownerAssigned: (Number(patched.rules.ownerAssigned ?? 0) || 0) + assigned,
    }
  }
  await updateLastRun(patched)
}

/**
 * Контекст активной сессии и примерная цена следующего шага.
 *
 * Читаем только локальный лог (незеркальный), кешируем по mtime/size: каждый
 * опрос UI не должен заново распаковывать 10–15 МБ. Значения — оценка по
 * тарифам dsh-expenses; это не бухгалтерский отчёт, а ориентир для экономии.
 */
const contextUsageCache = new Map()

function isPeakUtcNow(now = Date.now()) {
  const d = new Date(now)
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes()
  return (minutes >= 60 && minutes < 240) || (minutes >= 360 && minutes < 600)
}

async function contextPrice(home, model, peak) {
  try {
    const cached = JSON.parse(await readFile(join(home, 'dsh-expenses', 'overview-cache.json'), 'utf8'))
    const rows = cached?.pricing?.models
    if (!Array.isArray(rows)) return null
    const wanted = String(model ?? '').trim().toLowerCase()
    const row = rows.find(item => String(item?.id ?? '').toLowerCase() === wanted)
    if (!row) return null
    const pick = (kind) => Number(row?.[kind]?.[peak ? 'peak' : 'offPeak'] ?? NaN)
    const rates = {
      cacheHit: pick('cacheHit'),
      cacheMiss: pick('cacheMiss'),
      output: pick('output'),
    }
    return Object.values(rates).every(Number.isFinite) ? rates : null
  } catch {
    return null
  }
}

async function findLocalSessionLog(home, sessionId) {
  const raw = String(sessionId ?? '').trim()
  if (raw === '') return ''
  const id = raw.startsWith('session-') ? raw : `session-${raw}`
  try {
    const root = join(home, 'sessions')
    for (const project of await readdir(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue
      const file = join(root, project.name, id, 'session.v4.jsonl.zstd')
      if (existsSync(file)) return { id, file }
    }
  } catch {
    // нет sessions — индикатор просто скрыт
  }
  return ''
}

async function contextUsageForSession(home, sessionId) {
  const located = await findLocalSessionLog(home, sessionId)
  if (!located) return null
  let st
  try { st = await stat(located.file) } catch { return null }
  const cacheKey = `${located.id}|${st.mtimeMs}|${st.size}`
  if (contextUsageCache.has(cacheKey)) return contextUsageCache.get(cacheKey)
  let bytes
  try { bytes = await readFile(located.file) } catch { return null }
  let lastUsage = null
  let lastConfig = null
  for (const [start, end] of frameSlices(bytes)) {
    const text = decodeFrame(bytes, start, end)
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.type === 'request/header') {
        lastConfig = event.data?.header?.config ?? lastConfig
      }
      if (event.type === 'assistant/message') {
        const usage = event.data?.message?.usage ?? event.data?.usage ?? event.data?.result?.usage
        if (usage && typeof usage === 'object') lastUsage = usage
      }
    }
  }
  if (!lastUsage) { if (contextUsageCache.size > 200) contextUsageCache.clear(); return null }
  const inputTokens = Number(lastUsage.inputTokens ?? 0) || 0
  const cacheReadTokens = Number(lastUsage.cacheReadTokens ?? 0) || 0
  const cacheWriteTokens = Number(lastUsage.cacheWriteTokens ?? 0) || 0
  const outputTokens = Number(lastUsage.outputTokens ?? 0) || 0
  const totalTokens = Number(lastUsage.totalTokens ?? 0) || (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens)
  const peak = isPeakUtcNow()
  const rates = await contextPrice(home, lastConfig?.model, peak)
  let stepCostUsd = null
  if (rates) {
    stepCostUsd = (
      cacheReadTokens * rates.cacheHit
      + (inputTokens + cacheWriteTokens) * rates.cacheMiss
      + outputTokens * rates.output
    ) / 1_000_000
  }
  const value = {
    ok: true,
    sessionId: located.id,
    contextTokens: totalTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    model: lastConfig?.model ?? '',
    reasoningEffort: lastConfig?.reasoningEffort ?? '',
    stepCostUsd,
    peak,
    updatedAt: new Date().toISOString(),
  }
  if (contextUsageCache.size > 200) contextUsageCache.clear()
  contextUsageCache.set(cacheKey, value)
  return value
}

/**
 * Один такт фоновой синхронизации: приём по расписанию и отправка при
 * изменениях, но не чаще заданного окна.
 */
async function autoTick(ctx) {
  if (automation.running) return
  automation.lastTickAt = Date.now()

  const home = dshHome()
  const startupRun = startupIsActive(home)
  // Первый такт после старта: поднимаем сохранённую паузу, чтобы перезапуск
  // DSH не обнулял backoff и не «долбил» недоступное зеркало.
  if (automation.stateRestored !== true) {
    restoreAutomationState(home)
    automation.stateRestored = true
  }
  let config
  try {
    config = await loadConfig(home)
  } catch {
    if (startupRun) startupFail(home, 'Не удалось прочитать настройки синхронизации')
    return
  }
  const options = config.autoSync ?? {}
  if (options.enabled === false || Object.keys(config.projects ?? {}).length === 0) {
    if (startupRun) updateStartupState(home, { enabled: false, active: false, phase: 'disabled', percent: 0, message: 'Автосинхронизация выключена' })
    // Автосинхронизация выключена в настройках — машина состояний «paused»,
    // фоновых попыток нет.
    automation.state = 'paused'
    void persistAutomationState(home)
    return
  }
  // Пауза после ошибки pull/push (экспоненциальный backoff): такт пропускаем,
  // ручные действия маршрут /run не блокируются — они вызывают runSync напрямую.
  if (!startupRun && Number(automation.backoff.nextAt ?? 0) > Date.now()) {
    automation.state = 'backoff'
    void persistAutomationState(home)
    return
  }

  automation.running = true
  automation.state = 'running'
  let startupPull = null
  let startupPush = null
  if (startupRun) automation.backoff = emptyBackoff()
  try {
    const now = Date.now()
    const pullEvery = Math.max(60_000, (options.pullIntervalMinutes ?? 15) * 60_000)
    const pushEvery = Math.max(0, (options.pushMinIntervalMinutes ?? 5) * 60_000)
    const retryMs = 60_000

    // Приём: при старте — всегда (если не выключен), дальше по интервалу.
    // Неудачная попытка повторяется через минуту, а не через четверть часа.
    const pullDue = startupRun
      ? true
      : automation.lastPullAt === 0
        ? options.pullOnStart !== false
        : now - automation.lastPullAt >= (automation.lastPullOk ? pullEvery : retryMs)

    if (pullDue) {
      if (startupRun) updateStartupState(home, { phase: 'pull', percent: 10, message: 'Проверяем облако и локальные сессии…' })
      const record = await runSync(ctx, 'pull')
      startupPull = record
      automation.lastPullAt = Date.now()
      if (record?.busy === true) {
        // Лок занят другой операцией — такт пропущен, это не ошибка.
        automation.lastPullOk = true
      } else {
        automation.lastPullOk = record?.ok === true
        if (record?.ok !== true) automation.lastError = String(record?.message ?? '')
      }
      if (startupRun) {
        updateStartupState(home, {
          phase: 'push',
          percent: record?.ok === true ? 62 : 35,
          message: record?.ok === true ? 'Сверка завершена. Проверяем локальные изменения…' : 'Не удалось получить облачное состояние',
        })
      }
    } else if (automation.lastPullAt === 0) {
      automation.lastPullAt = Date.now()
    }

    // 1.1.63: автоназначение владельца выключено. После каждого приёма снимаем
    // ownerDevice с унаследованных автоматических правил (старые устройства
    // могли снова прислать их в профиле), иначе они заблокируют push.
    if (config.rules?.autoOwner === false) {
      try {
        const released = await releaseLegacyAutoOwners({ home, repoDir: config.repoDir })
        if (released.released > 0) automation.legacyOwnerReleased = (Number(automation.legacyOwnerReleased) || 0) + released.released
      } catch {
        // очистка правил не должна отменять сам такт
      }
    }

    // P1-2C: после приёма в зеркале уже есть sidecar'ы всех известных сессий,
    // поэтому граница «своя/импортированная» однозначна: назначаем владельца
    // только новым локальным (sidecar'а ещё нет), до отправки. Импортированные
    // не трогаем — их владелец назначит у себя, правило приедет профилем.
    let ownerAssigned = 0
    if (config.rules?.autoOwner !== false) {
      try {
        const auto = await autoAssignOwnersTick(ctx, home, config)
        ownerAssigned = Number(auto?.assigned ?? 0) || 0
      } catch (error) {
        automation.lastError = error instanceof Error ? error.message : String(error)
      }
    }

    if (options.pushOnChange !== false) {
      const fingerprint = await computeFingerprint(ctx)
      const changed = fingerprint !== '' && fingerprint !== automation.fingerprint
      const pushDue = now - automation.lastPushAt >= (automation.lastPushOk === false ? retryMs : pushEvery)

      // Удаление сессии плагином удаления не меняет размер логов, зато сразу
      // уменьшает список сессий рабочего пространства — отправляем без задержки.
      const workspaceCount = countWorkspaceSessions(ctx)
      const shrunk = automation.workspaceCount !== undefined && workspaceCount < automation.workspaceCount
      automation.workspaceCount = workspaceCount

      if ((changed && pushDue) || shrunk) {
        if (startupRun) updateStartupState(home, { phase: 'push', percent: 75, message: 'Отправляем локальные изменения в облако…' })
        const record = await runSync(ctx, 'push')
        startupPush = record
        automation.lastPushAt = Date.now()
        if (record?.busy === true) {
          // Другая запись держит зеркало — отправим на следующем такте.
          automation.lastPushOk = true
        } else {
          automation.lastPushOk = record?.ok === true
          automation.lastError = record?.ok === true ? '' : String(record?.message ?? '')
          if (record?.ok === true) automation.fingerprint = fingerprint
        }
        if (startupRun) updateStartupState(home, { phase: 'applying', percent: 92, message: 'Проверяем результат и готовим сессии…' })
      }
    }

    // Итог автоназначения — после push: его запись last-run не должна затереть
    // счётчик назначенных владельцев.
    if (ownerAssigned > 0) {
      await noteOwnerAssignment(home, ownerAssigned)
      // Предупреждение один раз за процесс: это заметное изменение правил.
      if (!automation.ownerNoticeShown) {
        automation.ownerNoticeShown = true
        pushNotice('info', `Назначены владельцы сессий: ${ownerAssigned}. Отправлять их теперь может только это устройство.`)
      }
    }
    if (startupRun) {
      const pullOk = startupPull?.ok === true
      const pushOk = startupPush === null || startupPush?.ok === true
      if (pullOk && pushOk) {
        startupComplete(home, {
          ok: true,
          pull: startupPull?.pull ?? startupPull ?? null,
          push: startupPush?.push ?? startupPush ?? null,
          removed: Number(startupPull?.removed ?? 0) + Number(startupPush?.removed ?? 0),
          message: automation.lastError,
        })
      } else {
        startupFail(home, startupPull?.message || startupPush?.message || automation.lastError || 'Синхронизация не завершена')
      }
    }
  } catch (error) {
    automation.lastError = error instanceof Error ? error.message : String(error)
    if (startupRun) startupFail(home, automation.lastError)
    // Ошибка вне pull/push (например, отпечаток локального стора): повтор
    // автоматически не планируем, но панель должна честно показать error.
    if (automation.state !== 'backoff') automation.state = 'error'
  } finally {
    automation.running = false
    if (automation.state === 'running') {
      automation.state = Number(automation.backoff.nextAt ?? 0) > Date.now() ? 'backoff' : 'idle'
    }
    // Итоговое состояние/backoff такта сохраняем для следующего запуска DSH.
    void persistAutomationState(home)
  }
}

/** Пути всех workspace, которые видит DSH. */
function workspacePaths(ctx) {
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
      return (registry.list() ?? [])
        .map(workspace => workspace?.path ?? workspace?.record?.path)
        .filter(path => typeof path === 'string' && path.length > 0)
    }
  } catch {
    // реестр недоступен — работаем без него
  }
  return []
}

/** Имена репозиториев, которые имеет смысл искать в аккаунте. */
const REPO_CANDIDATES = ['dsh-sessions', 'dsh-sync-sessions', 'dsh-sync']

/**
 * Найти репозиторий зеркала по токену GitHub из хранилища DSH. Только чтение:
 * запрашиваем логин и наличие репозитория с ожидаемым именем.
 */
async function discoverRepository(ctx) {
  let token
  try {
    const credentials = ctx?.get?.('credentials')
    const hit = await credentials?.resolve?.('GITHUB_TOKEN')
    token = typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : undefined
  } catch {
    token = undefined
  }
  if (token === undefined) return undefined

  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-sync',
    'x-github-api-version': '2022-11-28',
  }

  try {
    const me = await fetch('https://api.github.com/user', { headers })
    if (!me.ok) return undefined
    const login = (await me.json())?.login
    if (typeof login !== 'string' || login.length === 0) return undefined

    for (const name of REPO_CANDIDATES) {
      const response = await fetch(`https://api.github.com/repos/${login}/${name}`, { headers })
      if (!response.ok) continue
      const repo = await response.json()
      if (typeof repo?.clone_url === 'string') return repo.clone_url
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Если проекты не настроены, взять первый workspace из DSH: путь и id
 * подставляются сами. Если не задан репозиторий — попробовать найти его в
 * аккаунте GitHub по сохранённому токену.
 */
async function ensureProjectDefaults(ctx) {
  const home = dshHome()
  // Повреждённый файл не перезаписываем дефолтами: иначе одна активация
  // потеряет remote, проекты и выключенный автоудалён. loadConfig уже оставил
  // рядом копию `.corrupt-last`, пользователь исправит файл сам.
  if (await configFileBroken(home)) {
    console.warn('[dsh-sync] dsh-sync.json не читается; настройки не перезаписываю. Рядом лежит копия .corrupt-last.')
    return await loadConfig(home)
  }
  const config = await loadConfig(home)
  let changed = false

  if (Object.keys(config.projects ?? {}).length === 0) {
    const paths = workspacePaths(ctx)
    const path = paths[0]
    if (typeof path === 'string' && path.length > 0) {
      const folder = path.split(/[\\/]/).filter(Boolean).pop() ?? 'default'
      const id = folder.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default'
      config.projects = { [id]: { path, title: folder } }
      changed = true
    }
  }

  if ((config.remote ?? '').length === 0) {
    const remote = await discoverRepository(ctx)
    if (remote !== undefined) {
      config.remote = remote
      changed = true
    }
  }

  if (changed) await saveConfig(home, config)
  return config
}

/**
 * Создать приватный репозиторий для зеркала и прописать его в настройках.
 * Токен читается из хранилища DSH и в браузер не возвращается.
 */
async function createRepository(ctx) {
  const home = dshHome()
  const config = await loadConfig(home)

  let token
  try {
    const credentials = ctx?.get?.('credentials')
    const hit = await credentials?.resolve?.('GITHUB_TOKEN')
    token = typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : undefined
  } catch {
    token = undefined
  }
  if (token === undefined) {
    return {
      ok: false,
      code: 'no-token',
      message: 'В хранилище DSH нет токена GitHub. Создайте приватный репозиторий вручную и вставьте его HTTPS-адрес в поле выше.',
    }
  }

  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-sync',
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  }
  const repoName = 'dsh-sessions'

  try {
    const me = await fetch('https://api.github.com/user', { headers })
    if (!me.ok) {
      return { ok: false, code: 'unauthorized', message: `GitHub не принял токен (${me.status}). Обновите токен в настройках DSH.` }
    }
    const login = (await me.json())?.login
    if (typeof login !== 'string' || login.length === 0) {
      return { ok: false, code: 'no-login', message: 'Не удалось определить владельца токена на GitHub.' }
    }

    const existing = await fetch(`https://api.github.com/repos/${login}/${repoName}`, { headers })
    if (existing.ok) {
      const repo = await existing.json()
      const remote = typeof repo?.clone_url === 'string' ? repo.clone_url : ''
      if (remote !== '') {
        config.remote = remote
        await saveConfig(home, config)
        return { ok: true, created: false, remote, message: `Репозиторий уже существует: ${login}/${repoName}` }
      }
    }

    const created = await fetch('https://api.github.com/user/repos', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: repoName,
        private: true,
        description: 'Зеркало сессий DeepSeek Harness (dsh-sync)',
        auto_init: false,
      }),
    })
    if (!created.ok) {
      const detail = await created.text().catch(() => '')
      return {
        ok: false,
        code: 'create-failed',
        message: `GitHub ответил ${created.status}: ${detail.slice(0, 200)}. Создайте приватный репозиторий вручную и вставьте адрес в поле.`,
      }
    }
    const repo = await created.json()
    const remote = typeof repo?.clone_url === 'string' ? repo.clone_url : ''
    if (remote === '') {
      return { ok: false, code: 'no-url', message: 'Репозиторий создан, но GitHub не вернул адрес. Скопируйте HTTPS-адрес вручную.' }
    }
    config.remote = remote
    await saveConfig(home, config)
    return { ok: true, created: true, remote, message: `Создан приватный репозиторий ${login}/${repoName}` }
  } catch (error) {
    return {
      ok: false,
      code: 'network',
      message: `Не удалось связаться с GitHub: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Состояние каждой сессии для индикатора в списке: зелёный — совпадает с
 * зеркалом, оранжевый — есть неотправленные изменения, красный — ещё не
 * уезжала, серый — локальная (не синхронизируется). Дополнительно панель
 * получает режим, признак привязки к рабочему пространству и сведения о
 * последнем запуске.
 *
 * Собственный TTL у функции больше не нужен: `/sessions` отдаётся из общего
 * снапшота состояния (lib/state-snapshot.mjs), где кэш, single-flight и
 * инвалидация уже учтены — иначе внутренний кэш отдавал бы устаревшие данные
 * раньше, чем общий снапшот успевает пересобраться.
 */

/** Все сессии, привязанные к рабочим пространствам (или undefined без реестра). */
function workspaceAttachedIds(ctx) {
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    if (registry === undefined || registry === null || typeof registry.list !== 'function') return undefined
    const ids = new Set()
    for (const workspace of registry.list() ?? []) {
      for (const id of workspace?.sessionIds ?? []) {
        if (typeof id === 'string') ids.add(id)
      }
    }
    return ids
  } catch {
    return undefined
  }
}

// --- P1-4: пустые сессии -----------------------------------------------------

/**
 * Открытые сейчас сессии: пустой лог живой сессии не трогаем даже после
 * порога. Берём и реестр сессий, и реестр агентов (id совпадают).
 */
function activeSessionIds(ctx) {
  const ids = new Set()
  try {
    const sessions = ctx?.get?.('sessions')
    if (sessions !== undefined && sessions !== null && typeof sessions.list === 'function') {
      for (const session of sessions.list() ?? []) {
        const id = normalizeSessionId(typeof session?.id === 'string' ? session.id : '')
        if (id !== '') ids.add(id)
      }
    }
  } catch {
    // реестр сессий недоступен — защищает хотя бы lock файла
  }
  try {
    const agents = ctx?.get?.('agents')
    if (agents !== undefined && agents !== null && typeof agents.list === 'function') {
      for (const agent of agents.list() ?? []) {
        const raw = typeof agent?.id === 'string'
          ? agent.id
          : typeof agent?.session?.header?.id === 'string' ? agent.session.header.id : ''
        const id = normalizeSessionId(raw)
        if (id !== '') ids.add(id)
      }
    }
  } catch {
    // реестр агентов необязателен
  }
  return ids
}

/**
 * Всё, что нужно авто-карантину пустых сессий: локальные сессии, привязка к
 * рабочим пространствам, защита правилом/объявлением, активные сессии и
 * активные метки удаления.
 */
async function blankQuarantineSources(ctx, home, config) {
  const sessions = []
  const seen = new Set()
  for (const [projectId, entry] of Object.entries(config.projects ?? {})) {
    const projectPath = typeof entry?.path === 'string' ? entry.path : ''
    if (projectPath === '') continue
    let located
    try {
      located = await localSessionsFor(ctx, home, projectPath)
    } catch {
      continue
    }
    for (const session of located.sessions) {
      if (typeof session.path !== 'string' || session.path === '') continue
      const id = normalizeSessionId(session.id)
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      const dir = dirname(session.path)
      sessions.push({
        id,
        path: session.path,
        dir,
        title: typeof session.title === 'string' ? session.title : '',
        // Связь субагента: нужна для наследования правил (protect у родителя).
        parent: typeof session.parent === 'string' ? session.parent : '',
        projectId,
        // Lock-файл есть у открытой DSH сессии: даже если реестр недоступен,
        // текущую сессию карантин не тронет.
        locked: existsSync(join(dir, 'session.lock')),
      })
    }
  }

  const attached = await workspaceAttachedSessionIds(home).catch(() => new Set())
  const registryAttached = workspaceAttachedIds(ctx)
  if (registryAttached !== undefined) {
    for (const id of registryAttached) attached.add(normalizeSessionId(id))
  }

  // Защита правилом (protect/пресет) и режимом «локальная навсегда».
  const protectedIds = new Set()
  try {
    const rules = await readSessionRules(home)
    for (const [projectId] of Object.entries(config.projects ?? {})) {
      const projectSessions = sessions.filter(session => session.projectId === projectId)
      if (projectSessions.length === 0) continue
      const groups = buildSessionGroups(projectSessions.map(session => ({
        id: session.id,
        header: { id: session.id, parentSession: session.parent ?? '' },
      })))
      const resolved = resolveRulesForSessions({
        rules,
        sessions: projectSessions,
        groups,
        workspaceId: projectId,
        deviceId: config.deviceId,
      })
      for (const [sessionId, rule] of resolved) {
        if (protectsFromBlankCleanup(rule)) protectedIds.add(normalizeSessionId(sessionId))
      }
    }
  } catch {
    // правила недоступны: защита не сработает, но остальные проверки на месте
  }
  try {
    const localOnly = await localOnlyState({ home, config })
    for (const id of localOnly?.ids ?? []) protectedIds.add(normalizeSessionId(id))
  } catch {
    // объявления локальности необязательны
  }

  const tombstoneIds = new Set()
  try {
    const tombstones = await readTombstones(config.repoDir)
    for (const [sessionId, mark] of Object.entries(tombstones.sessions ?? {})) {
      if (isActiveTombstone(mark)) tombstoneIds.add(normalizeSessionId(sessionId))
    }
  } catch {
    // метки недоступны — карантин всё равно проверит остальное
  }

  return { sessions, active: activeSessionIds(ctx), attached, protectedIds, tombstoneIds }
}

/**
 * Авто-карантин пустых сессий: часовой проход в host-части и ручная кнопка
 * «Убрать пустые сейчас». Без `confirm` возвращает план и `confirmRequired`.
 *
 * Пустые сессии не отправляются в зеркало (push) и не принимаются из него
 * (pull); здесь локальная копия через `blankQuarantineHours` часов уходит в
 * `dsh-sync/deleted/<stamp>/<id>` с причиной `blank`.
 */
export async function runBlankQuarantine(ctx, options = {}) {
  const home = dshHome()
  const config = await loadConfig(home)
  const configuredHours = normalizeBlankQuarantineHours(config.blankQuarantineHours)
  const manual = options.manual === true
  // 0 — авто-карантин выключен, но кнопка «Убрать пустые сейчас» работает:
  // она убирает пустые независимо от возраста (после подтверждения).
  if (!manual && configuredHours === 0 && options.hours === undefined) {
    return {
      ok: true,
      off: true,
      hours: 0,
      quarantined: 0,
      ids: [],
      candidates: [],
      skipped: {},
      configuredHours: 0,
    }
  }
  const hours = normalizeBlankQuarantineHours(
    options.hours !== undefined ? options.hours : configuredHours,
    configuredHours,
  )
  const sources = await blankQuarantineSources(ctx, home, config)
  const result = await quarantineBlankSessions({
    home,
    sessions: sources.sessions,
    hours,
    now: Number.isFinite(options.now) ? Number(options.now) : Date.now(),
    dryRun: options.dryRun === true,
    confirm: options.confirm === true,
    manual,
    attachedIds: sources.attached,
    protectedIds: sources.protectedIds,
    activeIds: sources.active,
    tombstoneIds: sources.tombstoneIds,
    deviceId: config.deviceId,
  })
  if ((result.quarantined ?? 0) > 0 || options.dryRun === true) {
    clearBlankCache()
    invalidateSessionStates()
  }
  return { ...result, configuredHours }
}

/** Часовой проход авто-карантина: без наложения и без падения таймера. */
async function blankQuarantineTick(ctx) {
  if (automation.blankRunning === true) return
  automation.blankRunning = true
  try {
    const result = await runBlankQuarantine(ctx, { confirm: true })
    if (result.off !== true) automation.lastBlankAt = Date.now()
    if ((result.quarantined ?? 0) > 0) {
      pushNotice('info', `Пустых сессий убрано в карантин: ${result.quarantined}`)
    }
  } catch (error) {
    automation.lastBlankError = error instanceof Error ? error.message : String(error)
  } finally {
    automation.blankRunning = false
  }
}

/**
 * Рабочие пространства и карта «сессия → пространство».
 *
 * Источник — реестр DSH (он знает живые пространства), запасной — стор
 * `storages/workspace.json`. Карта нужна двум вещам: привязке (уже была) и
 * умолчанию режима для новых сессий каждого пространства.
 */
async function workspaceDirectory(ctx, home) {
  const workspaces = []
  const sessionWorkspace = {}
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
      for (const workspace of registry.list() ?? []) {
        const id = typeof workspace?.id === 'string' ? workspace.id.trim() : ''
        if (id === '') continue
        const path = typeof workspace?.path === 'string'
          ? workspace.path
          : typeof workspace?.record?.path === 'string' ? workspace.record.path : ''
        const title = typeof workspace?.title === 'string' && workspace.title.trim() !== ''
          ? workspace.title.trim()
          : typeof workspace?.record?.title === 'string' && workspace.record.title.trim() !== ''
            ? workspace.record.title.trim()
            : path
        const sessionIds = (Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [])
          .filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
        workspaces.push({ id, title, path, sessionIds })
        for (const sessionId of sessionIds) {
          if (sessionWorkspace[sessionId] === undefined) sessionWorkspace[sessionId] = id
        }
      }
    }
  } catch {
    // реестр недоступен — берём стор
  }
  if (workspaces.length === 0) {
    try {
      const local = await readLocalWorkspaces(home)
      for (const workspace of local?.workspaces ?? []) {
        const id = typeof workspace?.id === 'string' ? workspace.id.trim() : ''
        if (id === '') continue
        const sessionIds = (workspace?.sessionIds ?? []).filter(sessionId => typeof sessionId === 'string')
        workspaces.push({ id, title: workspace.title ?? workspace.path, path: workspace.path, sessionIds })
        for (const sessionId of sessionIds) {
          if (sessionWorkspace[sessionId] === undefined) sessionWorkspace[sessionId] = id
        }
      }
    } catch {
      // стора ещё нет — пространств нет
    }
  }
  return { workspaces, sessionWorkspace }
}

/** Запись реестра синхронизации для сессии (реестр хранит числовой `at`). */
function ledgerEntry(ledger, sessionId) {
  const key = typeof sessionId === 'string' && sessionId.startsWith('session-') ? sessionId : `session-${sessionId}`
  return ledger.sessions[key] ?? ledger.sessions[sessionId]
}

/** Последний запуск синхронизации из журнала. */
async function readLastRunInfo(home) {
  try {
    return JSON.parse(await readFile(join(home, 'dsh-sync', LAST_RUN_FILE), 'utf8'))
  } catch {
    return null
  }
}

/**
 * Свежее название живой сессии от DSH.
 *
 * `sessions.get(id)` отдаёт открытую сессию, а сервис `sessionTitle` складывает
 * из её событий последнее `session/title` — переименование в левой панели видно
 * сразу, без чтения лога. Для закрытых сессий сервисов/сессии нет: возвращаем
 * '' и caller идёт по цепочке лог → зеркало → «Без названия».
 */
function liveSessionTitle(ctx, sessionId) {
  try {
    const sessions = ctx?.get?.('sessions')
    if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') return ''
    const session = sessions.get(sessionId)
    if (session === undefined || session === null) return ''
    const titles = ctx?.get?.('sessionTitle')
    if (titles === undefined || titles === null || typeof titles.get !== 'function') return ''
    const snapshot = titles.get(session)
    return typeof snapshot?.title === 'string' ? snapshot.title.replace(/\s+/g, ' ').trim() : ''
  } catch {
    return ''
  }
}

async function sessionStates(ctx) {
  const home = dshHome()
  const config = await loadConfig(home)
  const ledger = await readLedger(home)
  const directory = await workspaceDirectory(ctx, home)
  const attached = Object.keys(directory.sessionWorkspace).length > 0
    ? new Set(Object.keys(directory.sessionWorkspace))
    : workspaceAttachedIds(ctx)
  // Новые сессии получают умолчание своего рабочего пространства до того, как
  // индикатор решит, облачная она или локальная.
  const modes = (await applyWorkspaceDefaults(home, { workspaceIdBySession: directory.sessionWorkspace })).modes
  // Объявления «локальная навсегда» (зеркало + домашний реестр): панель
  // показывает бейдж «локальная навсегда» и предлагает миграцию остатка копий.
  const localOnly = await localOnlyState({ home, config }).catch(() => ({ ids: [] }))
  const declaredIds = new Set((Array.isArray(localOnly.ids) ? localOnly.ids : []).map(id => normalizeSessionId(id)))
  const lastRun = await readLastRunInfo(home)
  const offline = lastRun !== null && lastRun.ok === false
  // Идентификаторы конфликтов уже отфильтрованы при записи lastRun: pullOnly-
  // проекты строку не красят. Старые записи с одними conflictIds (без деталей)
  // читаются как раньше — проект конфликта из них не восстановить.
  const conflictDetails = Array.isArray(lastRun?.conflictDetails) ? lastRun.conflictDetails : []
  const conflictIds = new Set(conflictDetails.length > 0
    ? filterConflictsForBadge(conflictDetails, config.projects)
    : (Array.isArray(lastRun?.conflictIds) ? lastRun.conflictIds : []))
  const syncing = automation.running === true
  const states = {}
  const sessions = []
  // Время создания по сессии для производных имён субагентов: в состоянии его
  // нельзя держать отдельным полем (формат строки сессии стабилен), поэтому
  // используем внутреннюю карту. `createdAt` есть у файлового обхода; у
  // sessionPersistence его нет — тогда берём время рождения лога (mtime только
  // как последний вариант: он меняется при каждой записи).
  const createdTimes = new Map()
  // P1-4: пустые сессии — для строки статуса и кнопки «Убрать пустые сейчас».
  const blankIds = []
  let blankHours = 24
  try {
    blankHours = normalizeBlankQuarantineHours(config.blankQuarantineHours)
  } catch {
    blankHours = 24
  }

  for (const [projectId, entry] of Object.entries(config.projects ?? {})) {
    const projectPath = typeof entry?.path === 'string' ? entry.path : ''
    if (projectPath === '') continue
    let located
    try {
      located = await localSessionsFor(ctx, home, projectPath)
    } catch {
      continue
    }
    for (const session of located.sessions) {
      if (typeof session.path !== 'string') continue
      let info
      try {
        info = await stat(session.path)
      } catch {
        info = undefined
      }
      const baseState = sessionState(session.id, info, ledger)
      // P1-4: пустой лог (только заголовок) — в статус и отдельный счётчик.
      // Размер и mtime уже получены: файл > BLANK_MAX_LOG_BYTES не читается.
      let blank = false
      try {
        blank = (await inspectBlankLogFile(session.path, { size: info?.size, mtimeMs: info?.mtimeMs })).blank
      } catch {
        blank = false
      }
      if (blank) blankIds.push(session.id)
      const mode = sessionModeOf(modes, session.id)
      const unattached = attached !== undefined && !attached.has(session.id)
      const badge = sessionBadge({
        mode,
        state: baseState,
        offline,
        conflict: conflictIds.has(session.id),
        unattached,
      })
      // «В облаке есть копия»: у локальной сессии копия зеркала защищена от
      // prune, и панель предлагает удалить её отдельным действием.
      let cloudCopy = false
      let cloudCopyBytes
      if (mode === MODE_LOCAL) {
        const copyDir = cloudCopyPath(config.repoDir, projectId, session.id)
        if (existsSync(copyDir)) {
          cloudCopy = true
          try {
            cloudCopyBytes = (await stat(join(copyDir, 'session.v4.jsonl.zstd'))).size
          } catch {
            cloudCopyBytes = undefined
          }
        }
      }
      const ledgerRecord = ledgerEntry(ledger, session.id)
      states[session.id] = badge
      // H2: вместо голого id — название по цепочке. Для открытой сессии первым
      // идёт живое название DSH (последнее событие session/title из памяти):
      // переименование в левой панели подхватывается сразу. Для остальных —
      // session.title → событие session/title в логе → session.json зеркала →
      // «Без названия». Короткий id остаётся для подсказки.
      const liveTitle = liveSessionTitle(ctx, session.id)
      const resolvedTitle = await resolveSessionTitle({
        id: session.id,
        title: liveTitle !== '' ? liveTitle : session.title,
        preferGiven: liveTitle !== '',
        path: session.path,
        repoDir: config.repoDir,
        projectId,
      })
      const createdMs = Number(session.createdAt)
      const bornMs = info === undefined ? Number.NaN : Number(info.birthtimeMs)
      createdTimes.set(
        session.id,
        Number.isFinite(createdMs) && createdMs > 0 ? createdMs
          : Number.isFinite(bornMs) && bornMs > 0 ? bornMs
            : info?.mtimeMs,
      )
      // R3: форк-сессия. `forkOf` — id родителя, когда DSH его записал
      // (`parentSession` у исторического форка или у копии из синхронизации);
      // у нативного форка нового DSH родитель в лог не попадает — `forkOf: ''`,
      // но признак `isFork` и бейдж остаются.
      const isFork = session.isFork === true
      const forkOf = isFork && typeof session.parent === 'string' ? session.parent : ''
      // Происхождение последней синхронизированной версии (для подписи в UI).
      // Старые ledger без поля дают null — интерфейс просто ничего не добавляет.
      const rawProvenance = ledgerRecord?.provenance
      const provenance = rawProvenance !== null && typeof rawProvenance === 'object'
        && (rawProvenance.direction === 'pull' || rawProvenance.direction === 'push')
        && typeof rawProvenance.deviceId === 'string' && rawProvenance.deviceId.trim() !== ''
        && typeof rawProvenance.at === 'string' && rawProvenance.at !== ''
        ? {
            direction: rawProvenance.direction,
            deviceId: rawProvenance.deviceId.trim(),
            at: rawProvenance.at,
            ...(typeof rawProvenance.sourceAt === 'string' && rawProvenance.sourceAt !== ''
              ? { sourceAt: rawProvenance.sourceAt }
              : {}),
          }
        : null
      sessions.push({
        id: session.id,
        title: resolvedTitle.title,
        rawTitle: resolvedTitle.rawTitle,
        shortId: resolvedTitle.shortId,
        titleSource: resolvedTitle.titleSource,
        projectId,
        path: projectPath,
        workspaceId: directory.sessionWorkspace[session.id] ?? '',
        mode,
        state: baseState,
        badge,
        // P1-4: пустая сессия (только заголовок, без названия и переписки).
        // Такая строка не уходит в зеркало и через blankQuarantineHours часов
        // убирается в карантин.
        blank,
        attached: attached === undefined ? null : !unattached,
        // Подсказка индикатора: дата последней синхронизации и размер лога.
        bytes: info?.size ?? (typeof ledgerRecord?.size === 'number' ? ledgerRecord.size : undefined),
        syncedAt: typeof ledgerRecord?.at === 'number' && Number.isFinite(ledgerRecord.at)
          ? new Date(ledgerRecord.at).toISOString()
          : null,
        ...(provenance === null ? {} : { provenance }),
        cloudCopy,
        // Группа «родитель + субагенты»: связь приходит из заголовка лога,
        // остальные поля (groupId/children/орфан) считаются одним проходом ниже.
        parentSession: typeof session.parent === 'string' ? session.parent : '',
        // R3: аддитивные поля форка — старые клиенты их просто не читают.
        isFork,
        forkOf,
        // Объявление «локальная навсегда»: сессия не уходит и не принимается
        // ни на одном устройстве, пока объявление не снимут «Сделать облачной».
        declared: declaredIds.has(normalizeSessionId(session.id)),
        ...(cloudCopyBytes !== undefined ? { cloudCopyBytes } : {}),
      })
    }
  }

  // Производные имена субагентов: вместо служебного «Ты работаешь в…» строка
  // списка показывает «Родитель · задача N» (или «субагент N · дата», если
  // родителя нет). Настоящие названия не перетираются: helper меняет только
  // пустые/fallback/промптовые, помечая их titleSource='derived'. Сами сессии
  // (session.title в DSH, зеркало) остаются как есть — меняется только снимок
  // для панели. Структура групп ниже считается по parentSession и не зависит
  // от названий.
  const derivedTitles = deriveSubagentTitles(sessions.map(session => ({
    id: session.id,
    title: session.title,
    titleSource: session.titleSource,
    parentSession: session.parentSession,
    createdAt: createdTimes.get(session.id),
  })))
  for (const session of sessions) {
    const derived = derivedTitles.get(session.id)
    if (derived === undefined) continue
    session.title = derived.title
    session.titleSource = derived.titleSource
  }

  // Группы: родитель + субагенты. Связи — только по заголовкам локальных
  // сессий (без чтения логов). Для сессий с детьми дополнительно смотрим
  // `session.json` зеркала: дети, которых нет локально, показываются как
  // «ещё N в облаке» и не теряются при удалении.
  const groupIndex = buildSessionGroups(sessions.map(session => ({
    id: session.id,
    header: session.parentSession === '' ? undefined : { id: session.id, parentSession: session.parentSession },
  })))
  const localIds = new Set(sessions.map(session => session.id))
  const groupSizeByRoot = new Map()
  for (const session of sessions) {
    const rawRoot = rootOf(groupIndex.parentById, session.id)
    const root = localIds.has(rawRoot) ? rawRoot : session.id
    if (groupSizeByRoot.has(root)) continue
    groupSizeByRoot.set(root, 1 + descendantsOf(groupIndex.childrenByParent, root).length)
  }
  for (const session of sessions) {
    const parentSession = session.parentSession
    const children = (groupIndex.childrenByParent.get(session.id) ?? []).filter(id => id !== session.id)
    const rawRoot = rootOf(groupIndex.parentById, session.id)
    const groupId = localIds.has(rawRoot) ? rawRoot : session.id
    let mirrorChildren = []
    if (children.length > 0) {
      const fromMirror = await mirrorSessionChildren({
        repoDir: config.repoDir,
        projectId: session.projectId,
        sessionId: session.id,
      })
      mirrorChildren = fromMirror.filter(id => !localIds.has(id) && id !== session.id)
    }
    session.groupId = groupId
    session.children = children
    session.childrenCount = children.length
    // Ребёнок без родителя: родителя нет на этом устройстве (сирота).
    session.orphan = parentSession !== '' && !localIds.has(parentSession)
    session.parentMissing = session.orphan === true
    session.childrenMissing = mirrorChildren
    session.childrenMissingCount = mirrorChildren.length
    session.groupSize = groupSizeByRoot.get(groupId) ?? 1
  }

  const localCount = sessions.filter(session => session.mode === MODE_LOCAL).length
  const unattached = sessions.filter(session => session.badge === 'unattached').length
  // Счётчики групп для шапки карточки и строки отчёта.
  const groupStats = computeSessionGroupStats(sessions.map(session => ({
    id: session.id,
    parentSession: session.parentSession,
  })))
  const orphanIds = sessions.filter(session => session.orphan === true).map(session => session.id)
  // Миграция: локальные сессии, у которых в зеркале осталась копия. Для них
  // панель показывает «Убрать облачные копии локальных сессий».
  const migrationIds = sessions
    .filter(session => session.mode === MODE_LOCAL && session.cloudCopy === true)
    .map(session => session.id)
  const undeclaredLocal = sessions.filter(session => session.mode === MODE_LOCAL && session.declared !== true)
  const value = {
    ok: true,
    states,
    sessions,
    // Группы «родитель + субагенты»: счётчики и строка отчёта для панели.
    groups: {
      count: groupStats.groups,
      subagents: groupStats.subagents,
      orphans: groupStats.orphans,
      line: groupStats.groupLine,
      orphanIds: orphanIds.slice(0, 100),
    },
    modes: { local: localCount, cloud: sessions.length - localCount },
    localOnly: {
      count: declaredIds.size,
      declaredIds: [...declaredIds].slice(0, 100),
      // Локальные сессии без объявления: ещё не «навсегда», но уже не в облаке.
      undeclared: undeclaredLocal.length,
      migration: { count: migrationIds.length, ids: migrationIds.slice(0, 100) },
    },
    workspaces: directory.workspaces.map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessions: workspace.sessionIds.length,
      // Умолчание режима для новых сессий этого пространства.
      defaultMode: workspaceDefaultMode(modes, workspace.id),
    })),
    unattached,
    // P1-4: пустые сессии — сколько, какие и через сколько часов карантин.
    blank: {
      count: blankIds.length,
      ids: blankIds.slice(0, 100),
      hours: blankHours,
    },
    syncing,
    cloud: {
      offline,
      at: lastRun?.at ?? null,
      ok: lastRun === null ? true : lastRun.ok !== false,
      message: lastRun?.message ?? '',
      skippedLocal: Number(lastRun?.skippedLocal ?? 0) || 0,
      localMirrorProtected: Number(lastRun?.localMirrorProtected ?? 0) || 0,
    },
    attachAvailable: attached !== undefined,
    // H6: счётчик очереди невыполненных операций — «в очереди: N».
    outbox: await outboxSummary(home),
  }
  return value
}

/**
 * Сбросить снапшот состояния: после смены режима и других операций значки и
 * счётчики должны обновиться сразу, не дожидаясь TTL.
 */
export function invalidateSessionStates() {
  invalidateStateSnapshot()
}

// --- правила сессий (M6): сводки и маршруты для UI ---------------------------

/** Группы «родитель + субагенты» по локальным сессиям: для наследования правил. */
function ruleGroupsOf(sessions) {
  const list = Array.isArray(sessions) ? sessions : []
  return buildSessionGroups(list.map((session) => ({
    id: session.id,
    header: typeof session.parentSession === 'string' && session.parentSession !== ''
      ? { id: session.id, parentSession: session.parentSession }
      : undefined,
  })))
}

/**
 * Конфиг без записи в файл: «Проверить правила» и чтение сводки не должны
 * создавать `dsh-sync.json` — проверка обязана ничего не менять.
 */
async function readConfigQuiet(home) {
  try {
    const parsed = JSON.parse(await readFile(join(home, 'dsh-sync.json'), 'utf8'))
    if (parsed !== null && typeof parsed === 'object') {
      return { ...parsed, projects: parsed.projects !== null && typeof parsed.projects === 'object' ? parsed.projects : {} }
    }
  } catch {
    // настроек ещё нет — работаем с пустыми значениями
  }
  return { projects: {}, repoDir: '', deviceId: '' }
}

/**
 * Поля правила для одной сессии: сессия + правило, уже разложенное по
 * источникам (session/parent/match/default) и по лимиту размера.
 */
function ruleRowOf({ rules, session, groups, deviceId }) {
  const id = normalizeRuleId(session?.id)
  if (id === '') return undefined
  const resolved = resolveRulesForSession({
    rules,
    session,
    groups,
    workspaceId: typeof session?.workspaceId === 'string' && session.workspaceId !== ''
      ? session.workspaceId
      : typeof session?.projectId === 'string' ? session.projectId : undefined,
    deviceId,
    bytes: Number.isFinite(session?.bytes) ? session.bytes : undefined,
  })
  const fields = ruleFields(resolved, {
    bytes: Number.isFinite(session?.bytes) ? session.bytes : undefined,
    deviceId,
  })
  return {
    id: session.id,
    title: typeof session.title === 'string' ? session.title : '',
    shortId: typeof session.shortId === 'string' ? session.shortId : '',
    projectId: session.projectId ?? '',
    workspaceId: session.workspaceId ?? '',
    mode: session.mode ?? 'cloud',
    parentSession: session.parentSession ?? '',
    bytes: Number.isFinite(session.bytes) ? session.bytes : undefined,
    preset: fields.preset,
    presetLabel: fields.preset === undefined ? '' : rulePresetLabel(fields.preset),
    protect: fields.protected,
    ownerDevice: fields.ownerDevice ?? '',
    ownerSelf: fields.ownerSelf === true,
    ownerBlocked: fields.ownerBlocked,
    overLimit: fields.overLimit,
    maxMb: fields.maxMb,
    limitMb: fields.limitMb,
    mb: fields.mb,
    syncMode: fields.syncMode,
    forbidFork: fields.forbidFork,
    notifyForeignAppend: fields.notifyForeignAppend,
    autoLocal: resolved.autoLocal === true,
    ruleSource: fields.ruleSource,
    inheritedFrom: fields.inheritedFrom ?? '',
    reason: fields.reason,
    message: fields.message,
    suggestion: fields.suggestion,
    updatedAt: resolved.updatedAt ?? '',
    hasRule: fields.ruleSource !== 'default',
  }
}

/** Строки правил по всем локальным сессиям проекта: `resolveRulesForSession` на каждую. */
function ruleRowsOf({ rules, sessions, deviceId }) {
  const list = Array.isArray(sessions) ? sessions : []
  const groups = ruleGroupsOf(list)
  const rows = []
  for (const session of list) {
    const row = ruleRowOf({ rules, session, groups, deviceId })
    if (row !== undefined) rows.push(row)
  }
  return rows
}

/** Счётчики правил для панели: хранилище + разбор по локальным сессиям. */
function ruleCountsOf(rows, rules) {
  const list = Array.isArray(rows) ? rows : []
  const count = (predicate) => list.filter(predicate).length
  return {
    ...rulesCounts(rules),
    rows: list.length,
    withRule: count((row) => row.hasRule === true),
    protected: count((row) => row.protect === true),
    // «Только владелец» — все правила с ownerDevice (и своя сессия в их числе):
    // правило владельца действует и на устройстве-владельце. `ownerBlocked` —
    // только чужие: их push пропустит.
    owner: count((row) => typeof row.ownerDevice === 'string' && row.ownerDevice !== ''),
    ownerSelf: count((row) => row.ownerSelf === true),
    ownerBlocked: count((row) => row.ownerBlocked === true),
    overLimit: count((row) => row.overLimit === true),
    forbidFork: count((row) => row.forbidFork === true),
    notify: count((row) => row.notifyForeignAppend === true),
    control: count((row) => row.preset === 'control'),
    keep: count((row) => row.preset === 'keep'),
    archive: count((row) => row.preset === 'archive'),
    custom: count((row) => row.hasRule === true && row.preset === undefined),
    sources: {
      session: count((row) => row.ruleSource === 'session'),
      parent: count((row) => row.ruleSource === 'parent'),
      match: count((row) => row.ruleSource === 'match'),
      default: count((row) => row.ruleSource === 'default'),
    },
  }
}

/** Что правило удержало в последнем запуске: бейджи и сообщения для панели. */
function ruleLastRunOf(lastRun) {
  const rules = lastRun?.rules !== null && typeof lastRun?.rules === 'object' ? lastRun.rules : {}
  const details = Array.isArray(lastRun?.conflictDetails) ? lastRun.conflictDetails : []
  const messages = []
  for (const message of Array.isArray(rules.notifications) ? rules.notifications : []) {
    if (typeof message === 'string' && message !== '' && !messages.includes(message)) messages.push(message)
  }
  // «Изменено не владельцем»: приём записал это как конфликт kind=rule-owner.
  for (const detail of details) {
    if (detail?.kind !== 'rule-owner') continue
    const message = typeof detail.message === 'string' ? detail.message : ''
    if (message !== '' && !messages.includes(message)) messages.push(message)
  }
  // «Только владелец»: push мог пропустить сессию без отдельного уведомления —
  // подписываем правило одной строкой, чтобы панель показала причину.
  const ownerBlockedCount = Number(rules.ownerBlocked ?? 0) || 0
  if (ownerBlockedCount > 0 && !messages.includes(OWNER_RULE_MESSAGE)) messages.push(OWNER_RULE_MESSAGE)
  const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
  return {
    at: typeof lastRun?.at === 'string' ? lastRun.at : null,
    action: typeof lastRun?.action === 'string' ? lastRun.action : '',
    protected: Number(rules.protected ?? 0) || 0,
    protectedIds: ids(rules.protectedIds),
    ownerBlocked: Number(rules.ownerBlocked ?? 0) || 0,
    ownerBlockedIds: ids(rules.ownerBlockedIds),
    overLimit: Number(rules.overLimit ?? 0) || 0,
    overLimitIds: ids(rules.overLimitIds),
    foreignChanges: Number(rules.foreignChanges ?? 0) || 0,
    foreignChangeIds: ids(rules.foreignChangeIds),
    notified: Number(rules.notified ?? 0) || 0,
    // P1-2C: владельцы, назначенные автоназначением (см. noteOwnerAssignment).
    ownerAssigned: Number(rules.ownerAssigned ?? lastRun?.ownerAssigned ?? 0) || 0,
    autoLocal: Number(rules.autoLocal ?? 0) || 0,
    localSkipped: Number(rules.localSkipped ?? 0) || 0,
    forbidFork: Number(rules.forbidFork ?? 0) || 0,
    messages: messages.slice(0, 20),
  }
}

/** Дописать строки аудита правки правил в `rules-history.jsonl`. */
async function appendRulesAudit(home, entries) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0 || typeof home !== 'string' || home === '') return 0
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const lines = list.map((entry) => JSON.stringify(entry))
  await appendFile(rulesHistoryPath(home), `${lines.join('\n')}\n`, 'utf8')
  return lines.length
}

/**
 * Сводка правил для GET /api/dsh-sync/session-rules: хранилище правил, разбор
 * по локальным сессиям, счётчики, журнал и след последнего запуска. Копию из
 * зеркала профиля при чтении вливаем так же, как это делает приём.
 */
async function sessionRulesReport(ctx) {
  const home = dshHome()
  const config = await readConfigQuiet(home)
  let profileResult
  if (config.profile?.enabled !== false && typeof config.repoDir === 'string' && config.repoDir !== '') {
    try {
      profileResult = await mergeRulesFromProfile({ home, repoDir: config.repoDir })
    } catch {
      profileResult = undefined
    }
  }
  const rules = profileResult?.rules ?? await readSessionRules(home)
  const [states, history, lastRun] = await Promise.all([
    sessionStates(ctx).catch(() => ({ sessions: [] })),
    readRulesHistory(home, 50),
    readLastRunInfo(home),
  ])
  const sessions = Array.isArray(states?.sessions) ? states.sessions : []
  const deviceId = typeof config.deviceId === 'string' ? config.deviceId : ''
  const rows = ruleRowsOf({ rules, sessions, deviceId })
  return {
    ok: true,
    generatedAt: isoTime(),
    deviceId,
    rules,
    counts: ruleCountsOf(rows, rules),
    sessions: rows,
    history,
    lastRun: ruleLastRunOf(lastRun),
    profile: {
      present: profileResult?.present === true,
      merged: profileResult?.merged === true,
      conflicts: Array.isArray(profileResult?.conflicts) ? profileResult.conflicts.length : 0,
    },
  }
}

/**
 * «Проверить правила» (GET /session-rules/verify): только чтение.
 * Отвечает, кто защищён от чистки, кого не пропустит push (ownerBlocked), кто
 * перерос maxMb, что объявлено локальным, откуда правило и какие конфликты
 * нашлись при слиянии копии из зеркала профиля.
 */
async function verifySessionRules(ctx) {
  const home = dshHome()
  const config = await readConfigQuiet(home)
  const deviceId = typeof config.deviceId === 'string' ? config.deviceId : ''
  const localRules = await readSessionRules(home)
  const incoming = typeof config.repoDir === 'string' && config.repoDir !== ''
    ? await readRulesProfile({ repoDir: config.repoDir })
    : undefined
  // Слияние в памяти: проверка не пишет ни локальный файл, ни профиль.
  const merged = incoming === undefined
    ? { rules: localRules, conflicts: [] }
    : mergeSessionRules(localRules, incoming)
  const [states, history, lastRun] = await Promise.all([
    sessionStates(ctx).catch(() => ({ sessions: [] })),
    readRulesHistory(home, 50),
    readLastRunInfo(home),
  ])
  const sessions = Array.isArray(states?.sessions) ? states.sessions : []
  const rows = ruleRowsOf({ rules: merged.rules, sessions, deviceId })
  const pick = (row) => ({
    id: row.id,
    title: row.title,
    shortId: row.shortId,
    preset: row.preset,
    presetLabel: row.presetLabel,
    ruleSource: row.ruleSource,
    inheritedFrom: row.inheritedFrom,
    ownerDevice: row.ownerDevice,
    ownerSelf: row.ownerSelf === true,
    ownerBlocked: row.ownerBlocked,
    overLimit: row.overLimit,
    mb: row.mb,
    maxMb: row.maxMb ?? row.limitMb,
    message: row.message,
  })
  const buckets = {
    protected: rows.filter((row) => row.protect === true).map(pick),
    // Все правила владельца, включая сессии этого устройства, и отдельно —
    // чужие, чей push пропустит приём (`ownerBlocked`).
    owner: rows.filter((row) => typeof row.ownerDevice === 'string' && row.ownerDevice !== '').map(pick),
    ownerBlocked: rows.filter((row) => row.ownerBlocked === true).map(pick),
    overLimit: rows.filter((row) => row.overLimit === true).map(pick),
    localOnly: rows.filter((row) => row.syncMode === 'local').map(pick),
    forbidFork: rows.filter((row) => row.forbidFork === true).map(pick),
    notify: rows.filter((row) => row.notifyForeignAppend === true).map(pick),
  }
  const conflicts = merged.conflicts.map((conflict) => ({
    kind: conflict.kind,
    id: conflict.id,
    winner: conflict.winner,
    reason: conflict.reason,
    localUpdatedAt: conflict.localUpdatedAt ?? '',
    incomingUpdatedAt: conflict.incomingUpdatedAt ?? '',
  }))
  const counts = ruleCountsOf(rows, merged.rules)
  return {
    ok: true,
    generatedAt: isoTime(),
    deviceId,
    // Проверка не меняет правила: подпись «ничего не изменено» и флаг для UI.
    changes: false,
    note: 'Проверка ничего не изменила: правила только прочитаны.',
    profile: { present: incoming !== undefined, conflicts: conflicts.length },
    counts,
    sources: counts.sources,
    buckets,
    bucketsCounts: Object.fromEntries(Object.entries(buckets).map(([key, list]) => [key, list.length])),
    conflicts: conflicts.slice(0, 20),
    // В журнале — только конфликты слияния: аудит правок (session-rule-set/clear)
    // проверке не нужен, его видно в истории изменений.
    history: history
      .filter((entry) => entry?.kind !== 'session-rule-set' && entry?.kind !== 'session-rule-clear')
      .slice(-20),
    lastRun: ruleLastRunOf(lastRun),
    lines: [
      `правил в файле: ${counts.sessions}`,
      `сессий с правилом: ${counts.withRule}`,
      `защищено от чистки: ${buckets.protected.length}`,
      `только владелец: ${buckets.owner.length}`,
      `из них чужих (push пропустят): ${buckets.ownerBlocked.length}`,
      `переросли лимит: ${buckets.overLimit.length}`,
      `объявлены локальными: ${buckets.localOnly.length}`,
      `запрещена развилка: ${buckets.forbidFork.length}`,
    ],
  }
}

/**
 * P1-2C: назначение владельцев всем локальным сессиям (вариант C).
 *
 * Без `confirm:true` — только план (ничего не пишет): сколько сессий получит
 * владельца, сколько импортированных пропущено и у скольких владелец уже есть.
 * С `confirm:true` — миграция с бэкапом файла правил и копией в профиль зеркала.
 * Импортированные с другой машины (в их `session.json` чужой `path`) не
 * трогаются: владельца назначит та машина, правило приедет профилем.
 */
async function ownerRulesAction(ctx, payload) {
  const home = dshHome()
  const config = await readConfigQuiet(home)
  config.rules = config.rules !== null && typeof config.rules === 'object' && !Array.isArray(config.rules)
    ? config.rules
    : {}
  if (typeof config.rules.autoOwner !== 'boolean') config.rules.autoOwner = false
  if (Object.keys(config.projects ?? {}).length === 0) {
    return { ok: false, message: 'Сначала настройте проект: dsh-sync project add <id> --path <путь>' }
  }
  const deviceId = typeof config.deviceId === 'string' ? config.deviceId.trim() : ''
  if (deviceId === '') return { ok: false, message: 'в конфиге синхронизации не задан deviceId' }
  const localSessions = await localSessionIdsForOwners(ctx, home)
  // Создатель определяется по первому появлению сессии в зеркале: у одной
  // сессии может быть два sidecar'а (свой и импортированный), и правило
  // «любой свой путь» дало бы двум машинам разных владельцев.
  const firstSeen = firstSeenProjects({ repoDir: config.repoDir })
  const firstSeenUnavailable = firstSeen.size === 0
  const entryView = (entry) => ({
    id: entry.id,
    ownerDevice: entry.ownerDevice,
    reason: entry.reason,
    protect: entry.protect,
    evidence: Array.isArray(entry.evidence) ? entry.evidence.slice(0, 5) : [],
  })
  if (payload?.confirm === true) {
    const result = await migrateOwnerRules({ home, config, apply: true, localSessions, firstSeen })
    invalidateSessionStates()
    return {
      ok: true,
      applied: true,
      deviceId,
      total: result.total,
      planned: result.planned,
      assigned: result.assigned,
      skippedForeign: result.skippedForeign,
      skippedAmbiguous: result.skippedAmbiguous ?? 0,
      firstSeenAvailable: result.firstSeenAvailable,
      firstSeenUnavailable: result.firstSeenUnavailable ?? firstSeenUnavailable,
      alreadyOwned: result.alreadyOwned,
      backup: result.backup,
      profileWritten: result.profileWritten,
      entries: (result.entries ?? []).slice(0, 200).map(entryView),
      foreign: (result.foreign ?? []).slice(0, 50),
      ambiguous: (result.ambiguous ?? []).slice(0, 50),
      message: `назначено владельцев: ${result.assigned}; пропущено чужих: ${result.skippedForeign}; неоднозначных: ${result.skippedAmbiguous ?? 0}; уже с владельцем: ${result.alreadyOwned}`,
    }
  }
  const plan = await planOwnerRules({ home, config, localSessions, firstSeen, firstSeenAvailable: !firstSeenUnavailable })
  return {
    ok: true,
    applied: false,
    confirmRequired: true,
    deviceId,
    total: plan.total,
    planned: plan.entries.length,
    assigned: 0,
    skippedForeign: plan.skippedForeign,
    skippedAmbiguous: plan.skippedAmbiguous ?? 0,
    firstSeenAvailable: plan.firstSeenAvailable,
    firstSeenUnavailable: plan.firstSeenUnavailable,
    alreadyOwned: plan.alreadyOwned,
    backup: null,
    profileWritten: false,
    entries: plan.entries.slice(0, 200).map(entryView),
    foreign: plan.foreign.slice(0, 50),
    ambiguous: (plan.ambiguous ?? []).slice(0, 50),
    message: `к назначению: ${plan.entries.length}; пропущено чужих: ${plan.skippedForeign}; неоднозначных: ${plan.skippedAmbiguous ?? 0}; уже с владельцем: ${plan.alreadyOwned}`,
  }
}

/** Допустимые поля правила из UI: остальные ключи запроса отбрасываются. */
function normalizeRulePatch(raw) {
  if (raw === null || typeof raw !== 'object') return {}
  const patch = {}
  for (const key of ['protect', 'forbidFork', 'notifyForeignAppend', 'autoLocal']) {
    if (typeof raw[key] === 'boolean') patch[key] = raw[key]
  }
  if (typeof raw.maxMb === 'string' && raw.maxMb.trim() !== '') {
    const parsed = Number.parseFloat(raw.maxMb.replace(',', '.'))
    if (Number.isFinite(parsed) && parsed > 0) patch.maxMb = parsed
  } else if (Number.isFinite(raw.maxMb) && raw.maxMb > 0) {
    patch.maxMb = raw.maxMb
  }
  if (typeof raw.ownerDevice === 'string' && raw.ownerDevice.trim() !== '') patch.ownerDevice = raw.ownerDevice.trim()
  if (raw.syncMode === 'local' || raw.syncMode === 'cloud') patch.syncMode = raw.syncMode
  return patch
}

/**
 * POST /api/dsh-sync/session-rules: пресет раскладывается в поля сразу,
 * собственное правило субагента даёт предупреждение (не блок), `{clear:true}`
 * снимает правило. Правка пишется в журнал и в копию профиля зеркала.
 */
async function saveSessionRulesAction(ctx, payload) {
  const home = dshHome()
  const config = await readConfigQuiet(home)
  const rawIds = normalizeIdList(payload?.ids !== undefined ? payload.ids : payload?.id)
  const ids = []
  for (const raw of rawIds) {
    const id = normalizeRuleId(raw)
    if (id !== '' && !ids.includes(id)) ids.push(id)
  }
  if (ids.length === 0) return { ok: false, message: 'не задан идентификатор сессии для правила' }
  const clear = payload?.clear === true
  const requestedPreset = typeof payload?.preset === 'string' ? payload.preset.trim() : ''
  // «Обычная» (none) в запросе — это снятие правила, а не пустой пресет.
  const preset = requestedPreset !== '' && requestedPreset !== 'none' ? requestedPreset : ''
  const patch = normalizeRulePatch(payload?.patch)
  if (!clear && preset === '' && Object.keys(patch).length === 0) {
    return { ok: false, message: 'нечего сохранять: укажите пресет или поля правила' }
  }
  const states = await sessionStates(ctx).catch(() => ({ sessions: [] }))
  const sessions = Array.isArray(states?.sessions) ? states.sessions : []
  const groups = ruleGroupsOf(sessions)
  const warnings = []
  const updated = []
  for (const id of ids) {
    if (clear) {
      const result = await clearSessionRule({ home, id })
      updated.push({ id, cleared: result.removed === true, preset: '' })
      continue
    }
    const result = await setSessionRule({ home, id, preset: preset !== '' ? preset : undefined, patch, groups })
    if (typeof result.warning === 'string' && result.warning !== '') {
      warnings.push({ id, message: result.warning })
    }
    updated.push({ id, cleared: false, preset: result.entry?.preset ?? '' })
  }
  const saved = await readSessionRules(home)
  // Аудит правки — в журнал правил: конфликты слияния отличаются полем kind.
  try {
    await appendRulesAudit(home, updated.map((row) => ({
      at: isoTime(),
      type: 'session-rules',
      kind: clear ? 'session-rule-clear' : 'session-rule-set',
      id: row.id,
      preset: row.preset !== '' ? row.preset : (clear ? null : preset || null),
      winner: 'local',
      reason: 'ui',
    })))
  } catch {
    // журнал вспомогательный: правило уже сохранено
  }
  let profileWritten = false
  if (config.profile?.enabled !== false && typeof config.repoDir === 'string' && config.repoDir !== '') {
    try {
      // Правила уезжают в профильный слой зеркала: короткая запись под локом.
      const written = await mirrorWrite('profile', () => writeRulesProfile({ repoDir: config.repoDir, rules: saved }))
      profileWritten = written?.busy !== true
    } catch {
      // профильный слой может быть недоступен — правило остаётся локальным
    }
  }
  invalidateSessionStates()
  return {
    ok: true,
    action: clear ? 'clear' : 'set',
    updated: updated.length,
    ids: updated.map((row) => row.id),
    preset: preset !== '' ? preset : (PRESET_NAMES.includes(requestedPreset) ? requestedPreset : ''),
    warnings,
    warning: warnings[0]?.message,
    profileWritten,
  }
}

/**
 * Страховка `workspace.json` вокруг операций привязки: host может переписать
 * документ своим снимком и потерять часть sessionIds. Снимаем список id до
 * действия и после него возвращаем только недостающие (union, без удалений).
 */
async function withWorkspaceGuard(action) {
  const home = dshHome()
  let snapshot = null
  try {
    snapshot = await snapshotWorkspaceStore(home)
  } catch {
    snapshot = null
  }
  try {
    return await action()
  } finally {
    if (snapshot !== null) {
      try {
        const restored = await restoreWorkspaceSessionIds({ home, snapshot })
        if (Array.isArray(restored?.restoredIds) && restored.restoredIds.length > 0) {
          console.warn(`[dsh-sync] workspace.json: возвращено ${restored.restoredIds.length} потерянных sessionId после привязки`)
        }
      } catch {
        // Страховка не должна ломать привязку: ошибка записи — только предупреждение.
      }
    }
  }
}

/**
 * Применить очередь привязки из workspace.json через реестр DSH.
 * Очередь строится в `lib/workspace.mjs` при приёме зеркала.
 */
async function applyWorkspacePending(ctx, config) {
  return withWorkspaceGuard(async () => {
    const pending = await readWorkspacePending(dshHome())
    const hasGlobal = ['archiveSessionIds', 'unarchiveSessionIds', 'pinSessionIds', 'unpinSessionIds']
      .some(key => pending[key].length > 0)
    if (pending.pendingAttach.length === 0 && !hasGlobal) return 0
    let attached = 0
    for (const item of pending.pendingAttach) {
      if (typeof item.path !== 'string' || !Array.isArray(item.sessionIds)) continue
      attached += await attachSessions(ctx, item.path, item.sessionIds)
    }
    let changed = 0
    let failed = 0
    if (hasGlobal) {
      let registry
      try {
        registry = ctx?.get?.('workspaceRegistry')
      } catch {
        registry = undefined
      }
      const applied = await applyWorkspaceGlobals(registry, pending)
      changed = applied.changed
      failed = applied.failed
      if (failed === 0) {
        await commitWorkspaceGlobalsPull(dshHome(), pending).catch(() => {})
      }
    }
    if (failed === 0 && (attached > 0 || changed > 0 || hasGlobal)) {
      await clearWorkspacePending(dshHome())
      invalidateSessionStates()
    }
    return attached + changed
  })
}

/** Заметки профильного слоя для главной карточки: статус и план привязки. */
async function profileStatus(ctx) {
  const home = dshHome()
  const config = await loadConfig(home)
  const profile = await readProfileStatus({ home, config })
  let workspace = { mirrorWorkspaces: 0, localWorkspaces: 0, matched: 0, toAttach: 0, hints: [], pending: 0 }
  try {
    const { createNeutralizer } = await import('./lib/neutralize.mjs')
    const neutralizer = createNeutralizer({ home: homedir(), dshHome: home })
    const plan = await planWorkspace({ home, config, repoDir: config.repoDir, neutralizer })
    const pending = await readWorkspacePending(home)
    workspace = {
      mirrorWorkspaces: plan.mirrorWorkspaces,
      localWorkspaces: plan.localWorkspaces,
      matched: plan.matched.length,
      toAttach: plan.pendingAttach.reduce((total, item) => total + item.sessionIds.length, 0),
      hints: plan.hints.slice(0, 20),
      pending: pending.pendingAttach.length,
    }
  } catch (error) {
    workspace.error = error instanceof Error ? error.message : String(error)
  }
  const journal = typeof config.repoDir === 'string' && config.repoDir !== '' ? await readJournal(config.repoDir) : { entries: [] }
  return { ok: true, profile, workspace, journal: journal.entries.slice(-20) }
}

/**
 * Привязать сессии всех настроенных проектов к их рабочим пространствам. */
async function attachAllProjects(ctx, config) {
  return withWorkspaceGuard(async () => {
    let attached = 0
    for (const entry of Object.values(config.projects ?? {})) {
      const path = typeof entry?.path === 'string' ? entry.path : ''
      if (path === '') continue
      try {
        const located = await localSessionsFor(ctx, dshHome(), path)
        // Корневые сессии и форки: автофорк при развилке — полноценная сессия
        // пользователя, он не должен оставаться в «Разгруппировано». Субагенты
        // (origin=subagent) сюда не попадают: isFork для них false.
        const ids = located.sessions.filter(session => !session.parent || session.isFork === true).map(session => session.id)
        attached += await attachSessions(ctx, path, ids)
      } catch {
        // один проект не должен мешать остальным
      }
    }
    return attached
  })
}

/** Убрать удалённые сессии из рабочих пространств, чтобы они исчезли из списка. */
async function detachSessions(ctx, sessionIds) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return 0
  let registry
  try {
    registry = ctx?.get?.('workspaceRegistry')
  } catch {
    return 0
  }
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return 0

  const wanted = new Set(sessionIds)
  let detached = 0
  for (const workspace of registry.list() ?? []) {
    let known
    try {
      known = new Set(Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [])
    } catch {
      continue
    }
    for (const id of wanted) {
      if (!known.has(id)) continue
      try {
        await workspace.detachSession(id)
        detached += 1
      } catch {
        // уже отвязана
      }
    }
  }
  return detached
}

/** Сколько всего сессий числится за рабочими пространствами. */
function countWorkspaceSessions(ctx) {
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    if (registry === undefined || registry === null || typeof registry.list !== 'function') return 0
    let total = 0
    for (const workspace of registry.list() ?? []) {
      total += Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.length : 0
    }
    return total
  } catch {
    return 0
  }
}

/**
 * Привязать сессии к рабочему пространству проекта.
 *
 * DSH выполняет bootstrap реестра только при первой инициализации: сессии,
 * добавленные позже (нашим плагином или вручную), на диске есть, но в списке
 * не появляются. `attachSession` идемпотентен, поэтому повторный вызов дешёвый.
 */
async function attachSessions(ctx, projectPath, sessionIds) {
  if (typeof projectPath !== 'string' || projectPath.length === 0 || sessionIds.length === 0) return 0

  let registry
  try {
    registry = ctx?.get?.('workspaceRegistry')
  } catch {
    registry = undefined
  }
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return 0

  let workspace
  try {
    for (const candidate of registry.list() ?? []) {
      const path = candidate?.path ?? candidate?.record?.path
      if (typeof path === 'string' && samePath(path, projectPath)) {
        workspace = candidate
        break
      }
    }
  } catch {
    return 0
  }
  if (workspace === undefined || typeof workspace.attachSession !== 'function') return 0

  let attached = 0
  let known = new Set()
  try {
    known = new Set(Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [])
  } catch {
    known = new Set()
  }
  for (const id of sessionIds.slice(0, 1000)) {
    if (known.has(id)) continue
    try {
      await workspace.attachSession(id)
      attached += 1
    } catch {
      // уже привязана, либо cwd не совпал — не повод ронять синхронизацию
    }
  }
  return attached
}

/**
 * Починить строки `title` в кеше проекций DSH для холодных сессий.
 *
 * Список слева берёт имя из `session_projcache`: если записи нет (или её
 * title пуст), до открытия сессии показывается «Без названия». После
 * приёма/разрешения конфликта обновляем строку в памяти и на диске через
 * штатный storage-domain (таблица `sessions`), не трогая живые сессии:
 * достаточно заголовка, если он уже совпадает с логом.
 *
 * @returns {Promise<number>} сколько записей кеша исправлено
 */
/**
 * Применить победителей LWW-журнала названий к локальным сессиям.
 *
 * Открытую сессию переименовывает штатный sessionTitle.rename (он же пишет
 * session/title в лог). Закрытую — через sessionPersistence.open(id, 'write'):
 * единственный писатель, без гонки с живым логом. В CLI/без ctx ничего не
 * делает: название применится при следующем запуске DSH или синхронизации.
 */
export async function applySessionMetaTitles(ctx, home = dshHome(), config = undefined) {
  let pending
  try {
    const cfg = config ?? await loadConfig(home)
    pending = await titlesToApply({ home, repoDir: cfg.repoDir })
  } catch {
    return 0
  }
  if (pending.length === 0) return 0
  const sessionsSvc = ctx?.get?.('sessions')
  const titleSvc = ctx?.get?.('sessionTitle')
  const persistence = ctx?.get?.('sessionPersistence')
  if (persistence === undefined || persistence === null) return 0
  const applied = []
  for (const item of pending) {
    let done = false
    let session
    try {
      session = sessionsSvc?.get?.(item.id)
    } catch {
      session = undefined
    }
    if (session !== undefined && session !== null && typeof titleSvc?.rename === 'function') {
      try {
        titleSvc.rename(session, item.title)
        done = true
      } catch {
        done = false
      }
    }
    if (!done && typeof persistence.open === 'function') {
      let handle
      try {
        handle = await persistence.open(item.id, 'write')
        let nextSeq = 0
        let count
        try {
          if (typeof persistence.stat === 'function') {
            const snapshot = await persistence.stat(item.id)
            if (Number.isFinite(snapshot?.eventCount)) count = snapshot.eventCount
          }
        } catch {
          count = undefined
        }
        if (Number.isFinite(count)) {
          nextSeq = count
        } else {
          const read = await handle.read()
          const events = Array.isArray(read?.events) ? read.events : []
          nextSeq = events.reduce((max, event) => Math.max(max, Number(event?.seq) || 0), -1) + 1
        }
        await handle.append([{
          type: 'session/title',
          seq: nextSeq,
          time: Date.now(),
          data: { title: item.title, messageSeqs: [], source: { kind: 'user' } },
        }])
        await handle.flush()
        done = true
      } catch {
        done = false
      } finally {
        if (handle !== undefined && typeof handle.close === 'function') {
          try {
            await handle.close()
          } catch {
            // закрытие — уже после результата append
          }
        }
      }
    }
    if (done) applied.push({ id: item.id, register: item.register })
  }
  if (applied.length > 0) {
    try {
      await rememberAppliedTitles(home, applied)
    } catch {
      // база обновится при следующем push; название уже в логе
    }
    invalidateSessionStates()
    try {
      await repairProjectionTitles(ctx, home)
    } catch {
      // кеш проекций — вспомогательный
    }
  }
  return applied.length
}

export async function repairProjectionTitles(ctx, home = dshHome(), options = {}) {
  let facility
  try {
    facility = ctx?.get?.('storageDomain')
  } catch {
    return 0
  }
  let table
  try {
    table = facility?.get?.('session_projcache')?.table?.('sessions')
  } catch {
    table = undefined
  }
  if (table === undefined || table === null || typeof table.get !== 'function' || typeof table.put !== 'function') return 0
  let snapshots = []
  try {
    const persistence = ctx?.get?.('sessionPersistence')
    if (persistence !== undefined && persistence !== null && typeof persistence.list === 'function') {
      snapshots = (await persistence.list()) ?? []
    }
  } catch {
    return 0
  }
  const wanted = Array.isArray(options?.ids) && options.ids.length > 0 ? new Set(options.ids) : null
  let repaired = 0
  const repairedIds = new Set()
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    const path = snapshot?.location?.path
    if (header === null || header === undefined || typeof header.id !== 'string' || typeof path !== 'string') continue
    // Субагенты в списке не показываются — их названия не нужны.
    if (header.origin === 'subagent') continue
    if (wanted !== null && !wanted.has(header.id)) continue
    let logTitle = ''
    try {
      logTitle = await titleOfLog(path)
    } catch {
      continue
    }
    if (logTitle === '') continue
    const normalized = logTitle.replace(/\s+/g, ' ').trim().slice(0, 160)
    let current
    try {
      current = table.get(header.id)
    } catch {
      current = undefined
    }
    if (current !== undefined && current !== null && current.rows?.title?.val === normalized) continue
    let record = null
    try {
      const parsed = JSON.parse(await readFile(projectionCacheFile(home, header.id), 'utf8'))
      if (projectionRecordMatchesHeader(parsed?.record, header)) record = parsed.record
    } catch {
      record = null
    }
    let next
    if (record !== null && record.rows?.title?.val === normalized) {
      next = record
    } else {
      next = {
        identity: record?.identity ?? projectionIdentityOf(header),
        rows: { ...(record?.rows ?? {}), title: { ver: 1, seq: -1, val: normalized } },
      }
    }
    try {
      await table.put(header.id, next)
      repaired += 1
      repairedIds.add(header.id)
    } catch {
      // сбой одной записи не должен останавливать остальные
    }
  }
  // table.put меняет только хранилище; открытый список слева обновляется по
  // событию api-session/added. Берём свежие сводки у контроллера сессий: его
  // list() заново читает title из только что обновлённой памяти.
  if (repairedIds.size > 0) {
    try {
      const controller = ctx?.get?.('sessionController')
      if (controller !== undefined && controller !== null && typeof controller.list === 'function' && typeof ctx?.emit === 'function') {
        const result = await controller.list({}, AbortSignal.timeout(15_000))
        for (const summary of result?.items ?? []) {
          if (summary !== null && summary !== undefined && repairedIds.has(summary.sessionId)) {
            ctx.emit('api-session/added', summary)
          }
        }
      }
    } catch {
      // Уведомление — вспомогательный шаг: записи уже лежат в хранилище.
    }
  }
  return repaired
}

/** Подхватить проекты из метаданных зеркала, сопоставив их с локальными путями. */
async function adoptMirrorProjects(ctx, config, pullResult) {
  const projects = pullResult?.mirrorProjects ?? []
  if (projects.length === 0) return 0
  const paths = workspacePaths(ctx)
  if (paths.length === 0) return 0

  let added = 0
  // Путь, за которым уже закреплён writable-проект: подхваченное зеркало того
  // же пути становится pullOnly — иначе два проекта отправляли бы в один путь.
  const writablePaths = Object.entries(config.projects ?? {})
    .filter(([, entry]) => !isPullOnlyProject(entry))
    .map(([, entry]) => (typeof entry?.path === 'string' ? entry.path : ''))
    .filter(path => path !== '')
  for (const project of projects) {
    if (config.projects?.[project.id] !== undefined) continue
    const path = matchProjectPath(project.id, project.title, paths)
    if (path === undefined) continue
    const pullOnly = writablePaths.some(existing => samePath(existing, path))
    config.projects[project.id] = { path, title: project.title, ...(pullOnly ? { pullOnly: true } : {}) }
    if (!pullOnly) writablePaths.push(path)
    added += 1
  }
  if (added > 0) await saveConfig(dshHome(), config)
  return added
}

/**
 * Безопасный id проекта из зеркальных метаданных (надгробия, отчёты).
 *
 * `projectId` приходит из файлов зеркала, то есть с другого устройства.
 * Значение с разделителями пути или из одних точек (`.`, `..`, `..\\..`) не
 * должно попасть в join(): такие id приводим через normalizeProjectId
 * (разделители становятся `-`, негодный id — ''). Обычный id оставляем как
 * есть, чтобы не потерять регистр реального каталога на Linux.
 */
export function safeProjectId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  if (id === '' || id === '.' || id === '..') return ''
  if (/[\\/]/.test(id) || /^\.+$/.test(id)) {
    try {
      return normalizeProjectId(id)
    } catch {
      return ''
    }
  }
  return id
}

/** Проект из надгробий по каноническому id (записи могли писаться коротко). */
function tombstoneProjectId(tombstones, sessionId) {
  const canonical = normalizeSessionId(sessionId)
  for (const [storedId, entry] of Object.entries(tombstones?.sessions ?? {})) {
    if (normalizeSessionId(storedId) !== canonical) continue
    return safeProjectId(entry?.projectId)
  }
  return ''
}

/**
 * H4: привести восстановленную копию к каноническому id.
 *
 * - каталог, созданный под коротким id, переименовывается в `session-…`;
 * - заголовок лога получает канонический id, иначе DSH показал бы «новую»
 *   сессию вместо восстановленной.
 * @returns список выполненных исправлений (для журнала)
 */
async function canonicalizeRestoredCopy({ home, config, item, canonical }) {
  const fixed = []
  const storedId = typeof item?.id === 'string' && item.id !== '' ? item.id : canonical
  // projectId пришёл из зеркала (метка удаления): в join() пускаем только
  // нормализованный id, иначе `..\..` мог бы увести каталог за пределы зеркала.
  const projectId = safeProjectId(item?.projectId)
  const projectPath = projectId !== '' && typeof config.projects?.[projectId]?.path === 'string'
    ? config.projects[projectId].path
    : ''
  const mirrorDirs = []
  const localDirs = []

  if (projectId !== '') {
    const from = join(config.repoDir, 'sessions', projectId, encodeSegment(storedId))
    const to = join(config.repoDir, 'sessions', projectId, encodeSegment(canonical))
    if (from !== to) {
      try {
        if (existsSync(from) && !existsSync(to)) {
          await rename(from, to)
          fixed.push('mirror-dir')
        }
      } catch {
        // переименование — вспомогательный шаг
      }
    }
    mirrorDirs.push(to)
  }
  if (projectPath !== '') {
    const from = localSessionDir(home, projectPath, storedId)
    const to = localSessionDir(home, projectPath, canonical)
    if (from !== to) {
      try {
        if (existsSync(from) && !existsSync(to)) {
          await rename(from, to)
          fixed.push('local-dir')
        }
      } catch {
        // переименование — вспомогательный шаг
      }
    }
    localDirs.push(to)
  }

  const fixHeader = async (dir, cwd) => {
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    if (!existsSync(logPath)) return
    try {
      const bytes = await readFile(logPath)
      const { header } = splitLog(bytes)
      if (header?.id === canonical) return
      const next = remapTo(bytes, typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : cwd, { id: canonical })
      await writeFile(logPath, next)
      fixed.push('header-id')
    } catch {
      // битый лог не трогаем: восстановление уже состоялось
    }
  }
  for (const dir of mirrorDirs) await fixHeader(dir, canonicalCwd(projectId))
  for (const dir of localDirs) await fixHeader(dir, projectPath)
  return fixed
}

// --- M1: «Найти дубли» и карантин лишних копий -----------------------------

/**
 * «Найти дубли»: группы копий одной сессии среди локального стора, зеркала и
 * карантина. Только чтение: ничего не меняет, сеть и журнал не трогает.
 *
 * @returns {Promise<object>} отчёт с группами, каноническими id и счётчиками
 */
async function runDuplicatesScan(ctx, payload = {}) {
  const home = dshHome()
  const config = await applySecret(ctx, await loadConfig(home))
  if (Object.keys(config.projects ?? {}).length === 0) {
    return { ok: false, action: 'duplicates', message: 'Сначала укажите проект в настройках плагина.' }
  }
  const project = typeof payload.project === 'string' && payload.project.trim() !== '' ? payload.project.trim() : undefined
  return collectDuplicateGroups({ home, config, project })
}

/**
 * «Убрать дубли в карантин»: лишние копии групп уходят в `_deleted` с причиной
 * `duplicate`, канонические не трогаются. Требует `confirm:true` (второй клик).
 *
 * Если зеркало недоступно, локальное действие всё равно выполняется: файлы
 * переносятся и метки пишутся, а повторная отправка уходит в очередь (H6).
 *
 * @returns {{ status: number, body: object }}
 */
async function runDuplicatesQuarantine(ctx, payload = {}) {
  const home = dshHome()
  // Карантин лишних копий пишет в зеркало и коммитит — под общим локом.
  const outcome = await mirrorWrite('duplicates', () => runDuplicatesQuarantineUnlocked(ctx, payload, home))
  if (outcome?.busy === true) {
    return { status: 409, body: mirrorBusyBody(outcome, { action: 'duplicates' }) }
  }
  return outcome
}

/** Тело `runDuplicatesQuarantine` под уже взятым локом зеркала. */
async function runDuplicatesQuarantineUnlocked(ctx, payload = {}, home = dshHome()) {
  const config = await applySecret(ctx, await loadConfig(home))
  if (Object.keys(config.projects ?? {}).length === 0) {
    return { status: 400, body: { ok: false, action: 'duplicates', message: 'Сначала укажите проект в настройках плагина.' } }
  }
  if (payload.confirm !== true) {
    return {
      status: 409,
      body: {
        ok: false,
        action: 'duplicates',
        code: 'confirm-required',
        message: 'убрать дубли в карантин можно только с подтверждением (confirm:true): каноническая копия останется',
      },
    }
  }
  const requestedDuplicateIds = normalizeIdList(payload.ids)
  const ids = requestedDuplicateIds.length > 0 ? requestedDuplicateIds : undefined
  const project = typeof payload.project === 'string' && payload.project.trim() !== '' ? payload.project.trim() : undefined
  // Свежее зеркало — чтобы не утащить в карантин копию, которой уже нет.
  let warning = ''
  let remote
  try {
    remote = await createRemote(config)
  } catch (error) {
    warning = classifyBackendFailure(error, { operation: 'sync' }).message
  }
  if (remote !== undefined) {
    const syncGuard = backendGuard(remote, 'sync', backendLabel(remote, config))
    if (syncGuard.ok !== true) {
      warning = `${syncGuard.message}; действие выполнено локально, отправка уйдёт при следующей синхронизации`
    } else {
      try {
        await remote.sync()
      } catch (error) {
        const failure = classifyBackendFailure(error, { operation: 'sync' })
        warning = `${failure.message}; действие выполнено локально, отправка уйдёт при следующей синхронизации`
      }
    }
  }
  let summary
  try {
    summary = await quarantineDuplicates({ home, config, project, ids, confirm: true })
  } catch (error) {
    const failure = classifyBackendFailure(error, { operation: 'sync' })
    if (failure.unsupported) {
      await queueFailedOperation(home, {
        type: 'push',
        payload: { action: 'push' },
        error: failure.message,
        errorKind: 'reserve',
      })
      return { status: 409, body: { ok: false, code: failure.code, message: `${failure.message}; действие сохранено в очереди`, queued: true } }
    }
    throw error
  }
  let committed = false
  if (summary.quarantined > 0 && remote !== undefined) {
    const commitGuard = backendGuard(remote, 'commit', backendLabel(remote, config))
    if (commitGuard.ok !== true) {
      warning = warning === '' ? commitGuard.message : `${warning}; ${commitGuard.message}`
    } else {
      try {
        const commit = await remote.commit(`dsh-sync: quarantine ${summary.quarantined} duplicate copy(ies) (${config.deviceId})`)
        committed = commit.committed === true
      } catch (error) {
        const failure = classifyBackendFailure(error, { operation: 'commit' })
        warning = warning === '' ? failure.message : `${warning}; ${failure.message}`
      }
    }
  }
  if (warning !== '') {
    // H6: отправку повторим из очереди — карантин уже состоялся.
    await queueFailedOperation(home, {
      type: 'push',
      payload: { action: 'push' },
      error: warning,
      errorKind: 'reserve',
    })
  }
  const message = summary.quarantined > 0
    ? `в карантин убрано лишних копий: ${summary.quarantined}; канонических оставлено: ${summary.kept}${warning !== '' ? `; ${warning}` : ''}`
    : summary.message
  const record = {
    ok: true,
    at: new Date().toISOString(),
    action: 'duplicates',
    mode: 'host',
    message,
    quarantined: summary.quarantined,
    quarantinedIds: (summary.quarantinedIds ?? []).slice(0, 100),
    kept: summary.kept,
    keptIds: (summary.keptIds ?? []).slice(0, 100),
    skipped: summary.skipped ?? [],
    bytes: summary.bytes ?? 0,
    reasons: summary.quarantined > 0 ? ['duplicate'] : [],
    by: summary.quarantined > 0 ? ['sync'] : [],
    committed,
    ...(warning !== '' ? { warning } : {}),
  }
  await writeLastRun(record)
  invalidateSessionStates()
  if (summary.quarantined > 0) {
    pushNotice('sync', `Дубли в карантине: ${summary.quarantined}. Лишние копии можно вернуть в карточке «Удалённые».`)
  }
  return { status: 200, body: record }
}

/**
 * Задача 48 (D1): «удалить навсегда» на уровне хранилищ.
 *
 * Без `confirm:true` — только план: где лежат копии, сколько байт, какие
 * вложения освободятся; ничего не меняется. С подтверждением удаляет копии из
 * зеркала (рабочую и все `_deleted`), резервного канала, локального архива,
 * бэкапов и конфликтных копий, затем вложения без оставшихся ссылок.
 *
 * Локальную durable-сессию DSH удаляет кнопка (`/api/session-delete/delete`);
 * здесь `includeLocal:true` разрешает убрать и её каталог в сторе — для CLI и
 * обслуживания, когда сессия не открыта.
 *
 * @returns {{ status: number, body: object }} готовый ответ маршрута
 */
async function runDeleteEverywhereAction(ctx, payload = {}) {
  const home = dshHome()
  const config = await applySecret(ctx, await loadConfig(home))
  const ids = normalizeIdList(payload.ids !== undefined ? payload.ids : payload.sessionId)
  if (ids.length === 0) {
    return {
      status: 400,
      body: { ok: false, action: 'delete-everywhere', code: 'request/invalid', message: 'не задан ни один корректный id сессии' },
    }
  }
  if (payload.confirm !== true) {
    const plan = await planPermanentDelete({ home, config, ids, deviceId: config.deviceId, project: payload.project })
    return {
      status: 200,
      body: {
        ok: true,
        action: 'delete-everywhere',
        dryRun: true,
        readOnly: true,
        message: 'проверка: ничего не изменено — это план, а не действие',
        plan,
        planId: plan.planId,
        expiresAt: plan.expiresAt,
        layers: plan.layers,
      },
    }
  }
  const report = await applyDeleteEverywhere({
    home,
    config,
    ids,
    confirm: true,
    planId: typeof payload.planId === 'string' ? payload.planId : undefined,
    // Панельный/CLI-путь обязан подтвердить свежий план (TTL 10 минут).
    requirePlanId: true,
    failOnLocked: true,
    jobId: typeof payload.jobId === 'string' ? payload.jobId : undefined,
    // По умолчанию чистим только копии хранилищ: durable-сессию удаляет панель.
    skipLocal: payload.includeLocal !== true,
    // Сетевой резерв не держит панельное удаление: слой «в фоне», синхронизацию
    // резерва запускает отдельный процесс ниже.
    backgroundSecondary: true,
    writeTombstones: payload.writeTombstones === true,
    syncMirror: payload.syncMirror === true,
    // attachmentCandidates из HTTP игнорируются: только серверный скан логов.
    deviceId: config.deviceId,
    by: 'owner',
    archiveUnique: payload.archiveUnique === true,
    allowUnique: payload.allowUnique === true,
    ...(typeof payload.project === 'string' && payload.project.trim() !== '' ? { project: payload.project.trim() } : {}),
  })
  if (report?.layers?.secondary?.status === 'queued') {
    try {
      const queued = await queueSecondarySync(home, config)
      if (queued === false) console.warn('[dsh-sync] резерв не поставлен в очередь после удаления: нет настроек/уже идёт')
    } catch (error) {
      console.warn('[dsh-sync] не удалось поставить резерв в очередь после удаления:', error)
    }
  }
  if (report.busy === true) return { status: 409, body: mirrorBusyBody(report, { action: 'delete-everywhere' }) }
  if (report.code === 'confirm-required' || report.code === 'delete/plan-invalid' || report.code === 'delete/local-only-disabled' || report.code === 'delete/session-locked' || report.code === 'ledger/corrupt' || report.code === 'mirror/busy' || report.code === 'delete/unique-branch' || report.code === 'delete/archive-failed') {
    return { status: report.status ?? 409, body: report }
  }
  return { status: 200, body: report }
}

/**
 * Задача 48 (D6): чистка лишних каталогов резервного канала — id, которых нет
 * в зеркале или которые в зеркале уже помечены удалёнными.
 *
 * @returns {{ status: number, body: object }} готовый ответ маршрута
 */
async function runSecondaryPruneAction(ctx, payload = {}) {
  const home = dshHome()
  const config = await applySecret(ctx, await loadConfig(home))
  if (payload.confirm !== true) {
    const plan = await collectSecondaryPrunePlan({ home, config })
    return {
      status: 200,
      body: {
        ...plan,
        dryRun: true,
        readOnly: true,
        message: 'проверка: ничего не изменено — это план, а не действие',
      },
    }
  }
  const report = await applySecondaryPrune({
    home,
    config,
    confirm: true,
    deviceId: config.deviceId,
    allowOnlyCopy: payload.allowOnlyCopy === true,
  })
  if (report.busy === true) return { status: 409, body: mirrorBusyBody(report, { action: 'secondary-prune' }) }
  if (report.code === 'confirm-required' || report.code === 'only-replica-required' || report.code === 'prune/blocked') {
    return { status: 409, body: report }
  }
  return { status: report.ok === true ? 200 : 500, body: report }
}

/**
 * H4: восстановление возвращает тот же id.
 *
 * - запрошенный id приводится к каноническому (`session-…`), иначе копия
 *   создалась бы под «новым» id;
 * - живая копия в зеркале, конфликтующая с карантинной, переносится в карантин
 *   с причиной `superseded` — ничего не теряется и не перезаписывается;
 * - `restoredFrom` (прежняя причина удаления) попадает в метку и журнал;
 * - метка становится `reason: 'restored'` (снимается restoreTombstones).
 *
 * @returns {{ status: number, body: object }} — готовый ответ маршрута
 */
async function restoreSessions(ctx, payload = {}) {
  const home = dshHome()
  // Восстановление пишет в зеркало (надгробия, карантин, коммит) — под локом,
  // одним для всех писателей. Занято — 409 busy, действие не выполняется.
  const outcome = await mirrorWrite('restore', () => restoreSessionsUnlocked(ctx, payload, home))
  if (outcome?.busy === true) {
    return { status: 409, body: mirrorBusyBody(outcome, { action: 'restore' }) }
  }
  return outcome
}

/** Тело `restoreSessions` под уже взятым локом зеркала. */
async function restoreSessionsUnlocked(ctx, payload = {}, home = dshHome()) {
  const config = await loadConfig(home)
  const all = payload.all === true
  const requestedRaw = normalizeIdList(payload.ids !== undefined ? payload.ids : payload.id)
  if (!all && requestedRaw.length === 0) {
    return { status: 400, body: { ok: false, code: 'request/invalid', message: 'нужен id сессии или all:true' } }
  }

  const tombstonesBefore = await readTombstones(config.repoDir)
  // Группа восстанавливается целиком с любого участника: щёлкнув «Восстановить»
  // у субагента, получаем и родителя, и всех детей. Порядок — от корня вниз.
  const expandedRequested = []
  const requestedGroups = []
  for (const id of requestedRaw) {
    const group = tombstoneGroup({ tombstones: tombstonesBefore, id })
    if (group.ids.length === 0) {
      if (!expandedRequested.includes(id)) expandedRequested.push(id)
      continue
    }
    if (!requestedGroups.some(item => item.root === group.root)) requestedGroups.push(group)
    for (const member of group.ids) if (!expandedRequested.includes(member)) expandedRequested.push(member)
  }
  const resolved = resolveTombstoneIds({
    tombstones: tombstonesBefore,
    ids: expandedRequested.length > 0 ? expandedRequested : requestedRaw,
    all,
  })
  const canonicalRequested = resolved.canonical.length > 0
    ? resolved.canonical
    : requestedRaw.map(canonicalRestoreId).filter(id => id !== '')
  const storedIds = resolved.stored.length > 0 ? resolved.stored : canonicalRequested
  const queuePayload = all ? { all: true } : { ids: canonicalRequested.length > 0 ? canonicalRequested : storedIds }
  const queueRestore = async (message, errorKind = '') => {
    await queueFailedOperation(home, { type: 'restore', payload: queuePayload, error: message, errorKind })
  }

  // Сначала актуализируем зеркало (только если в git-дереве нет
  // несохранённых изменений — иначе затёрли бы, например, свежее надгробие).
  const remote = await createRemote(config)
  const syncGuard = backendGuard(remote, 'sync', backendLabel(remote, config))
  if (syncGuard.ok !== true) {
    // H5+H6: метод недоступен — понятное сообщение и операция в очереди.
    await queueRestore(syncGuard.message, 'reserve')
    return {
      status: 409,
      body: {
        ok: false,
        code: syncGuard.code,
        message: `${syncGuard.message}; восстановление сохранено в очереди`,
        queued: true,
      },
    }
  }
  let canSync = true
  if (config.backend === 'git' && existsSync(config.repoDir)) {
    canSync = !(await hasChanges(config.repoDir))
  }
  if (canSync) {
    try {
      const synced = await remote.sync()
      if (synced === false) {
        const message = 'не удалось получить зеркало — восстановление отменено, повторите после синхронизации'
        await queueRestore(message, 'network')
        return { status: 409, body: { ok: false, code: 'remote/unavailable', message, queued: true } }
      }
    } catch (error) {
      const failure = classifyBackendFailure(error, { operation: 'sync', kind: backendLabel(remote, config) })
      const message = `не удалось получить зеркало — восстановление отменено: ${failure.message}`
      await queueRestore(message, failure.unsupported ? 'reserve' : 'network')
      return {
        status: 409,
        body: { ok: false, code: failure.unsupported ? 'reserve/unsupported' : 'remote/unavailable', message, queued: true },
      }
    }
  }

  // D4: канонический id восстановления — по рейтингу среди копий одной сессии
  // (`rankCandidates` + `chooseCanonical`), а не просто по префиксу `session-`.
  // Если в группе дублей есть запрошенная копия, в отчёт попадут канонический id
  // (у него могут быть дети) и проигравшие копии.
  const restoreRank = []
  try {
    const requestedKeys = new Set([...canonicalRequested, ...storedIds].map(id => canonicalRestoreId(id)))
    const report = await collectDuplicateGroups({ home, config })
    for (const group of report.groups ?? []) {
      const members = (group.sessions ?? []).map(item => item.id)
      const hit = members.filter(id => requestedKeys.has(id))
      if (hit.length === 0) continue
      restoreRank.push({
        requested: hit,
        canonicalId: group.canonicalId,
        winnerId: group.winnerId ?? group.canonicalId,
        children: group.children ?? 0,
        match: group.match,
        projectId: safeProjectId(group.projectId),
        // В карантин уходят только живые копии; уже карантинные не трогаем.
        superseded: (group.liveSupersededIds ?? group.supersededIds ?? []).filter(id => id !== group.canonicalId),
      })
    }
  } catch {
    // подбор канонического id — вспомогательный шаг, восстановление продолжается
  }

  // Защита от «новых копий»: если восстановление уже частично прошло, restore
  // не трогает существующие копии. Конфликтующая живая копия уйдёт в карантин
  // с причиной superseded, а удалённая вернётся на её место.
  const superseded = []
  for (const id of all ? canonicalRequested : (canonicalRequested.length > 0 ? canonicalRequested : storedIds)) {
    const canonical = canonicalRestoreId(id)
    const projectId = tombstoneProjectId(tombstonesBefore, canonical) || findQuarantineProject(config.repoDir, canonical)
    if (projectId === '') continue
    try {
      const moved = await quarantineSupersededCopy({
        repoDir: config.repoDir,
        projectId,
        sessionId: canonical,
        deviceId: config.deviceId,
      })
      if (moved.superseded) superseded.push({ id: canonical, projectId, dir: moved.dir, reason: 'superseded' })
    } catch {
      // карантин проигравшей копии — вспомогательный шаг
    }
  }

  // warning объявлен до записи меток: ошибка записи меток не должна терять
  // восстановление — она станет предупреждением и уйдёт в очередь отправки.
  let warning = ''
  let warningQueued = false
  const result = await restoreTombstones({
    home,
    repoDir: config.repoDir,
    projects: config.projects ?? {},
    ids: all ? undefined : storedIds,
    deviceId: config.deviceId,
    by: 'owner',
  })
  // Ошибка записи меток внутри restoreTombstones не отменяет восстановление,
  // но и не теряется: показываем её в ответе и повторяем отправку из очереди.
  if (typeof result.writeError === 'string' && result.writeError !== '') {
    warning = `метки восстановления не записаны в зеркало: ${result.writeError}`
  }

  // Тот же id: канонизируем каталог и заголовок каждой восстановленной копии.
  const canonicalRestored = []
  const idFixed = []
  for (const item of result.restored ?? []) {
    const canonical = canonicalRestoreId(item.id)
    if (!canonicalRestored.includes(canonical)) canonicalRestored.push(canonical)
    const fixed = await canonicalizeRestoredCopy({ home, config, item, canonical })
    if (fixed.length > 0) idFixed.push(canonical)
  }
  result.restoredIds = canonicalRestored
  if (result.restored !== undefined) {
    result.restored = result.restored.map(item => ({ ...item, id: canonicalRestoreId(item.id) }))
  }

  // Проигравшие копии групп дублей: живая копия уезжает в карантин с причиной
  // `superseded` (каноническая остаётся), чтобы восстановление не оставило
  // рядом с восстановленной сессией её же копию под другим id.
  if (restoreRank.length > 0) {
    const restoredSet = new Set(canonicalRestored)
    const tombstonesForLosers = await readTombstones(config.repoDir)
    let losersMoved = 0
    for (const rank of restoreRank) {
      if (!restoredSet.has(rank.canonicalId)) continue
      const losers = (rank.superseded ?? []).filter(id => !restoredSet.has(id))
      if (losers.length === 0) continue
      const projectId = safeProjectId(rank.projectId)
      if (projectId === '') continue
      const projectPath = typeof config.projects?.[projectId]?.path === 'string' ? config.projects[projectId].path : ''
      try {
        const moved = await quarantineSessionCopies({
          home,
          config,
          projectId,
          projectPath,
          ids: losers,
          reason: 'superseded',
          by: 'sync',
          tombstones: tombstonesForLosers,
        })
        losersMoved += moved.moved
        for (const id of moved.movedIds) {
          superseded.push({ id, projectId, reason: 'superseded', canonicalId: rank.canonicalId })
        }
      } catch {
        // карантин проигравшей копии — вспомогательный шаг, восстановление уже сделано
      }
    }
    // Метки проигравших копий — в тот же tombstones.json, что и restored.
    // Ошибка записи метки не отменяет восстановление: предупреждаем и ставим
    // отправку в очередь, чтобы метки не потерялись молча.
    if (losersMoved > 0) {
      try {
        const saved = await writeTombstones(config.repoDir, tombstonesForLosers)
        if (saved?.wasCorrupt === true) {
          warning = 'файл меток удаления был повреждён: старый сохранён в бэкапе, метки перезаписаны'
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        warning = `метки проигравших копий не записаны: ${reason}`
        await queueFailedOperation(home, {
          type: 'push',
          payload: { action: 'push' },
          error: warning,
          errorKind: 'format',
        })
        warningQueued = true
      }
    }
  }

  let committed = false
  const commitGuard = backendGuard(remote, 'commit', backendLabel(remote, config))
  if (commitGuard.ok !== true) {
    warning = `изменения сохранены в зеркале, но ${commitGuard.message}`
  } else {
    try {
      const commit = await remote.commit(`dsh-sync: restore sessions (${config.deviceId})`)
      committed = commit.committed === true
    } catch (error) {
      const failure = classifyBackendFailure(error, { operation: 'commit', kind: backendLabel(remote, config) })
      warning = failure.unsupported
        ? failure.message
        : `изменения сохранены в зеркале, но отправить их не удалось: ${failure.message}`
    }
  }
  if (warning !== '' && !warningQueued) {
    // H6: отправку повторим из очереди, восстановление уже сделано.
    await queueFailedOperation(home, {
      type: 'push',
      payload: { action: 'push' },
      error: warning,
      errorKind: 'reserve',
    })
  }

  // restoredFrom: прежняя причина удаления — в журнал рядом с restoredIds.
  const tombstonesAfter = await readTombstones(config.repoDir)
  const restoredFrom = {}
  for (const id of canonicalRestored) restoredFrom[id] = restoredFromOf(tombstonesAfter, id)

  const restored = result.restored?.length ?? 0
  const notes = []
  if (result.failed.length > 0) notes.push(`не удалось: ${result.failed.length}`)
  if (superseded.length > 0) notes.push(`конфликтующих копий в карантин (superseded): ${superseded.length}`)
  if (idFixed.length > 0) notes.push(`id приведён к каноническому: ${idFixed.length}`)
  // Отчёт о восстановлении группы: с какого id начали, что вернули целиком.
  const groupRequest = requestedGroups[0]
  const groupSize = expandedRequested.length
  const restoredGroup = {
    requested: requestedRaw,
    ...(groupRequest === undefined ? {} : { root: groupRequest.root }),
    size: groupSize,
    children: Math.max(0, groupSize - 1),
    ids: canonicalRestored,
    restored,
    group: groupSize > 1,
  }
  if (restored > 0 && groupSize > 1 && !notes.some(note => note.includes('группы'))) {
    notes.push(`вся группа: ${restored} (вместе с ${subagentsPhrase(groupSize - 1)})`)
  }
  const message = restored > 0
    ? `восстановлено сессий: ${restored}${notes.length > 0 ? `, ${notes.join(', ')}` : ''}`
    : result.failed.length > 0
      ? `не удалось восстановить: ${result.failed.length} (${result.failed[0].message})`
      : result.skipped.length > 0
        ? 'восстанавливать нечего: карантин истёк или метка уже снята'
        : 'восстанавливать нечего'
  const record = {
    ok: true,
    at: new Date().toISOString(),
    action: 'restore',
    mode: 'host',
    message,
    restored,
    restoredIds: canonicalRestored,
    restoredFrom,
    restoredGroup,
    // D4: рейтинг копий и канонический id с детьми — в журнале восстановления.
    ...(restoreRank.length > 0
      ? {
          restoreRank: restoreRank.map(item => ({
            requested: item.requested,
            canonicalId: item.canonicalId,
            winnerId: item.winnerId,
            children: item.children,
            match: item.match,
          })),
          canonicalIds: [...new Set(restoreRank.map(item => item.canonicalId))],
        }
      : {}),
    skippedIds: result.skipped,
    failed: result.failed,
    // H4: метка удаления снята (restored), проигравшие копии — superseded.
    reasons: ['restored', ...(superseded.length > 0 ? ['superseded'] : [])],
    by: ['owner', ...(superseded.length > 0 ? ['sync'] : [])],
    ...(superseded.length > 0 ? { superseded: superseded.map(item => item.id), supersededDetails: superseded } : {}),
    ...(idFixed.length > 0 ? { idFixed } : {}),
    committed,
    ...(warning !== '' ? { warning } : {}),
  }
  await recordRun(home, record)
  invalidateSessionStates()
  return { status: 200, body: { ok: true, ...record } }
}

/**
 * Удаление копии локальной сессии из облака (H5: проверка интерфейса backend).
 * @returns {{ status: number, body: object }}
 */
async function deleteCloudCopyAction(ctx, payload = {}) {
  const home = dshHome()
  // Удаление облачной копии меняет зеркало (карантин + коммит) — под локом.
  const outcome = await mirrorWrite('cloud-copy', () => deleteCloudCopyActionUnlocked(ctx, payload, home))
  if (outcome?.busy === true) {
    return { status: 409, body: mirrorBusyBody(outcome, { action: 'cloud-copy-delete' }) }
  }
  return outcome
}

/** Тело `deleteCloudCopyAction` под уже взятым локом зеркала. */
async function deleteCloudCopyActionUnlocked(ctx, payload = {}, home = dshHome()) {
  const id = typeof payload.id === 'string' ? payload.id.trim() : ''
  const config = await loadConfig(home)
  const modes = await readSessionModes(home)
  if (payload.confirm !== true) {
    const inspected = await inspectCloudCopy({ home, config, sessionId: id, modes })
    const message = inspected.ok === true
      ? 'в облаке есть копия этой локальной сессии; подтвердите удаление — локальная сессия останется'
      : inspected.message
    return { status: 409, body: { ...inspected, ok: false, code: inspected.ok === true ? 'confirm-required' : inspected.code, message } }
  }
  // Удаление должно доехать до облака: иначе копия вернётся следующим
  // приёмом. Сначала приводим зеркало к удалённой ветке (как и
  // восстановление), и только потом переносим копию в карантин: иначе
  // fetch+reset затёр бы незакоммиченные изменения. Сетевой сбой не
  // отменяет локальное удаление — метка manual ляжет в коммит при
  // следующей успешной отправке.
  let remote
  let warning = ''
  try {
    remote = await createRemote(config)
  } catch (error) {
    const failure = classifyBackendFailure(error, { operation: 'sync', kind: backendLabel(undefined, config) })
    warning = failure.message
  }
  if (remote !== undefined) {
    const syncGuard = backendGuard(remote, 'sync', backendLabel(remote, config))
    if (syncGuard.ok !== true) {
      warning = `${syncGuard.message}; удаление уйдёт при следующей синхронизации`
    } else {
      try {
        await remote.sync()
      } catch (error) {
        const failure = classifyBackendFailure(error, { operation: 'sync', kind: backendLabel(remote, config) })
        const cloudWarning = `${failure.message}; удаление уйдёт при следующей синхронизации`
        warning = warning === '' ? cloudWarning : `${warning}; ${cloudWarning}`
      }
    }
  }
  const result = await deleteCloudCopy({ home, config, sessionId: id, modes })
  if (result.ok !== true) {
    return { status: result.code === 'no-cloud-copy' ? 404 : 409, body: result }
  }
  let committed = false
  if (remote !== undefined) {
    const commitGuard = backendGuard(remote, 'commit', backendLabel(remote, config))
    if (commitGuard.ok !== true) {
      const commitWarning = `${commitGuard.message}; удаление уйдёт при следующей синхронизации`
      warning = warning === '' ? commitWarning : `${warning}; ${commitWarning}`
    } else {
      try {
        const commit = await remote.commit(`dsh-sync: delete cloud copy of local session ${id} (${config.deviceId})`)
        committed = commit.committed === true
      } catch (error) {
        const failure = classifyBackendFailure(error, { operation: 'commit', kind: backendLabel(remote, config) })
        const commitWarning = `${failure.message}; удаление уйдёт при следующей синхронизации`
        warning = warning === '' ? commitWarning : `${warning}; ${commitWarning}`
      }
    }
  }
  if (warning !== '') {
    // H6: удаление копии повторим из очереди.
    await queueFailedOperation(home, {
      type: 'delete',
      payload: { id, cloudCopy: true },
      error: warning,
      errorKind: 'reserve',
    })
  }
  const record = {
    ok: true,
    at: new Date().toISOString(),
    action: 'cloud-copy-delete',
    mode: 'host',
    message: `${result.message}${warning !== '' ? `; ${warning}` : ''}`,
    projectId: result.projectId,
    removed: 1,
    removedIds: [id],
    reasons: ['manual'],
    by: ['owner'],
    quarantined: result.quarantined === true,
    bytes: result.bytes,
    committed,
    ...(warning !== '' ? { warning } : {}),
  }
  await recordRun(home, record)
  invalidateSessionStates()
  return { status: 200, body: record }
}

/**
 * Бест-эффорт коммит зеркала для действий режима: локальное действие уже
 * сделано, сеть не должна его отменять. Ошибка возвращается строкой и уходит
 * в очередь, а не превращается в исключение.
 */
async function commitMirrorChanges(config, message) {
  let remote
  try {
    remote = await createRemote(config)
  } catch (error) {
    return { committed: false, warning: classifyBackendFailure(error, { operation: 'commit', kind: backendLabel(undefined, config) }).message }
  }
  const guard = backendGuard(remote, 'commit', backendLabel(remote, config))
  if (guard.ok !== true) return { committed: false, warning: guard.message }
  try {
    const result = await remote.commit(message)
    return { committed: result?.committed === true, warning: '' }
  } catch (error) {
    return { committed: false, warning: classifyBackendFailure(error, { operation: 'commit', kind: backendLabel(remote, config) }).message }
  }
}

/** Запись действия режима в журнал (одна точка, чтобы не дублировать запуск). */
async function recordModeAction(home, record) {
  return recordRun(home, record)
}

/** Сводка «локальная навсегда» для журнала и панели. */
function localOnlySummary(result) {
  return {
    declarations: Number(result?.declarations ?? 0) || 0,
    declaredIds: Array.isArray(result?.declaredIds) ? result.declaredIds.slice(0, 100) : [],
    removed: Number(result?.removed ?? 0) || 0,
    removedIds: Array.isArray(result?.removedIds) ? result.removedIds.slice(0, 100) : [],
    modesChanged: Number(result?.modesChanged ?? 0) || 0,
    tombstoneAdded: Number(result?.tombstoneAdded ?? 0) || 0,
  }
}

/**
 * Перед синхронизацией: опубликовать объявления в зеркале и поставить
 * локальный режим объявленным сессиям. После этого push/pull уже пропускают их
 * (движок читает `session-modes.json` и метку `made-local`).
 */
async function prepareLocalOnlyState(home, config) {
  // Объявления «локальная навсегда» пишутся в зеркало (ручной архив + метка):
  // через общий лок, чтобы не пересечься с child-синхронизацией.
  return mirrorWrite('local-only', async () => {
    try {
      return await enforceLocalOnly({ home, config })
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * После синхронизации: если чужое устройство вернуло копию объявленной сессии
 * в зеркало — снова в карантин, метка made-local и коммит. Идемпотентно:
 * без объявлений ничего не пишет.
 */
async function reconcileLocalOnlyState(ctx, home, config) {
  // Проверка и карантин копий + коммит — запись в зеркало: только под локом.
  // Вложенный вызов из уже залоченной операции лок второй раз не берёт.
  return mirrorWrite('local-only', () => reconcileLocalOnlyStateUnlocked(ctx, home, config))
}

/** Тело `reconcileLocalOnlyState` под уже взятым локом. */
async function reconcileLocalOnlyStateUnlocked(ctx, home, config) {
  const result = await prepareLocalOnlyState(home, config)
  if (result.ok !== true) return result
  if (result.changed === true) {
    const commit = await commitMirrorChanges(config, `dsh-sync: local-only sessions (${config.deviceId})`)
    result.committed = commit.committed
    if (commit.warning !== '') {
      result.warning = commit.warning
      await queueFailedOperation(home, {
        type: 'push',
        payload: { action: 'push', localOnly: true },
        error: commit.warning,
      })
    }
  }
  return result
}

/**
 * Режим «локальная / облачная» вместе с объявлением «локальная навсегда».
 *
 * Облачная → локальная: режим, объявление в зеркале, карантин копии с
 * причиной made-local и метка той же причины. Локальная → облачная: снять
 * объявление и метку, вернуть режим cloud (отправка — отдельным push).
 */
async function switchSessionMode(ctx, payload = {}) {
  const home = dshHome()
  const mode = payload.mode === MODE_LOCAL ? MODE_LOCAL : 'cloud'
  const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
  if (workspaceId !== '') {
    // Умолчание пространства: существующим сессиям фиксируется прежний
    // режим, чтобы смена умолчания не переключала их задним числом.
    const directory = await workspaceDirectory(ctx, home)
    const workspace = directory.workspaces.find(item => item.id === workspaceId)
    const sessionIds = workspace?.sessionIds ?? Object.keys(directory.sessionWorkspace)
      .filter(sessionId => directory.sessionWorkspace[sessionId] === workspaceId)
    const result = await setWorkspaceDefaultMode(home, workspaceId, mode, { sessionIds })
    invalidateSessionStates()
    return { ok: true, scope: 'workspace', ...result }
  }
  const ids = normalizeIdList(payload.ids !== undefined ? payload.ids : payload.id)
  // Режим группы: вместе с родителем переключаются его субагенты, иначе
  // ребёнок уехал бы в зеркало без родителя. Связи берём из заголовков
  // сессий (host-часть отдаёт `parent` без чтения логов).
  const located = await localSessionsFor(ctx, home, '')
  const groups = buildSessionGroups(located.sessions.map((session) => ({
    id: session.id,
    header: typeof session.parent === 'string' && session.parent !== ''
      ? { id: session.id, parentSession: session.parent }
      : undefined,
  })))
  const config = await loadConfig(home)
  // Смена режима пишет в зеркало: режим, объявление «локальная навсегда»,
  // карантин копии и коммит — всё под общим локом.
  const outcome = await mirrorWrite('mode', async () => {
    const result = await setSessionMode(home, ids, mode, { groups })
    const affected = Array.isArray(result.ids) ? result.ids : []
    let declared = 0
    let undeclared = 0
    let quarantined = 0
    const removedIds = []
    const failures = []
    for (const id of affected) {
      if (mode === MODE_LOCAL) {
        const local = await makeSessionLocal({ home, config, sessionId: id, options: { declaredBy: config.deviceId } })
        if (local.declared === true) declared += 1
        if (local.quarantined === true) {
          quarantined += 1
          removedIds.push(normalizeSessionId(id))
        }
        // «Локальная навсегда» не выполнена (raw/prefixed, нет копии, отказ):
        // нельзя отвечать ok:true, иначе пользователь думает, что данных в
        // облаке нет. Операция остаётся в очереди повторов.
        if (local.ok !== true && local.declared !== true) {
          failures.push({ id, code: local.code ?? 'mode/local-failed', message: local.message ?? '' })
        }
      } else {
        const cloud = await makeSessionCloud({ home, config, sessionId: id })
        if (cloud.undeclared === true || cloud.tombstoneDropped === true) undeclared += 1
      }
    }
    let committed = false
    let warning = ''
    if (affected.length > 0) {
      const commit = await commitMirrorChanges(config, `dsh-sync: session mode ${mode} (${config.deviceId})`)
      committed = commit.committed
      warning = commit.warning
      if (warning !== '') {
        await queueFailedOperation(home, {
          type: 'mode',
          payload: { ids: affected, mode, declare: mode === MODE_LOCAL },
          error: warning,
        })
      }
    }
    return { result, affected, declared, undeclared, quarantined, removedIds, committed, warning, failures }
  })
  if (outcome?.busy === true) {
    return mirrorBusyBody(outcome, { action: 'session-mode' })
  }
  const { result, affected, declared, undeclared, quarantined, removedIds, failures = [] } = outcome
  const committed = outcome.committed === true
  let warning = typeof outcome.warning === 'string' ? outcome.warning : ''
  if (failures.length > 0) {
    const text = `не удалось сделать локальными: ${failures.length} (${failures[0].code})`
    warning = warning === '' ? text : `${warning}; ${text}`
  }
  // «Сделать облачной» отправляет сессию сразу, не дожидаясь автопушка.
  // Уже вне лока: child-синхронизация берёт лок сама, а нам ждать её не нужно.
  if (mode !== MODE_LOCAL && payload.push === true && affected.length > 0) {
    try {
      const record = await runSync(ctx, 'push')
      if (typeof record?.message === 'string') warning = warning === '' ? record.message : `${warning}; ${record.message}`
    } catch (error) {
      const pushWarning = error instanceof Error ? error.message : String(error)
      warning = warning === '' ? pushWarning : `${warning}; ${pushWarning}`
    }
  }
  invalidateSessionStates()
  const body = {
    ok: failures.length === 0,
    ...result,
    localOnly: {
      mode,
      declared,
      undeclared,
      quarantined,
      removedIds,
      declarations: (await localOnlyState({ home, config })).ids.length,
    },
    committed,
    ...(failures.length > 0 ? { failed: failures.slice(0, 20), code: 'mode/partial' } : {}),
    ...(warning !== '' ? { warning } : {}),
  }
  if (mode === MODE_LOCAL) {
    body.message = quarantined > 0
      ? `сессии локальные навсегда: облачных копий убрано ${quarantined}`
      : 'сессии локальные навсегда: облачных копий не было'
  } else {
    body.message = undeclared > 0
      ? 'сессии снова облачные: объявление локальности снято'
      : 'сессии облачные'
  }
  return body
}

/**
 * «Убрать облачные копии локальных сессий»: миграция старых локальных сессий,
 * у которых в зеркале осталась копия. Без confirm:true — только показывает
 * найденное (409), с подтверждением — карантин made-local и коммит.
 */
async function runLocalOnlyMigration(ctx, payload = {}) {
  const home = dshHome()
  // Миграция убирает облачные копии: карантин, метки и коммит — под общим локом.
  const outcome = await mirrorWrite('local-only', () => runLocalOnlyMigrationUnlocked(ctx, payload, home))
  if (outcome?.busy === true) {
    return { status: 409, body: mirrorBusyBody(outcome, { action: 'local-only-migration' }) }
  }
  return outcome
}

/** Тело `runLocalOnlyMigration` под уже взятым локом зеркала. */
async function runLocalOnlyMigrationUnlocked(ctx, payload = {}, home = dshHome()) {
  const config = await loadConfig(home)
  const inspected = await localOnlyMigrationCandidates({ home, config })
  if (payload.confirm !== true) {
    return {
      status: 409,
      body: {
        ok: false,
        code: 'confirm-required',
        count: inspected.count,
        sessions: inspected.sessions,
        message: inspected.count === 0
          ? 'облачных копий локальных сессий нет — убирать нечего'
          : `в облаке остались копии локальных сессий: ${inspected.count}; подтвердите удаление копий — сами сессии останутся`,
      },
    }
  }
  const removedIds = []
  const projects = new Set()
  for (const candidate of inspected.sessions) {
    const result = await makeSessionLocal({ home, config, sessionId: candidate.id, options: { declaredBy: config.deviceId } })
    if (result.quarantined === true) {
      removedIds.push(candidate.id)
      if (candidate.projectId !== undefined) projects.add(candidate.projectId)
    }
  }
  // Коммит и повторная проверка остатка — так же, как после переключения режима.
  const reconcile = await reconcileLocalOnlyState(ctx, home, config)
  const message = removedIds.length > 0
    ? `облачных копий убрано: ${removedIds.length}; сессии остались локальными`
    : 'убирать нечего: облачных копий локальных сессий нет'
  const record = {
    ok: true,
    at: new Date().toISOString(),
    action: 'local-only-migration',
    mode: 'host',
    message: `${message}${reconcile.warning !== undefined ? `; ${reconcile.warning}` : ''}`,
    removed: removedIds.length,
    removedIds,
    projects: [...projects],
    reasons: ['made-local'],
    by: ['owner'],
    quarantined: removedIds.length,
    declarations: Number(reconcile.declarations ?? 0) || 0,
    committed: reconcile.committed === true,
    ...(reconcile.warning !== undefined ? { warning: reconcile.warning } : {}),
  }
  await recordModeAction(home, record)
  invalidateSessionStates()
  return { status: 200, body: record }
}

/**
 * H6: цикл разбора очереди. Обработчики повторяют операции теми же путями, что
 * и кнопки панели; таймаут короткий, чтобы закрытие DSH не ждало сеть.
 */
export async function flushOutboxCycle(ctx, options = {}) {
  const home = dshHome()
  if (automation.flushing) {
    return { skipped: true, remaining: (await outboxSummary(home)).count }
  }
  automation.flushing = true
  try {
    const summary = await outboxSummary(home)
    if (summary.count === 0) return { skipped: false, flushed: 0, failed: 0, remaining: 0 }
    // Конфига нет (например, DSH закрывается, а home уже убирают): не создаём
    // его чтением — повторять операции всё равно не по чему.
    if (!existsSync(join(home, CONFIG_FILE))) {
      return { skipped: true, flushed: 0, failed: 0, remaining: summary.count, message: 'нет конфигурации' }
    }
    const config = await loadConfig(home)
    const handlers = {
      push: async (operation) => {
        // H5: резерв без метода не зовём — сообщаем и оставляем в очереди.
        // Проверяем только операции про резерв: обычный push идёт в зеркало.
        if (operation?.payload?.secondary === true) {
          const secondaryCheck = secondaryOperationSupported(config, 'sync')
          if (secondaryCheck.ok !== true) return { ok: false, message: secondaryCheck.message }
        }
        const record = await runSync(ctx, 'push')
        return { ok: record?.ok === true, message: typeof record?.message === 'string' ? record.message : '' }
      },
      delete: async (operation) => {
        const payload = { ...(operation.payload ?? {}), confirm: true }
        if (payload.cloudCopy === true) {
          const result = await deleteCloudCopyAction(ctx, { id: payload.id, confirm: true })
          return { ok: result.body?.ok === true, message: result.body?.message ?? '' }
        }
        const record = await runPrune(ctx, payload)
        return { ok: record?.ok === true, message: typeof record?.message === 'string' ? record.message : '' }
      },
      restore: async (operation) => {
        const result = await restoreSessions(ctx, operation.payload ?? {})
        return { ok: result.body?.ok === true, message: result.body?.message ?? '' }
      },
      mode: async (operation) => {
        // Повтор смены режима идёт тем же путём, что и кнопка: объявление,
        // карантин копии и коммит. Идемпотентно — дублей не создаёт.
        const body = await switchSessionMode(ctx, operation.payload ?? {})
        return { ok: body?.ok === true, message: typeof body?.message === 'string' ? body.message : '' }
      },
    }
    const outcome = await flushOutbox(home, {
      handlers,
      opTimeoutMs: options.opTimeoutMs,
      totalTimeoutMs: options.totalTimeoutMs,
      // Аудит 23, п.8: при разборе очереди действует тот же настраиваемый лимит.
      limit: outboxLimitFromConfig(config),
    })
    if (Array.isArray(outcome.dropped) && outcome.dropped.length > 0) {
      // Вытеснение при разборе очереди — предупреждение в UI, не тишина.
      pushNotice('error', describeOutboxDropped(outcome.dropped[outcome.dropped.length - 1]))
    }
    if (outcome.flushed.length > 0 || outcome.failed.length > 0) {
      invalidateSessionStates()
    }
    return outcome
  } catch (error) {
    return { skipped: false, flushed: 0, failed: 0, remaining: (await outboxSummary(home)).count, message: error instanceof Error ? error.message : String(error) }
  } finally {
    automation.flushing = false
  }
}

/**
 * Одноразовая уборка старых автофорков DSH HOME (16 копий, созданных
 * ошибкой pull-развилки до исправления). Это НЕ автоархивация: правило
 * предельно узкое (конкретный родитель, его createdAt, cwd и отсутствие
 * workspace/origin), выполняется один раз по маркеру и только если найдено
 * не больше 50 кандидатов. Обычные пользовательские сессии не затрагиваются.
 */
const LEGACY_AUTO_FORK_PARENT = 'session-36836103-4636-44a2-8103-249bedede551'
const LEGACY_AUTO_FORK_CREATED_AT = 1793910485742
const LEGACY_AUTO_FORK_MARKER = 'auto-fork-cleanup-v1.json'

async function archiveLegacyAutoForks(ctx) {
  const registry = ctx?.get?.('workspaceRegistry')
  if (registry === undefined || typeof registry.archiveSession !== 'function') return 0
  const home = dshHome()
  const markerPath = join(home, 'dsh-sync', LEGACY_AUTO_FORK_MARKER)
  try {
    await stat(markerPath)
    return 0
  } catch {
    // маркера нет — миграция ещё не выполнялась
  }
  let local
  try {
    local = await listLocalSessions(home)
  } catch {
    return 0
  }
  let config
  try {
    config = await loadConfig(home)
  } catch {
    return 0
  }
  const attached = new Set((registry.list?.() ?? []).flatMap(workspace => workspace.sessionIds ?? []))
  const candidates = local.filter(session => {
    const header = session.header ?? {}
    const parent = typeof header.parentSession === 'string' ? header.parentSession : ''
    if (parent !== LEGACY_AUTO_FORK_PARENT && `session-${parent}` !== LEGACY_AUTO_FORK_PARENT) return false
    if (header.origin !== undefined) return false
    if (header.delegationDepth !== 0) return false
    if (header.createdAt !== LEGACY_AUTO_FORK_CREATED_AT) return false
    if (!matchesProjectPath(header.cwd, config)) return false
    if (attached.has(session.id)) return false
    return true
  })
  if (candidates.length === 0) return 0
  if (candidates.length > 50) return 0
  const archived = []
  const failed = []
  for (const session of candidates) {
    try {
      await registry.archiveSession(session.id, { stopActivity: false })
      archived.push(session.id)
    } catch {
      failed.push(session.id)
    }
  }
  if (failed.length === 0) {
    try {
      await mkdir(join(home, 'dsh-sync'), { recursive: true })
      await writeFile(markerPath, `${JSON.stringify({ at: new Date().toISOString(), parent: LEGACY_AUTO_FORK_PARENT, archived }, null, 2)}\n`)
    } catch {
      // маркер не записан — следующий проход увидит, что архивировать нечего
    }
  }
  return archived.length
}

/** Включить фоновую синхронизацию: первый такт через 10 с, дальше раз в минуту. */
function startAutomation(ctx) {
  automation.enabled = true
  try {
    resumeAutoSyncIfRequested(dshHome())
    startupBoot(dshHome(), { enabled: startupEnabledFromConfig(dshHome()) })
  } catch {
    // индикатор прогресса не должен мешать запуску синхронизации
  }
  // Чистое состояние на старте плагина: дальше поднимаем сохранённый backoff.
  automation.state = 'idle'
  automation.running = false
  automation.backoff = emptyBackoff()
  automation.lastError = ''
  automation.persistedSnapshot = ''
  // P2-3: до первого такта поднимаем сохранённые state/backoff — перезапуск
  // DSH не должен обнулять паузу после ошибок и «долбить» зеркало.
  try {
    restoreAutomationState(dshHome())
  } catch {
    // state.json недоступен — стартуем с чистого состояния
  }
  automation.stateRestored = true
  void ensureProjectDefaults(ctx).catch(() => {})
  ctx.effect(() => {
    const initial = setTimeout(() => {
      void autoTick(ctx)
    }, 3_000)
    initial.unref?.()
    const timer = setInterval(() => {
      void autoTick(ctx)
    }, 60_000)
    timer.unref?.()

    // H6: очередь невыполненных операций разбираем при старте и по таймеру.
    const outboxStart = setTimeout(() => {
      void flushOutboxCycle(ctx, { opTimeoutMs: 20_000, totalTimeoutMs: 30_000 })
    }, 12_000)
    outboxStart.unref?.()
    const outboxTimer = setInterval(() => {
      void flushOutboxCycle(ctx, { opTimeoutMs: 60_000, totalTimeoutMs: 90_000 })
    }, 90_000)
    outboxTimer.unref?.()

    // P1-4: авто-карантин пустых сессий — раз в час (независимо от того,
    // включена ли автосинхронизация: настройка blankQuarantineHours своя).
    // Первый проход через 20 секунд после старта, чтобы не мешать загрузке.
    const blankStart = setTimeout(() => {
      void blankQuarantineTick(ctx)
    }, 20_000)
    blankStart.unref?.()
    const blankTimer = setInterval(() => {
      void blankQuarantineTick(ctx)
    }, 60 * 60_000)
    blankTimer.unref?.()

    // Одноразовая точечная уборка уже созданных автофорков (не таймер и не
    // автоархивация по названию): после маркера больше не запускается.
    const legacyForkCleanup = setTimeout(() => {
      void archiveLegacyAutoForks(ctx)
    }, 4_000)
    legacyForkCleanup.unref?.()

    // Страховка списка: если кеш проекций какой-то холодной сессии остался
    // без title (старая версия плагина, ручная чистка), возвращаем название
    // из лога до того, как пользователь её откроет.
    const titleRepair = setTimeout(() => {
      void (async () => {
        try {
          const repairHome = dshHome()
          const repairConfig = await loadConfig(repairHome)
          await applySessionMetaTitles(ctx, repairHome, repairConfig)
        } catch {
          // применение названий — вспомогательный шаг
        }
        await repairProjectionTitles(ctx, dshHome()).catch(() => {})
      })()
    }, 5_000)
    titleRepair.unref?.()

    // Немедленная отправка после завершённого хода: раньше автоотправка ждала
    // до 60 с такта и 5 минут лимита, поэтому закрытый сразу после работы DSH
    // мог не успеть запушить сессию. Теперь turn/end сбрасывает окно и через
    // 1,5 с запускает обычный autoTick (он сам учитывает enabled/backoff/лок).
    let turnPushTimer = null
    const scheduleTurnEndPush = () => {
      if (turnPushTimer !== null) return
      turnPushTimer = setTimeout(() => {
        turnPushTimer = null
        if (automation.running) return
        automation.lastPushAt = 0
        void autoTick(ctx)
      }, 1_500)
      turnPushTimer.unref?.()
    }
    if (typeof ctx.on === 'function') {
      ctx.effect(() => {
        const off = ctx.on('session/event', (_session, event) => {
          if (event?.type === 'turn/end') scheduleTurnEndPush()
        })
        return () => {
          if (typeof off === 'function') off()
          if (turnPushTimer !== null) {
            clearTimeout(turnPushTimer)
            turnPushTimer = null
          }
        }
      })
    }

    // Быстрый сторож удалений: плагин удаления сессий убирает её из рабочего
    // пространства, а список меняется сразу. Проверяем каждые 5 секунд, чтобы
    // удаление уезжало в зеркало почти мгновенно, без ожидания минуты.
    automation.workspaceCount = countWorkspaceSessions(ctx)
    const watcher = setInterval(() => {
      if (automation.running) return
      const now = countWorkspaceSessions(ctx)
      if (automation.workspaceCount !== undefined && now < automation.workspaceCount) {
        automation.workspaceCount = now
        if (!automation.workspacePushPending) {
          automation.workspacePushPending = true
          void runSync(ctx, 'push')
            .catch(() => {})
            .finally(() => {
              automation.workspacePushPending = false
            })
        }
      } else {
        automation.workspaceCount = now
      }
    }, 5_000)
    watcher.unref?.()

    automation.timer = timer
    return () => {
      clearTimeout(initial)
      clearInterval(timer)
      clearInterval(watcher)
      clearTimeout(outboxStart)
      clearInterval(outboxTimer)
      clearTimeout(blankStart)
      clearInterval(blankTimer)
      automation.enabled = false
      // Последний разбор очереди при закрытии: короткий таймаут (5–10 с),
      // выход DSH не блокируем — операция останется в файле до следующего старта.
      void Promise.race([
        flushOutboxCycle(ctx, {
          opTimeoutMs: OUTBOX_SHUTDOWN_TIMEOUT_MS,
          totalTimeoutMs: OUTBOX_SHUTDOWN_TIMEOUT_MS,
        }),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, OUTBOX_SHUTDOWN_TIMEOUT_MS + 500)
          timer.unref?.()
        }),
      ])
    }
  }, 'dsh-sync: automation')
}

/** Периодическая проверка обновлений: первая через полминуты, дальше раз в 6 часов. */
function startUpdateWatch(ctx) {
  ctx.effect(() => {
    let stopped = false
    let timer
    const tick = async () => {
      if (stopped) return
      try {
        const fresh = await checkForUpdate(() => resolveGitHubToken(ctx))
        if (fresh.status === 'behind' && fresh.latest !== announcedVersion) {
          announcedVersion = fresh.latest
          pushNotice('update', `Доступна новая версия dsh-sessions (${String(fresh.latest).slice(0, 7)}). Обновить можно в карточке плагина.`)
          pushNotice('update', 'Новая версия установится автоматически после короткой паузы.')
          setTimeout(() => {
            try {
              applyUpdate(ctx)
            } catch {
              // менеджер плагинов может быть недоступен — не критично
            }
          }, 120_000).unref?.()
        }
      } catch (error) {
        pushNotice('error', `Проверка обновлений не удалась: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!stopped) {
        timer = setTimeout(() => void tick(), UPDATE_CHECK_INTERVAL_MS)
        timer.unref?.()
      }
    }
    const first = setTimeout(() => void tick(), 30_000)
    first.unref?.()
    return () => {
      stopped = true
      clearTimeout(first)
      clearTimeout(timer)
    }
  }, 'dsh-sync: update watch')
}

// --- M9-A: единый снапшот состояния панели ----------------------------------
//
// `/state` и `/sessions` раньше собирались независимо и каждый раз заново:
// /state читал все логи зеркала, /sessions — свой набор файлов. Теперь один
// расчёт готовит оба ответа, а повторные опросы получают снапшот из памяти.
// Сам механизм — в lib/state-snapshot.mjs; здесь только источники и файлы,
// изменение которых делает снапшот устаревшим.

/** TTL снапшота: из окружения (тесты) или значение по умолчанию. */
function stateSnapshotTtlMs() {
  const raw = Number(process.env.DSH_SYNC_STATE_SNAPSHOT_TTL_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : SNAPSHOT_TTL_MS
}

/** Файлы, изменение которых делает снапшот состояния устаревшим. */
function stateSnapshotFiles(home, config) {
  const files = [
    join(home, CONFIG_FILE),
    join(home, 'dsh-sync', LEDGER_FILE),
    join(home, 'dsh-sync', LAST_RUN_FILE),
    join(home, 'dsh-sync', HISTORY_FILE),
    // alerts.json пишет evaluateAlerts после прогона: панель должна увидеть
    // предупреждение без ожидания TTL снапшота.
    join(home, 'dsh-sync', ALERTS_FILE),
    join(home, 'dsh-sync', OUTBOX_FILE),
    join(home, 'dsh-sync', OUTBOX_DROPPED_FILE),
    join(home, 'dsh-sync', OUTBOX_QUARANTINE_FILE),
    join(home, 'dsh-sync', MODES_FILE),
    join(home, 'dsh-sync', LOCAL_ONLY_FILE),
    join(home, 'dsh-sync', STATE_FILE),
    join(home, 'dsh-sync', SECONDARY_STATUS_FILE),
    // Центр конфликтов: разрешение обновляет inbox — панель должна увидеть это
    // без ожидания TTL снапшота.
    join(home, 'dsh-sync', CONFLICTS_FILE),
    join(home, WORKSPACE_STORE),
  ]
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '') {
    // Надгробия и прогресс выгрузки лежат рядом с зеркалом.
    files.push(join(repoDir, TOMBSTONES_FILE))
    files.push(uploadProgressPath(repoDir))
  }
  return files
}

/**
 * Подпись источников состояния: mtime+size файлов плюс метаданные логов.
 * Логи зеркала берутся только как метаданные (id/mtime/size из кэша стора):
 * подпись не должна возвращать чтение сотен мегабайт на каждый опрос.
 */
async function stateSignature(ctx) {
  const home = dshHome()
  let config
  try {
    config = await loadConfig(home)
  } catch {
    config = { projects: {}, repoDir: '' }
  }
  const parts = [await fileSignature(stateSnapshotFiles(home, config))]
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '') {
    for (const projectId of Object.keys(config.projects ?? {})) {
      try {
        const mirrored = await listMirrorSessionsCached(repoDir, projectId)
        parts.push(mirrored.map(item => `${item.id}:${item.mtimeMs}:${item.size}`).join(','))
      } catch {
        parts.push(`mirror-error:${projectId}`)
      }
    }
  }
  // Локальные сессии: id и объём из сервиса сессий (как в computeFingerprint).
  parts.push(await computeFingerprint(ctx))
  return parts.join('|')
}

/** Живые снапшоты: apply может вызываться несколько раз (перезагрузка плагина). */
const stateSnapshots = new Set()

/** Сбросить снапшот состояния: после операций панель видит результат сразу. */
export function invalidateStateSnapshot() {
  for (const snapshot of stateSnapshots) snapshot.invalidate('operation')
}

/** Счётчики последнего созданного снапшота — для тестов и диагностики. */
export function stateSnapshotStats() {
  const list = [...stateSnapshots]
  return list.length === 0 ? null : list[list.length - 1].stats()
}

export function apply(ctx) {
  void migrateSecret(ctx)

  void noteInstalledVersion().then((from) => {
    updatedFromVersion = from
  })

  // Встроенный плагин удаления: свой код, свои маршруты, своя область отказа.
  try {
    applyDeletePlugin(ctx)
  } catch (error) {
    console.error('[dsh-sessions] удаление сессий недоступно:', error)
  }

  const failures = []

  // M9-A: один снапшот на оба маршрута. Сборка кладёт сразу и state, и sessions;
  // ошибки запоминаем отдельно, чтобы падение одного ответа не ломало другой
  // (формат ответов и коды ошибок прежние).
  const stateSnapshot = createStateSnapshot({
    ttlMs: stateSnapshotTtlMs(),
    collect: async () => {
      const value = { state: null, sessions: null, stateError: '', sessionsError: '' }
      try {
        value.state = await readState(ctx)
      } catch (error) {
        value.stateError = error instanceof Error ? error.message : String(error)
      }
      try {
        value.sessions = await sessionStates(ctx)
      } catch (error) {
        value.sessionsError = error instanceof Error ? error.message : String(error)
      }
      return value
    },
    signature: () => stateSignature(ctx),
  })
  stateSnapshots.add(stateSnapshot)
  try {
    ctx.effect(() => () => stateSnapshots.delete(stateSnapshot), 'dsh-sync: state snapshot')
  } catch {
    // эффект недоступен (тестовый ctx) — снапшот живёт до перезагрузки плагина
  }

  const route = (label, path, handler, methods = ['POST']) => {
    // Обёртка читает тело один раз и переводит ошибки вызова в коды 400/413:
    // битый JSON или слишком большое тело — до старта действия, а не 500 после.
    const guarded = async (request) => {
      try {
        await readBody(request)
      } catch (error) {
        if (error?.code === 'request/body-too-large') {
          return json({ ok: false, code: error.code, message: error.message }, 413)
        }
        if (error?.code === 'request/invalid-json') {
          return json({ ok: false, code: error.code, message: error.message, busy: false }, 400)
        }
        throw error
      }
      try {
        return await handler(request)
      } catch (error) {
        if (error?.status === 400 || error?.status === 409 || error?.status === 413) {
          return json({ ok: false, code: error.code ?? 'request/invalid', message: error.message }, error.status)
        }
        throw error
      }
    }
    try {
      ctx.effect(() => ctx.connection.fetch.register({
        path,
        methods,
        requestBody: 'buffered',
        fetch: guarded,
      }), `dsh-sync: ${label}`)
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

route('state', STATE_PATH, async () => {
    // Ответ — из общего снапшота: /sessions не собирает те же данные заново.
    const { value } = await stateSnapshot.get()
    if (value.stateError !== '') throw new Error(value.stateError)
    return json(value.state)
  })

  // Плашка стартовой сверки: читается очень часто (короткий GET), ничего
  // не меняет и не запускает синхронизацию. Все решения принимает host.
  route('startup', STARTUP_PATH, async () => json({ ok: true, ...readStartupState(dshHome()) }))
  // Компактный индикатор в доке композера: контекст и оценка цены шага.
  route('context', CONTEXT_PATH, async (request) => {
    const payload = await body(request)
    const usage = await contextUsageForSession(dshHome(), payload?.sessionId)
    return json(usage ?? { ok: false, sessionId: String(payload?.sessionId ?? ''), code: 'context/not-found' })
  })

  /** Настройки и снимок центра конфликтов для GET/ответа разрешения. */
  const conflictsView = async () => {
    const home = dshHome()
    let config
    try {
      config = await loadConfig(home)
    } catch {
      config = { projects: {} }
    }
    const inbox = await readConflicts(home)
    return { home, config, inbox, view: await withConflictTitles(conflictsSnapshot(inbox, config), home, config) }
  }

  // Центр конфликтов: постоянный inbox `dsh-sync/conflicts.json`. GET — только
  // чтение (открытые конфликты и счётчики), POST — явное разрешение конфликта.
  route('conflicts', CONFLICTS_PATH, async () => {
    try {
      const { view, inbox } = await conflictsView()
      return json({
        ok: true,
        readOnly: true,
        ...view,
        resolutions: [...CONFLICT_RESOLUTIONS],
        updatedAt: inbox.updatedAt,
      })
    } catch (error) {
      return json({
        ok: false,
        code: 'conflicts/read-failed',
        message: `Центр конфликтов не прочитан: ${error instanceof Error ? error.message : String(error)}`,
        open: 0,
        resolved: 0,
        total: 0,
        badgeIds: [],
        items: [],
      }, 500)
    }
  }, ['GET'])

  // POST /conflicts/resolve { id, projectId, resolution: 'local'|'remote'|'fork' }.
  // Действия идемпотентны: повторный вызов для закрытого конфликта возвращает
  // alreadyResolved. Неизвестный id/статус/разрешение — 400. Ошибка действия
  // (владелец, целостность, занятое зеркало) оставляет конфликт открытым.
  route('conflicts-resolve', CONFLICTS_RESOLVE_PATH, async (request) => {
    const home = dshHome()
    let config
    try {
      config = await loadConfig(home)
    } catch {
      config = { projects: {} }
    }
    let payload
    try {
      payload = await body(request)
    } catch {
      payload = {}
    }
    const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
    const projectId = typeof payload?.projectId === 'string' ? payload.projectId : ''
    const resolution = typeof payload?.resolution === 'string' ? payload.resolution.trim() : ''
    const inbox = await readConflicts(home)
    const validated = validateResolutionRequest(inbox, { id, projectId, resolution })
    if (validated.ok !== true) {
      return json({
        ok: false,
        code: validated.code,
        message: validated.message,
        ...conflictsSnapshot(inbox, config),
      }, 400)
    }
    const conflict = validated.item
    if (conflict.status === 'resolved') {
      return json({
        ok: true,
        alreadyResolved: true,
        id,
        projectId,
        resolution: conflict.resolution,
        changed: false,
        message: `Конфликт уже разрешён (${conflict.resolution}) — повтор не требуется.`,
        ...conflictsSnapshot(inbox, config),
      })
    }
    let action
    try {
      // Все три разрешения пишут (local — в зеркало, remote/fork — в локальный
      // стор) и идут под общим локом зеркала, как остальные операции.
      action = await withMirrorLock(home, `conflict-${resolution}`, () => (
        resolution === 'local'
          ? acceptLocalVersion({ home, config, projectId, sessionId: id })
          : resolution === 'remote'
            ? acceptRemoteVersion({ home, config, projectId, sessionId: id })
            : createForkFromRemote({ home, config, projectId, sessionId: id })
      ))
      if (action?.busy === true) {
        // Занятое зеркало — не ошибка: конфликт остаётся открытым, повторите.
        return json({
          ok: false,
          busy: true,
          code: MIRROR_BUSY_CODE,
          message: action.message,
          ...conflictsSnapshot(await readConflicts(home), config),
        }, 409)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof ConflictResolveError ? error.code : 'resolve-failed'
      // Конфликт не закрываем: пользователь увидит причину и сможет выбрать иначе.
      await noteConflictError(home, { id, projectId, message })
      return json({
        ok: false,
        code,
        message: `Конфликт не разрешён: ${message}`,
        ...conflictsSnapshot(await readConflicts(home), config),
      }, 400)
    }
    try {
      // Созданную копию сразу привязываем к тому же рабочему пространству
      // (иначе она появится в «Разгруппировано»), а title в кеше проекций
      // обновляем, чтобы список показал имя без открытия сессии.
      if (resolution === 'fork' && typeof action?.forkId === 'string' && action.forkId !== '') {
        const projectPath = config?.projects?.[projectId]?.path
        if (typeof projectPath === 'string' && projectPath !== '') {
          await attachSessions(ctx, projectPath, [action.forkId])
        }
      }
      await repairProjectionTitles(ctx, home)
    } catch {
      // вспомогательные шаги не отменяют разрешение конфликта
    }
    const note = resolution === 'remote'
      ? `принята версия из зеркала${typeof action?.backup === 'string' && action.backup !== '' ? ' (бэкап локальной копии сделан)' : ''}`
      : resolution === 'fork'
        ? `создана отдельная копия${typeof action?.forkId === 'string' && action.forkId !== '' ? `: ${action.forkId}` : ''}`
        : `локальная версия отправлена в зеркало${typeof action?.backup === 'string' && action.backup !== '' ? ' (бэкап старой зеркальной копии сделан)' : ''}`
    const marked = await markConflictResolved(home, { id, projectId, resolution, note })
    if (marked.ok !== true) {
      return json({ ok: false, code: marked.code, message: marked.message }, 400)
    }
    // Бейдж строки и состояние панели — по открытым конфликтам inbox.
    await syncConflictBadge(home, config)
    invalidateSessionStates()
    invalidateStateSnapshot()
    const after = await readConflicts(home)
    return json({
      ok: true,
      alreadyResolved: marked.alreadyResolved === true,
      id,
      projectId,
      resolution,
      changed: action?.changed === true,
      forkId: typeof action?.forkId === 'string' ? action.forkId : undefined,
      backup: typeof action?.backup === 'string' ? action.backup : '',
      message: `Конфликт разрешён: ${note}.`,
      ...conflictsSnapshot(after, config),
    })
  })

  // P2: метрики синхронизации — только чтение. Полная агрегация за 24 ч и 7 д
  // плюс компактная строка и сохранённый алерт; alerts.json здесь не пишется.
  route('metrics', METRICS_PATH, async () => {
    try {
      const home = dshHome()
      let config
      try {
        config = await loadConfig(home)
      } catch {
        config = undefined
      }
      const collected = await readMetrics(home)
      const alert = await readAlert(home)
      const compact = compactMetrics(collected, { config, alert })
      return json({
        ...collected,
        alert: compact.alert,
        pendingAlert: compact.pendingAlert,
        compact,
      })
    } catch (error) {
      return json({ ok: false, message: `Метрики не собраны: ${error instanceof Error ? error.message : String(error)}` }, 500)
    }
  }, ['GET'])

  // P2-GC: уборка старых бэкапов и карантина. Без confirm — только план
  // (ничего не меняет); с confirm:true — удаление после записи манифеста
  // dsh-sync/gc/gc-<stamp>.json. Сессии, зеркало и важные json не трогаются:
  // удаляются только каталоги-stamp старше gc.backupDays/gc.quarantineDays.
  route('gc', GC_PATH, async (request) => {
    try {
      const payload = await body(request)
      const home = dshHome()
      let config
      try {
        config = await loadConfig(home)
      } catch {
        config = undefined
      }
      const settings = gcSettings(config)
      const apply = payload?.confirm === true
      const result = apply
        ? await applyGc({ home, ...settings })
        : await planGc({ home, ...settings })
      if (apply) invalidateStateSnapshot()
      // Единый контракт ответов безвозвратного удаления для UI: GC трогает
      // только локальные старые бэкапы/карантин, ledger не меняет.
      const layers = {
        ledger: { status: 'skipped' },
        local: { status: apply ? 'done' : 'pending', count: Number(result.removed) || 0 },
        mirror: { status: 'skipped' },
        primary: { status: 'skipped' },
        secondary: { status: 'skipped' },
        attachments: { status: 'skipped' },
        history: { status: 'skipped' },
      }
      return json({
        ok: true,
        applied: apply,
        ...result,
        layers,
        overall: apply ? 'done' : 'planned',
        jobId: '',
        alreadyDeleted: apply ? (Number(result.removed) || 0) === 0 : false,
      })
    } catch (error) {
      return json({
        ok: false,
        applied: false,
        message: `Уборка старых бэкапов не выполнена: ${error instanceof Error ? error.message : String(error)}`,
      }, 500)
    }
  })

  // M4: онбординг нового устройства. Только чтение; GET — по кнопке «Проверить».
  // Ответ не содержит значений секретов: только «есть/нет» и сводки.
  route('onboarding', ONBOARDING_PATH, async () => {
    try {
      const report = await onboardingReport(ctx)
      return json({ ...report, generatedAt: new Date().toISOString() })
    } catch (error) {
      return json({ ok: false, message: `Онбординг не собран: ${error instanceof Error ? error.message : String(error)}` }, 500)
    }
  }, ['GET'])

  // Самопроверка версии: сравнивает закреплённый коммит с `main` в репозитории
  // и по явному нажатию просит менеджер плагинов переустановить пакет.
  const resolveUpdateToken = async () => {
    try {
      const credentials = ctx.get('credentials')
      const hit = await credentials?.resolve('GITHUB_TOKEN')
      return hit?.value
    } catch {
      return undefined
    }
  }

  void checkForUpdate(resolveUpdateToken)

  route('update', UPDATE_PATH, async () => json({ ok: true, ...updateState(), description: describeUpdate() }))

  route('update-apply', UPDATE_APPLY_PATH, async () => {
    const fresh = await checkForUpdate(resolveUpdateToken)
    const result = applyUpdate(ctx)
    return json({
      ok: result.started,
      code: result.started ? 'scheduled' : 'no-op',
      message: result.reason,
      // Установка идёт по проверенному коммиту (закреплённая спека), не по ветке.
      spec: result.spec ?? '',
      status: fresh.status,
      installed: fresh.installed,
      latest: fresh.latest,
      lastApply: updateState().lastApply,
    })
  })

  route('config', CONFIG_PATH, async (request) => {
    try {
      return json(await saveSettings(ctx, await body(request)))
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

// Фоновая полная сверка резерва. Задача живёт в Host после ответа маршрута;
// её состояние пишется в secondary-init-job.json. Если DSH перезапустился
// во время сверки, startup-хук ниже поднимет её заново — уже скачанное и
// `.part` подхватятся бэкендом.
let secondaryInitJobPromise = null

async function runSecondaryInitBackground({ home, config, secondary, dshVersion, auto = false }) {
const signature = secondarySignature(secondary)
const startedAt = new Date().toISOString()
await writeSecondaryInitJob(home, {
status: 'running',
backend: secondary.backend,
signature,
startedAt,
auto,
progress: null,
finishedAt: null,
code: null,
message: 'полная сверка резерва идёт',
})
let lastProgressWrite = 0
const job = (async () => {
let result
try {
result = await initializeSecondaryChannel({
home,
config,
secondary,
dshVersion,
onProgress: (progress) => {
const now = Date.now()
if (now - lastProgressWrite < 2_000) return
lastProgressWrite = now
void writeSecondaryInitJob(home, { progress, phase: progress?.phase })
},
})
} catch (error) {
result = {
ok: false,
initialized: false,
backend: secondary.backend,
code: 'secondary/failed',
message: `полная сверка резерва не удалась: ${error instanceof Error ? error.message : String(error)}`,
}
}
if (result?.initializing === true || result?.code === 'secondary/busy') return result
const status = result?.ok === true ? 'done' : result?.cancelled === true ? 'cancelled' : 'failed'
if (result?.ok === true) {
// Принятые из облака сессии привязываем к рабочим пространствам — так же,
// как после обычного приёма.
try {
const attached = await attachAllProjects(ctx, config)
if (attached > 0) result.attached = attached
} catch {
// привязка — вспомогательный шаг
}
try {
const queued = await applyWorkspacePending(ctx, config)
if (queued > 0) result.workspaceAttached = queued
} catch {
// привязка из зеркала — вспомогательный шаг
}
invalidateSessionStates()
}
await writeSecondaryInitJob(home, {
status,
backend: secondary.backend,
signature,
startedAt,
finishedAt: new Date().toISOString(),
auto,
code: result?.code,
message: result?.message,
progress: result?.progress ?? null,
})
return result
})()
secondaryInitJobPromise = job
void job.finally(() => {
if (secondaryInitJobPromise === job) secondaryInitJobPromise = null
})
return job
}

/** Запустить фоновую сверку и вернуть итог, если она успела завершиться. */
async function startSecondaryInitBackground({ home, config, secondary, dshVersion, auto = false }) {
if (secondaryInitJobPromise !== null) {
return {
ok: false,
initializing: true,
code: 'secondary/busy',
backend: secondary.backend,
message: 'полная сверка резерва уже идёт — дождитесь завершения или нажмите «Отменить»',
hint: 'Прогресс виден в карточке «Резервный канал».',
}
}
const job = runSecondaryInitBackground({ home, config, secondary, dshVersion, auto })
let timer
const timeout = new Promise((resolve) => {
timer = setTimeout(() => resolve({ pending: true }), 1_500)
timer.unref?.()
})
const outcome = await Promise.race([
job.then((result) => ({ pending: false, result }), (error) => ({ pending: false, result: { ok: false, code: 'secondary/failed', message: String(error) } })),
timeout,
])
if (timer !== undefined) clearTimeout(timer)
if (outcome.pending !== true) return outcome.result ?? { ok: false, code: 'secondary/failed', message: 'сверка завершилась без результата' }
return {
ok: true,
running: true,
code: 'secondary/starting',
backend: secondary.backend,
message: 'полная сверка резерва запущена в фоне — можно закрыть страницу; после перезапуска DSH она продолжится',
}
}

/** Продолжить прерванную полную сверку после запуска DSH. */
async function resumeSecondaryInitBackground() {
try {
const home = dshHome()
const job = await readSecondaryInitJob(home)
if (job?.status !== 'running') return
const config = await applySecret(ctx, await loadConfig(home))
const secondary = secondaryConfig(config)
if (secondary === undefined) {
await writeSecondaryInitJob(home, { status: 'stale', message: 'резервный канал выключен — фоновая сверка снята' })
return
}
const state = await readSecondaryState(home)
if (state?.initialized === true) {
await writeSecondaryInitJob(home, { status: 'done', finishedAt: new Date().toISOString() })
return
}
if (job.signature !== secondarySignature(secondary)) {
await writeSecondaryInitJob(home, { status: 'stale', message: 'настройки резерва изменились — фоновая сверка снята' })
return
}
if (secondaryInitJobPromise !== null) return
await startSecondaryInitBackground({
home,
config,
secondary,
dshVersion: await hostDshVersion(),
auto: true,
})
} catch {
// фоновое возобновление не должно ронять загрузку плагина
}
}

route('secondary-init', SECONDARY_INIT_PATH, async () => {
try {
const home = dshHome()
// Пароль WebDAV резерва хранится в сейфе профиля, а не в настройках:
// подставляем его перед созданием бэкенда.
const config = await applySecret(ctx, await loadConfig(home))
const secondary = secondaryConfig(config)
if (secondary === undefined) {
return json({
ok: false,
code: 'secondary/not-configured',
backend: 'none',
message: 'резервный канал не настроен',
})
}
const result = await startSecondaryInitBackground({
home,
config,
secondary,
dshVersion: await hostDshVersion(),
})
return json({ ...result, hint: typeof result.hint === 'string' && result.hint !== '' ? result.hint : reserveHint(result) })
} catch (error) {
const described = classifyReserveError(error, {})
const failed = {
ok: false,
code: described.code,
backend: 'unknown',
file: described.file,
message: `полная сверка резерва не удалась: ${described.message}`,
hint: described.hint,
}
return json(failed, 500)
}
})

  // Прогресс полной сверки резерва: GET — для полосы прогресса в карточке.
  // Во время работы отвечает из памяти процесса: основную синхронизацию не
  // ждёт и не блокирует.
  route('secondary-init-status', SECONDARY_INIT_STATUS_PATH, async () => {
    try {
      const home = dshHome()
      let config = { projects: {} }
      try {
        config = await loadConfig(home)
      } catch {
        // статус можно отдать и без настроек
      }
      const secondary = secondaryConfig(config)
      const status = await readSecondaryInitStatus({ home, secondary })
      return json({
        ...status,
        backend: status.backend ?? secondary?.backend ?? 'none',
        at: status.at ?? new Date().toISOString(),
      })
    } catch (error) {
      return json({
        ok: false,
        state: 'error',
        label: 'ошибка',
        running: false,
        progress: null,
        code: 'secondary/status-failed',
        message: `статус резерва не прочитан: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Обновите страницу и повторите; если не помогает — перезапустите DSH.',
      }, 500)
    }
  }, ['GET'])

  // Отмена полной сверки резерва: кнопка «Отменить» рядом с полосой прогресса.
  // Останавливает скачивание; уже скачанные файлы и `.part` остаются — следующий
  // запуск продолжит с места остановки.
  route('secondary-init-cancel', SECONDARY_INIT_CANCEL_PATH, async () => {
    const result = cancelSecondaryInit('кнопка «Отменить»')
    const snapshot = secondaryInitSnapshot()
    return json({
      ...result,
      running: snapshot.running === true,
      cancelRequested: snapshot.cancelRequested === true,
      progress: snapshot.progress,
    })
  })

  // «Сверить» резервного канала — лёгкая сверка (U3): PROPFIND корня и чтение
  // profile/manifest.json, без скачивания логов и блобов. Таймаут 10–30 с
  // задаёт бэкенд (`lightProbeTimeoutMs`, по умолчанию 20 с). Ничего не
  // принимает и не отправляет: только показывает расхождения и пишет статус.
  route('secondary-probe', SECONDARY_PROBE_PATH, async () => {
    try {
      const home = dshHome()
      // Логин/пароль резерва: пароль приложения лежит в сейфе профиля —
      // applySecret кладёт его в окружение, откуда его берёт WebDAV-бэкенд.
      const config = await applySecret(ctx, await loadConfig(home))
      const secondary = secondaryConfig(config)
      if (secondary === undefined) {
        const notConfigured = {
          ok: false,
          code: 'secondary/not-configured',
          backend: 'none',
          skipped: false,
          local: { count: 0, ids: [] },
          cloud: { count: 0, ids: [] },
          onlyLocal: 0,
          onlyCloud: 0,
          differ: 0,
          message: 'резервный канал не настроен',
          at: new Date().toISOString(),
        }
        return json({ ...notConfigured, hint: reserveHint(notConfigured) })
      }
      const result = await probeSecondaryChannel({ home, config, secondary })
      const compare = {
        ok: result?.ok === true,
        code: result?.code ?? 'reserve/ok',
        backend: result?.backend ?? secondary.backend,
        skipped: result?.skipped === true,
        local: {
          count: Number(result?.local?.count ?? 0),
          ids: Array.isArray(result?.local?.ids) ? result.local.ids : [],
        },
        cloud: {
          count: Number(result?.cloud?.count ?? 0),
          ids: Array.isArray(result?.cloud?.ids) ? result.cloud.ids : [],
        },
        onlyLocal: Number(result?.onlyLocal ?? 0),
        onlyCloud: Number(result?.onlyCloud ?? 0),
        differ: Number(result?.differ ?? 0),
        timeoutMs: Number(result?.timeoutMs ?? 0),
        durationMs: Number(result?.durationMs ?? 0),
        manifest: result?.manifest,
        message: typeof result?.message === 'string' ? result.message : '',
        at: new Date().toISOString(),
      }
      compare.hint = reserveHint(compare)
      return json(compare)
    } catch (error) {
      const failed = {
        ok: false,
        code: 'secondary/probe-failed',
        message: `лёгкая сверка резерва не удалась: ${error instanceof Error ? error.message : String(error)}`,
        local: { count: 0, ids: [] },
        cloud: { count: 0, ids: [] },
        onlyLocal: 0,
        onlyCloud: 0,
        differ: 0,
      }
      return json({ ...failed, hint: reserveHint(failed) }, 500)
    }
  })

  route('run', RUN_PATH, async (request) => {
    const payload = await body(request)
    // Неизвестный action — ошибка вызова (400): раньше он молча превращался в
    // `sync`, и опечатка в панели/скрипте запускала полный обмен.
    const allowed = ['sync', 'pull', 'push']
    if (payload.action !== undefined && !allowed.includes(payload.action)) {
      return json({
        ok: false,
        busy: false,
        code: 'request/invalid',
        action: typeof payload.action === 'string' ? payload.action : '',
        message: `неизвестное действие синхронизации: ${String(payload.action)} (допустимо: sync, pull, push); ничего не запущено`,
      }, 400)
    }
    const action = allowed.includes(payload.action) ? payload.action : 'sync'
    try {
      return json(await runSync(ctx, action, { confirmPrune: payload.confirmPrune === true }))
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Отменить» во время ручного обмена: завершаем уже запущенный дочерний
  // процесс синхронизации, а не только ожидание ответа в браузере.
  route('run-cancel', CANCEL_PATH, async (request) => {
    let payload = {}
    try { payload = await body(request) } catch { /* тело необязательно */ }
    const result = cancelActiveRuns(typeof payload.reason === 'string' ? payload.reason : 'кнопка «Отменить»')
    return json({
      ok: true,
      cancelled: result.cancelled,
      killed: result.killed,
      count: result.count,
      message: result.cancelled ? 'Синхронизация отменена' : 'Активной синхронизации нет',
    })
  })

  // «Проверить»: план обмена, только чтение. Ничего не удаляет, не пишет и не
  // трогает журнал — интерфейс показывает корзины и подпись «ничего не изменено».
  route('plan', PLAN_PATH, async () => {
    try {
      return json(await runPlan(ctx))
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Применить удаления (N)»: единственный путь удаления из зеркала.
  // Без confirm:true маршрут возвращает 409 и просит подтверждение.
  route('prune', PRUNE_PATH, async (request) => {
    try {
      const payload = await body(request)
      const result = await runPrune(ctx, payload)
      const status = result?.busy === true
        ? 409
        : ['confirm-required', 'delete/local-only-disabled', 'delete/session-locked', 'delete/plan-invalid', 'ledger/corrupt', 'restore/removed'].includes(result?.code)
          ? 409
          : result?.ok === false ? 500 : 200
      return json(result, status)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Забрать всё» и «Восстановить из архива» из панели. Экспорт пишет ZIP
  // только в новый файл; восстановление всегда идёт в текущий dshHome и
  // сначала выполняется как dry-run. Для записи нужен явный apply:true;
  // существующие файлы не перезаписываются.
  const cleanArchivePath = (value) => {
    let raw = typeof value === 'string' ? value.trim() : ''
    if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
      raw = raw.slice(1, -1).trim()
    }
    if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(homedir(), raw.slice(1))
    return raw
  }
  route('archive-export', ARCHIVE_EXPORT_PATH, async (request) => {
    const payload = await body(request)
    const outPath = cleanArchivePath(payload?.outPath)
    const passphrase = typeof payload?.passphrase === 'string' ? payload.passphrase : ''
    try {
      let target = outPath
      if (target === '') {
        // Своё имя с секундами и суффиксом: два экспорта подряд не перезапишут
        // друг друга, даже если API по умолчанию выбрал бы то же имя.
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
        const dir = join(dshHome(), 'dsh-sync', 'exports')
        const ext = passphrase !== '' ? '.zip.enc' : '.zip'
        target = join(dir, `dsh-sessions-export-${stamp}${ext}`)
        for (let n = 2; existsSync(target); n += 1) target = join(dir, `dsh-sessions-export-${stamp}-${n}${ext}`)
      }
      if (existsSync(target)) {
        return json({ ok: false, code: 'archive/exists', message: 'Файл уже существует. Укажите другое имя, чтобы не перезаписать его.' }, 409)
      }
      const result = await exportSessionArchive({ home: dshHome(), outPath: target, passphrase })
      return json({
        ok: true,
        path: result.path,
        encrypted: result.encrypted === true,
        archiveBytes: result.archiveBytes,
        files: result.files,
        sessions: result.sessions,
        attachments: result.attachments,
        attachmentMissing: result.attachmentMissing,
        workspaceIncluded: result.workspaceIncluded,
        createdAt: result.manifest?.createdAt ?? '',
        pluginVersion: result.manifest?.pluginVersion ?? '',
      })
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 400)
    }
  })
  route('archive-import', ARCHIVE_IMPORT_PATH, async (request) => {
    const payload = await body(request)
    const archivePath = cleanArchivePath(payload?.archivePath)
    if (archivePath === '') return json({ ok: false, message: 'Укажите путь к архиву.' }, 400)
    if (!existsSync(archivePath)) return json({ ok: false, message: 'Архив не найден по указанному пути.' }, 400)
    const apply = payload?.apply === true
    const passphrase = typeof payload?.passphrase === 'string' ? payload.passphrase : ''
    try {
      const result = await importSessionArchive({ archivePath, targetHome: dshHome(), apply, overwrite: false, passphrase })
      const manifest = result.manifest && typeof result.manifest === 'object'
        ? {
            createdAt: result.manifest.createdAt ?? '',
            pluginVersion: result.manifest.pluginVersion ?? '',
            attachments: result.manifest.attachments ?? '',
            counts: result.manifest.counts ?? null,
            workspaceIncluded: result.manifest.workspaceIncluded === true,
            missingAttachments: Array.isArray(result.manifest.missingAttachments) ? result.manifest.missingAttachments.length : 0,
          }
        : null
      return json({
        ok: result.ok === true,
        applied: result.applied === true,
        dryRun: result.dryRun === true,
        encrypted: result.encrypted === true,
        code: typeof result.code === 'string' ? result.code : '',
        message: result.message ?? '',
        problems: Array.isArray(result.problems) ? result.problems.slice(0, 10) : [],
        manifest,
        plannedWrites: Array.isArray(result.plannedWrites) ? result.plannedWrites.length : 0,
        skippedExisting: Array.isArray(result.skippedExisting) ? result.skippedExisting.length : 0,
        written: Array.isArray(result.written) ? result.written.length : 0,
        workspaceSkipped: result.workspaceSkipped === true,
        workspaceAlternate: typeof result.workspaceAlternate === 'string' ? result.workspaceAlternate : '',
      })
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 400)
    }
  })

  route('create-repo', CREATE_REPO_PATH, async () => {
    try {
      return json(await createRepository(ctx))
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  route('diagnostics', DIAG_PATH, async () => {
    try {
      const probe = await runCapture('git', ['--version'])
      const gitVersion = probe.code === 0 ? probe.stdout.trim().replace(/^git version\s*/, '') : 'не найден'
      const report = await collectDiagnostics(dshHome(), { gitVersion })
      return json({ ok: true, report })
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  route('sessions', SESSIONS_PATH, async () => {
    try {
      // Тот же снапшот, что у /state: один расчёт на оба ответа.
      const { value } = await stateSnapshot.get()
      if (value.sessionsError !== '') throw new Error(value.sessionsError)
      return json(value.sessions)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // P1-4: «Убрать пустые сейчас». Без confirm отвечает планом и
  // `confirmRequired` — кнопка в панели сначала спрашивает, потом повторяет с
  // подтверждением. Только пустые, не защищённые и не привязанные сессии.
  route('blank-quarantine', BLANK_QUARANTINE_PATH, async (request) => {
    try {
      const payload = await body(request)
      const result = await runBlankQuarantine(ctx, {
        confirm: payload.confirm === true,
        dryRun: payload.dryRun === true,
        manual: payload.manual === true,
        ...(payload.hours !== undefined ? { hours: payload.hours } : {}),
      })
      return json(result, result?.ok === false ? 500 : 200)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Удалённые»: список надгробий зеркала — что, когда, кем и почему удалено,
  // сколько дней осталось до конца 30-дневного карантина.
  route('tombstones', TOMBSTONES_PATH, async () => {
    // Модель «Удалённых» и восстановления отменена: удаление безвозвратно.
    return json({
      ok: false,
      code: 'restore/removed',
      message: 'список «Удалённые» и восстановление удалены: сессии удаляются безвозвратно',
    }, 410)
    /* istanbul ignore next */
    try {
      const home = dshHome()
      const config = await loadConfig(home)
      const sessions = await listTombstones({
        home,
        repoDir: config.repoDir,
        projects: config.projects ?? {},
      })
      // H2: «Удалённые» тоже показывают название, а не только id.
      for (const row of sessions) {
        const resolved = await resolveTombstoneTitle({
          sessionId: row.id,
          title: row.title,
          repoDir: config.repoDir,
          projectId: row.projectId,
          home,
          projectPath: config.projects?.[row.projectId]?.path,
        })
        row.title = resolved.title
        row.rawTitle = resolved.rawTitle
        row.shortId = resolved.shortId
        row.titleSource = resolved.titleSource
      }
      // Группа удалённых: у родителя видно, сколько субагентов ушло вместе с
      // ним, у ребёнка — к какому родителю он относится. Восстановление
      // группы — одной кнопкой (маршрут restore принимает любой id группы).
      const byId = new Map(sessions.map(row => [normalizeSessionId(row.id), row]))
      const childrenOf = new Map()
      const rootOfDeleted = (row) => {
        let current = row
        const seen = new Set([normalizeSessionId(row.id)])
        for (let depth = 0; depth < 32; depth++) {
          const parentKey = typeof current?.parent === 'string' ? normalizeSessionId(current.parent) : ''
          if (parentKey === '' || seen.has(parentKey) || !byId.has(parentKey)) break
          seen.add(parentKey)
          current = byId.get(parentKey)
        }
        return current ?? row
      }
      for (const row of sessions) {
        const parentKey = typeof row.parent === 'string' ? normalizeSessionId(row.parent) : ''
        if (parentKey === '' || !byId.has(parentKey)) continue
        if (!childrenOf.has(parentKey)) childrenOf.set(parentKey, [])
        childrenOf.get(parentKey).push(row.id)
      }
      for (const row of sessions) {
        const key = normalizeSessionId(row.id)
        const children = childrenOf.get(key) ?? []
        const root = rootOfDeleted(row)
        row.parentSession = typeof row.parent === 'string' ? row.parent : ''
        row.groupId = root?.id ?? row.id
        row.groupRootTitle = root?.title ?? ''
        row.children = children
        row.childrenCount = children.length
        row.orphan = row.parentSession !== '' && !byId.has(normalizeSessionId(row.parentSession))
      }
      // Размер группы одинаков у всех её участников: корень + все потомки.
      const groupSizeByRoot = new Map()
      for (const row of sessions) {
        const groupId = row.groupId
        if (groupSizeByRoot.has(groupId)) continue
        const size = 1 + (childrenOf.get(normalizeSessionId(groupId)) ?? [])
          .reduce((total, childId) => total + 1 + (childrenOf.get(normalizeSessionId(childId)) ?? []).length, 0)
        groupSizeByRoot.set(groupId, size)
      }
      for (const row of sessions) row.groupSize = groupSizeByRoot.get(row.groupId) ?? 1
      return json({
        ok: true,
        quarantineDays: QUARANTINE_DAYS,
        count: sessions.length,
        sessions,
      })
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Найти дубли»: группы копий одной сессии (локально + зеркало + карантин).
  // Только чтение — как и «Проверить», ничего не меняет и в журнал не пишет.
  route('duplicates', DUPLICATES_PATH, async (request) => {
    try {
      const payload = await body(request)
      return json(await runDuplicatesScan(ctx, payload))
    } catch (error) {
      return json({ ok: false, action: 'duplicates', message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Убрать дубли в карантин»: без confirm:true маршрут отвечает 409.
  route('duplicates-quarantine', DUPLICATES_QUARANTINE_PATH, async (request) => {
    try {
      const result = await runDuplicatesQuarantine(ctx, await body(request))
      return json(result.body, result.status)
    } catch (error) {
      return json({ ok: false, action: 'duplicates', message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // Восстановление: снять надгробие (пометить restored), вернуть карантинную
  // копию зеркала и локальную копию из архива, затем закоммитить зеркало.
  route('restore', RESTORE_PATH, async (request) => {
    return json({
      ok: false,
      code: 'restore/removed',
      message: 'восстановление удалённых сессий недоступно: удаление безвозвратно',
    }, 410)
    /* istanbul ignore next */
    try {
      const result = await restoreSessions(ctx, await body(request))
      return json(result.body, result.status)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // Задача 48: «удалить навсегда». Без confirm:true — только план; с ним —
  // удаление из зеркала (рабочая копия и все `_deleted`), резерва, карантинов,
  // бэкапов и вложений. При занятом зеркале — 409 busy, ничего не удалено.
  route('delete-everywhere', DELETE_EVERYWHERE_PATH, async (request) => {
    try {
      const result = await runDeleteEverywhereAction(ctx, await body(request))
      return json(result.body, result.status)
    } catch (error) {
      return json({ ok: false, action: 'delete-everywhere', message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // Задача 48 (D6): чистка резерва — каталоги, которых нет в зеркале или
  // которые в зеркале уже удалены. Без confirm:true — план с байтами.
  route('secondary-prune', SECONDARY_PRUNE_PATH, async (request) => {
    try {
      const result = await runSecondaryPruneAction(ctx, await body(request))
      return json(result.body, result.status)
    } catch (error) {
      return json({ ok: false, action: 'secondary-prune', message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // Режим «локальная / облачная»: одна сессия или группа (массово).
  // payload.workspaceId — умолчание рабочего пространства для новых сессий.
  // «Локальная» = локальная навсегда: объявление в зеркале, карантин копии,
  // метка made-local. «Облачная» снимает объявление и возвращает режим cloud.
  route('session-mode', SESSION_MODE_PATH, async (request) => {
    let requestPayload = {}
    try {
      const payload = await body(request)
      requestPayload = payload
      const answer = await switchSessionMode(ctx, payload)
      // Занятое зеркало — единый код 409 busy (как у остальных писателей).
      return json(answer, answer?.busy === true ? 409 : 200)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // H6: смена режима не теряется — повторим из очереди.
      const ids = normalizeIdList(requestPayload?.ids !== undefined ? requestPayload.ids : requestPayload?.id)
      await queueFailedOperation(dshHome(), {
        type: 'mode',
        payload: {
          ids,
          mode: requestPayload?.mode === MODE_LOCAL ? MODE_LOCAL : 'cloud',
          declare: requestPayload?.mode === MODE_LOCAL,
        },
        error: message,
      })
      return json({ ok: false, message, queued: true }, 500)
    }
  })

  // M6: правила сессий. GET — сводка хранилища и разбор по сессиям (только
  // чтение; копия из зеркала профиля вливается как при приёме). POST —
  // создать/изменить правило пресетом или полями; {clear:true} — снять правило.
  route('session-rules', SESSION_RULES_PATH, async (request) => {
    try {
      const method = String(request?.method ?? 'POST').toUpperCase()
      if (method === 'GET') return json(await sessionRulesReport(ctx))
      const result = await saveSessionRulesAction(ctx, await body(request))
      return json(result, result.ok === false ? 400 : 200)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, message: `Правила сессий не сохранены: ${message}` }, 500)
    }
  }, ['GET', 'POST'])

  // P1-2C: «Назначить владельцев» — без confirm маршрут возвращает план
  // (назначено 0), с confirm:true миграция пишет правила и копию в зеркало.
  // Импортированные с другой машины сессии не трогаются.
  route('rules-owners', OWNER_RULES_PATH, async (request) => {
    try {
      return json(await ownerRulesAction(ctx, await body(request)))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, message: `Назначение владельцев не выполнено: ${message}` }, 500)
    }
  }, ['GET', 'POST'])

  // «Проверить правила»: только чтение — кто защищён от чистки, кого не
  // пропустит push (только владелец), кто перерос maxMb, откуда правило
  // (session/parent/match) и какие конфликты нашлись при слиянии с профилем.
  route('session-rules-verify', SESSION_RULES_VERIFY_PATH, async () => {
    try {
      return json(await verifySessionRules(ctx))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, message: `Проверка правил не удалась: ${message}` }, 500)
    }
  }, ['GET'])

  // «Убрать облачные копии локальных сессий»: миграция режима «локальная
  // навсегда». Без confirm:true — 409 и список найденного, с confirm — карантин.
  route('local-only-migration', LOCAL_ONLY_MIGRATION_PATH, async (request) => {
    try {
      const result = await runLocalOnlyMigration(ctx, await body(request))
      return json(result.body, result.status)
    } catch (error) {
      return json({ ok: false, action: 'local-only-migration', message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // «Удалить копию из облака»: только у локальной сессии, только зеркальная
  // копия, локальный лог цел. Без confirm:true маршрут показывает, что найдено,
  // и просит подтверждение (окно-подтверждение в панели — клиентская часть).
  route('session-cloud-copy', SESSION_CLOUD_COPY_PATH, async (request) => {
    try {
      const result = await deleteCloudCopyAction(ctx, await body(request))
      return json(result.body, result.status)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  route('profile', PROFILE_PATH, async (request) => {
    try {
      const payload = await body(request)
      const action = typeof payload.action === 'string' ? payload.action : 'status'
      const home = dshHome()
      if (action === 'attach') {
        // «Привязать»: добираем сессии, которых нет ни в одном пространстве.
        const config = await loadConfig(home)
        const attachedTotal = await attachAllProjects(ctx, config)
        const queued = await applyWorkspacePending(ctx, config)
        invalidateSessionStates()
        return json({ ok: true, attached: attachedTotal, queued })
      }
      if (action === 'attach-workspace') {
        const config = await loadConfig(home)
        const projectId = typeof payload.projectId === 'string' ? payload.projectId : ''
        const requested = typeof payload.path === 'string' ? payload.path : ''
        // Запись из зеркала может ссылаться на проект, путь которого здесь
        // другой: привязываем к локальному пути проекта, а не к пути из зеркала.
        const configured = projectId !== '' ? config.projects?.[projectId]?.path : undefined
        const path = typeof configured === 'string' && configured !== '' ? configured : requested
        const ids = Array.isArray(payload.sessionIds) ? payload.sessionIds.filter(id => typeof id === 'string') : []
        if (path === '' || ids.length === 0) return json({ ok: false, message: 'нужен путь и список сессий' }, 400)
        const attached = await attachSessions(ctx, path, ids)
        await applyWorkspacePending(ctx, config)
        invalidateSessionStates()
        return json({ ok: true, attached })
      }
      if (action === 'apply-pending') {
        const queued = await applyWorkspacePending(ctx, await loadConfig(home))
        return json({ ok: true, queued })
      }
      if (action === 'journal') {
        const config = await loadConfig(home)
        const journal = await readJournal(config.repoDir)
        return json({ ok: true, entries: journal.entries.slice(-50) })
      }
      if (action === 'plan') {
        // Перестроить план приёма вручную (например, после обновления зеркала
        // другим устройством) — локальные файлы не меняются.
        const config = await loadConfig(home)
        const { createNeutralizer } = await import('./lib/neutralize.mjs')
        const neutralizer = createNeutralizer({ home: homedir(), dshHome: home })
        return json(await refreshProfilePlan({ home, config, neutralizer }))
      }
      if (action === 'auto-apply') {
        // Ручной режим по умолчанию; авто-применение — только явным включением.
        const config = await loadConfig(home)
        config.profile = { ...(config.profile ?? { enabled: true }), enabled: true, autoApply: payload.enabled === true }
        await saveConfig(home, config)
        return json({ ok: true, autoApply: config.profile.autoApply === true })
      }
      return json(await profileStatus(ctx))
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // Применение плана профиля: «сначала показать, потом применить».
  // action=apply — применить отложенный план, discard — отменить, plan — перестроить.
  route('profile-apply', PROFILE_APPLY_PATH, async (request) => {
    try {
      const payload = await body(request)
      const action = typeof payload.action === 'string' ? payload.action : 'apply'
      const home = dshHome()
      if (action === 'discard') {
        return json(await discardProfilePlan(home))
      }
      const config = await loadConfig(home)
      const { createNeutralizer } = await import('./lib/neutralize.mjs')
      const neutralizer = createNeutralizer({ home: homedir(), dshHome: home })
      if (action === 'plan') {
        return json(await refreshProfilePlan({ home, config, neutralizer }))
      }
      // Применение профиля пишет локальные файлы по данным зеркала: под общим
      // локом, чтобы не пересечься с приёмом/отправкой в child-процессе.
      const appliedProfile = await mirrorWrite('profile', () => applyPendingProfile({ home, config, neutralizer }))
      if (appliedProfile?.busy === true) {
        return json(mirrorBusyBody(appliedProfile, { action: 'profile-apply' }), 409)
      }
      const result = appliedProfile
      if (result.ok === true && (result.applied ?? 0) > 0) {
        pushNotice('sync', `Профиль обновлён: применено файлов ${result.applied}`)
        invalidateSessionStates()
      }
      // Защита задач планировщика: если применение профиля теряло активные
      // задачи, они восстановлены из снимка — молчать об этом нельзя.
      const protection = result?.scheduleProtection
      if (result.ok === true && (protection?.lostActive ?? 0) > 0) {
        pushNotice('sync', `Задачи планировщика: восстановлено ${protection.restored ?? 0} из ${protection.lostActive} потерянных активных`)
      }
      return json(result)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  // Браузерные настройки (dsh-polish.enabled): localStorage не виден host-части,
  // поэтому клиент приносит значения сам и забирает очередь после приёма.
  // Состав панели (panelVisibility) — свойство устройства: host его не хранит
  // и в журнал синхронизации пишет, что состав панели не синхронизируется.
  route('browser-settings', BROWSER_SETTINGS_PATH, async (request) => {
    try {
      const payload = await body(request)
      const home = dshHome()
      if (payload.applied === true) {
        await clearPendingBrowserSettings(home)
        return json({ ok: true, applied: true })
      }
      if (payload.current !== undefined) {
        const written = await writeBrowserSettings(home, payload.current)
        if (written.removed.length > 0) void appendLog('browser-settings', true, PANEL_LOCAL_ONLY_NOTICE)
      }
      const pending = await readPendingBrowserSettings(home)
      if (pending.ignored.length > 0) void appendLog('browser-settings', true, PANEL_LOCAL_ONLY_NOTICE)
      return json({
        ok: true,
        stored: payload.current !== undefined,
        pending: { at: pending.at, settings: pending.settings },
        ...(pending.ignored.length > 0 ? { warning: PANEL_LOCAL_ONLY_NOTICE } : {}),
      })
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  route('yandex-check', YANDEX_CHECK_PATH, async (request) => {
    try {
      const payload = await body(request)
      // Секреты из хранилища: проверка доступа должна работать и тогда, когда
      // пароль/токен сохранены в сейфе, а в форме пустые поля.
      const config = await applySecret(ctx, await loadConfig(dshHome()))
      const token = typeof payload.yandexToken === 'string' && payload.yandexToken.trim() !== ''
        ? payload.yandexToken.trim()
        : config.yandexToken
      const backend = payload.backend === 'webdav' ? 'webdav' : 'yandex'
      const result = backend === 'webdav'
        ? await probeWebdav({
            repoDir: config.repoDir,
            webdavLogin: typeof payload.webdavLogin === 'string' && payload.webdavLogin.trim() !== '' ? payload.webdavLogin.trim() : config.webdavLogin,
            webdavPassword: typeof payload.webdavPassword === 'string' && payload.webdavPassword.trim() !== '' ? payload.webdavPassword.trim() : config.webdavPassword,
            webdavPath: typeof payload.webdavPath === 'string' && payload.webdavPath.trim() !== '' ? payload.webdavPath.trim() : config.webdavPath,
          })
        : await probeYandex({
        backend: 'yandex',
        repoDir: config.repoDir,
        yandexToken: token,
        yandexPath: typeof payload.yandexPath === 'string' && payload.yandexPath.trim() !== '' ? payload.yandexPath.trim() : config.yandexPath,
      })
      return json(result)
    } catch (error) {
      return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500)
    }
  })

  route('ack-update', ACK_UPDATE_PATH, async () => {
    await clearPendingUpdate()
    return json({ ok: true })
  })

  route('notifications', NOTIFICATIONS_PATH, async (request) => {
    const payload = await body(request)
    const since = Number(payload?.since ?? 0)
    return json({ ok: true, items: notices.filter(item => item.id > since), cursor: noticeSeq })
  })

  const tool = (definition) => {
    try {
      ctx.tools.register(definition)
    } catch (error) {
      failures.push(`tool ${definition.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  tool({
    name: 'sync_status',
    description: 'Показать состояние синхронизации сессий DSH: окружение, настройки, счётчики и последний запуск. Вызывайте перед любой операцией синхронизации.',
    parameters: { type: 'object', properties: {} },
    output: TEXT_OUTPUT,
    async execute() {
      const state = await readState(ctx)
      const lines = []
      lines.push(`устройство: ${state.deviceId ?? '?'}`)
      lines.push(`репозиторий: ${state.config?.remote || 'не задан'}`)
      lines.push(`проект: ${state.config?.projectId || '?'} → ${state.config?.projectPath || '?'}`)
      lines.push(`режим: ${state.mode === 'external' ? `через внешний плагин ${state.external.name}` : 'встроенный движок'}`)
      if (state.external?.found && !state.external.callable) {
        lines.push(`внимание: установлен ${state.external.name}, но без программного интерфейса — активен встроенный движок`)
      }
      for (const check of state.checks) {
        lines.push(`${check.ok ? 'OK' : 'НЕТ'} ${check.title}: ${check.detail}`)
      }
      if (state.status) {
        lines.push(`сессий локально: ${state.status.local}, в зеркале: ${state.status.mirror}`)
      }
      if (state.modes) {
        lines.push(`режимы сессий: локальных ${state.modes.local}, облачных ${state.modes.cloud}`)
      }
      if (state.profile?.profile !== undefined) {
        const profile = state.profile.profile
        lines.push(`профиль: ${profile.available ? profile.profileDir : 'каталог профиля не найден'}`)
        if (profile.available) {
          lines.push(`  патч: ${(profile.patch?.entries ?? []).join(', ') || 'нет безопасных записей'}; плагинов: ${profile.bundles?.count ?? 0}; конфликтов: ${profile.conflictCount ?? 0}`)
          lines.push(`  доп. данные: расходов ${profile.extras?.expenses ?? 0}, задач ${profile.extras?.schedule ?? 0}, «Входящие»: настроек ${profile.extras?.inbox ?? 0}, файлов плагинов ${profile.extras?.files ?? 0}`)
          lines.push(`  применение профиля: ${profile.autoApply ? 'авто без конфликтов' : 'вручную (кнопка «Применить»)'}; ${profile.plan?.present ? `план ждёт применения: ${profile.plan.files} файлов` : 'плана нет'}`)
          if (profile.lastApply?.present && profile.lastApply.scheduleProtection !== undefined) {
            const scheduleLine = formatScheduleProtection(profile.lastApply.scheduleProtection)
            if (scheduleLine !== '') lines.push(`  ${scheduleLine}`)
          }
        }
      }
      if (state.workspace?.hints?.length > 0) {
        lines.push(`не привязано рабочих пространств: ${state.workspace.hints.length}`)
      }
      if (state.lastRun) {
        lines.push(`последний запуск: ${state.lastRun.at} — ${state.lastRun.ok ? 'успешно' : 'ошибка'}: ${state.lastRun.message}`)
        const skippedLocal = Number(state.lastRun.skippedLocal ?? 0) || 0
        if (skippedLocal > 0) {
          lines.push(`  локальных сессий пропущено: ${skippedLocal}${(state.lastRun.localMirrorProtected ?? 0) > 0 ? ` (копий в зеркале защищено: ${state.lastRun.localMirrorProtected})` : ''}`)
        }
        // D2: импорт-дубли — копии не создавались, причина `duplicate`.
        const duplicatesSkipped = Number(state.lastRun.duplicatesSkipped ?? 0) || 0
        if (duplicatesSkipped > 0) {
          lines.push(`  копий-дублей при импорте пропущено: ${duplicatesSkipped}`)
        }
        // Отложенные удаления: push их не выполняет, нужно отдельное
        // подтверждённое действие «Применить удаления».
        const pendingDeletions = Number(state.lastRun.skippedDeletions?.removed ?? 0) || 0
        if (pendingDeletions > 0) {
          lines.push(`  удалений: ${pendingDeletions} (ждёт подтверждения)`)
        }
        const plan = state.lastRun.plan
        if (plan?.counts !== undefined) {
          lines.push(`  план: только локально ${plan.counts.onlyLocal ?? 0}, только в зеркале ${plan.counts.onlyCloud ?? 0}, локально новее ${plan.counts.localAhead ?? 0}, в зеркале новее ${plan.counts.cloudAhead ?? 0}, конфликтов ${plan.counts.conflicts ?? 0}, дублей ${plan.counts.duplicates ?? 0}, удалений ${plan.deletions ?? 0}`)
        }
      }
      if (state.metrics?.line) {
        lines.push(`метрики: ${state.metrics.line}`)
        const alert = state.metrics.alert ?? state.metrics.pendingAlert
        if (alert) lines.push(`ВНИМАНИЕ: ${alert.message}${alert.hint ? ` — ${alert.hint}` : ''}`)
      }
      if (state.gc && state.gc.candidates > 0) {
        lines.push(`уборка бэкапов/карантина: к удалению ${state.gc.candidates} (${(Number(state.gc.bytes || 0) / (1024 * 1024)).toFixed(1)} МБ), старше ${state.gc.backupDays} дн.; dsh-sync gc --apply`)
      }
      if (state.automation) {
        const auto = state.automation
        lines.push(`автосинхронизация: ${auto.enabled ? 'вкл' : 'выкл'}${auto.running ? ' (выполняется)' : ''}`)
        lines.push(`  приём: ${auto.lastPullAt ?? 'ещё не было'}, отправка: ${auto.lastPushAt ?? 'ещё не было'}${auto.lastError ? `, ошибка: ${auto.lastError}` : ''}`)
      }
      return lines.join('\n')
    },
  })

  tool({
    name: 'sync_run',
    description: 'Синхронизировать сессии DSH с зеркалом: принять удалённые изменения и отправить локальные. Требует настроенного плагина dsh-sync.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['sync', 'pull', 'push'],
          description: 'sync — принять и отправить (по умолчанию), pull — только принять, push — только отправить.',
        },
      },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const action = ['sync', 'pull', 'push'].includes(args?.action) ? args.action : 'sync'
      const record = await runSync(ctx, action)
      return `${record.ok ? 'OK' : 'ОШИБКА'}: ${record.message}`
    },
  })

startAutomation(ctx)
startUpdateWatch(ctx)
setTimeout(() => { void resumeSecondaryInitBackground() }, 2_000).unref?.()
void writeStatus({ applied: true, pid: process.pid, failures })
}

/** Записать отметку о загрузке host-части: помогает диагностировать «404». */
async function writeStatus(patch) {
  try {
    const dir = join(dshHome(), 'dsh-sync')
    await mkdir(dir, { recursive: true })
    const file = join(dir, PLUGIN_STATUS_FILE)
    let current = {}
    try {
      current = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      current = {}
    }
    await writeFile(file, `${JSON.stringify({ ...current, ...patch, at: new Date().toISOString() }, null, 2)}\n`, 'utf8')
  } catch {
    // диагностика не должна мешать загрузке
  }
}

//

// Отметка о загрузке модуля: по ней видно, дошло ли дело до host-части вообще.
void writeStatus({ imported: true })
