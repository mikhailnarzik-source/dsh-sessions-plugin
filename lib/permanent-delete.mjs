/**
 * Единый движок безвозвратного удаления сессий DSH.
 *
 * Используется панелью/CLI (`delete-everywhere`), плагином DSH delete и
 * авто-очисткой. Порядок один для всех входов:
 *
 *   1. preflight: нормализация id, лимит, только свои проверенные потомки,
 *      запрет local-only, проверка session.lock;
 *   2. пересчёт плана (или проверка planId/TTL), intent-запись job;
 *   3. append ledger (fsync) — при ошибке НИЧЕГО не удаляется;
 *   4. локальные копии (лог, кэши, pins/workspace, старые карантины);
 *   5. зеркало: точечно удалить каталоги и служебные tombstone-артефакты,
 *      дописать свой ledger, orphan-коммит + force-with-lease;
 *   6. primary remote (git push / облачный commit), затем secondary;
 *   7. вложения без живых ссылок (fail-closed: неясная ссылка → объект остаётся);
 *   8. история git (snapshot уже без родителей + gc локального зеркала);
 *   9. verify sweep и фиксация job done/partial.
 *
 * Слои: ledger, local, mirror, primary, secondary, attachments, history.
 * `ok:true` — только если все обязательные слои done. Иначе overall='partial'
 * и durable job + outbox-повтор тем же вызовом.
 */
import { randomUUID, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  DELETE_EVERYWHERE_ACTION,
  GIT_HISTORY_WARNING,
  appendDeleteJournal,
  attachmentBrief,
  cleanupEmptyParents,
  cleanupSessionRegistries,
  collectDeleteEverywherePlan,
  deleteJournalPath,
  groupCounts,
  normalizeDeleteIds,
  purgeReplicaCopies,
  removePath,
} from './delete-everywhere.mjs'
import { appendDeletion, isDeleted, publishDeletionLedger, readDeletionLedger } from './deletion-ledger.mjs'
import { createRemote } from './remote.mjs'
import { setAuthToken } from './git.mjs'
import { secondaryConfig } from './replica.mjs'
import { withMirrorLock } from './mirror-write.mjs'
import { isDeclaredLocalOnly, readLocalOnly, readSessionModes, writeSessionModes } from './session-modes.mjs'
import { readSessionRules } from './session-rules.mjs'
import { canonicalSessionKey } from './session-modes.mjs'
import { recordRun } from './history.mjs'
import { archiveUniqueBranches, findUniqueBranches, uniqueBranchesMessage } from './unique-branches.mjs'

export const DELETE_PLANS_FILE = 'delete-plans.json'
export const DELETE_JOBS_DIR = 'delete-jobs'
export const DELETE_JOB_LIMIT = 50
export const DELETE_PLAN_TTL_MS = 10 * 60_000
export const DELETE_LAYER_NAMES = Object.freeze(['ledger', 'local', 'mirror', 'primary', 'secondary', 'attachments', 'history'])
export const DELETE_FAILED_CODE = 'delete/failed'
export const DELETE_LOCAL_ONLY_CODE = 'delete/local-only-disabled'
export const DELETE_LOCKED_CODE = 'delete/session-locked'
export const DELETE_PLAN_CODE = 'delete/plan-invalid'
export const DELETE_LEDGER_CODE = 'ledger/corrupt'
export const DELETE_BUSY_CODE = 'mirror/busy'
export const DELETE_UNIQUE_CODE = 'delete/unique-branch'
export const DELETE_ARCHIVE_CODE = 'delete/archive-failed'

function stateDir(home) {
  return join(String(home ?? ''), 'dsh-sync')
}

async function readJsonList(file, fallback = []) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

// --- planId / TTL ----------------------------------------------------------

function plansFile(home) {
  return join(stateDir(home), DELETE_PLANS_FILE)
}

function planFingerprint(ids, requested, deviceId, repoDir) {
  return createHash('sha256')
    .update(JSON.stringify({ ids: [...ids].sort(), requested: [...requested].sort(), deviceId: deviceId ?? '', repoDir: repoDir ?? '' }))
    .digest('hex')
}

/** Сохранить план подтверждения; старые планы вычищаются. */
export async function saveDeletePlan({ home, ids, requested, deviceId = '', repoDir = '', now = Date.now(), ttlMs = DELETE_PLAN_TTL_MS } = {}) {
  const planId = `plan-${randomUUID()}`
  const allIds = [...new Set((ids ?? []).map(canonicalSessionKey).filter(Boolean))]
  const req = [...new Set((requested ?? allIds).map(canonicalSessionKey).filter(Boolean))]
  const record = {
    planId,
    ids: allIds,
    requested: req,
    fingerprint: planFingerprint(allIds, req, deviceId, repoDir),
    createdAt: now,
    expiresAt: now + Math.max(1000, Number(ttlMs) || DELETE_PLAN_TTL_MS),
  }
  const existing = (await readJsonList(plansFile(home))).filter(item => item && item.expiresAt > now).slice(-49)
  existing.push(record)
  try {
    await writeJsonAtomic(plansFile(home), existing)
  } catch {
    // без сохранённого плана подтверждение всё равно пересчитает план; planId
    // просто не будет принят — fail-closed на подтверждении.
  }
  return { planId, expiresAt: record.expiresAt }
}

/**
 * Проверить/погасить planId. Без planId — {ok:true, skipped:true} (старый
 * контракт по ids), если requirePlanId не задан.
 */
export async function consumeDeletePlan({ home, planId, ids, requested, deviceId = '', repoDir = '', now = Date.now(), requirePlanId = false } = {}) {
  if (typeof planId !== 'string' || planId.trim() === '') {
    if (requirePlanId) return { ok: false, code: DELETE_PLAN_CODE, message: 'подтверждение без planId не принимается — пересчитайте план удаления' }
    return { ok: true, skipped: true }
  }
  const file = plansFile(home)
  const plans = await readJsonList(file)
  const index = plans.findIndex(item => item && item.planId === planId.trim())
  if (index < 0) return { ok: false, code: DELETE_PLAN_CODE, message: 'план удаления не найден (уже использован или устарел) — пересчитайте план' }
  const record = plans[index]
  if (!(Number(record.expiresAt) > now)) {
    plans.splice(index, 1)
    await writeJsonAtomic(file, plans).catch(() => {})
    return { ok: false, code: DELETE_PLAN_CODE, message: 'срок действия плана удаления истёк (10 минут) — пересчитайте план' }
  }
  if (record.fingerprint !== planFingerprint(record.ids ?? [], record.requested ?? [], deviceId, repoDir)) {
    return { ok: false, code: DELETE_PLAN_CODE, message: 'план удаления относится к другому устройству/зеркалу — пересчитайте план' }
  }
  const requestedCanon = new Set((requested ?? ids ?? []).map(canonicalSessionKey).filter(Boolean))
  if (requestedCanon.size > 0) {
    const stored = new Set(record.requested ?? record.ids ?? [])
    for (const id of requestedCanon) {
      if (!stored.has(id)) return { ok: false, code: DELETE_PLAN_CODE, message: 'набор id не совпадает с подтверждённым планом — пересчитайте план' }
    }
  }
  // План одноразовый: успешное подтверждение погашает его.
  plans.splice(index, 1)
  await writeJsonAtomic(file, plans).catch(() => {})
  return { ok: true, plan: record }
}

// --- job-записи ------------------------------------------------------------

export function deleteJobsDir(home) {
  return join(stateDir(home), DELETE_JOBS_DIR)
}

async function pruneJobs(home) {
  const dir = deleteJobsDir(home)
  let files = []
  try {
    files = (await readdir(dir)).filter(name => name.endsWith('.json'))
  } catch {
    return
  }
  if (files.length <= DELETE_JOB_LIMIT) return
  const withTimes = []
  for (const name of files) {
    try {
      withTimes.push({ name, mtime: (await stat(join(dir, name))).mtimeMs })
    } catch { /* ignore */ }
  }
  withTimes.sort((left, right) => left.mtime - right.mtime)
  for (const item of withTimes.slice(0, Math.max(0, withTimes.length - DELETE_JOB_LIMIT))) {
    await rm(join(dir, item.name), { force: true }).catch(() => {})
  }
}

function jobPath(home, jobId) {
  return join(deleteJobsDir(home), `${String(jobId).replace(/[^A-Za-z0-9._-]+/g, '_')}.json`)
}

export async function readDeleteJob(home, jobId) {
  try {
    const parsed = JSON.parse(await readFile(jobPath(home, jobId), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

async function writeDeleteJob(home, job) {
  try {
    await writeJsonAtomic(jobPath(home, job.jobId), job)
    await pruneJobs(home)
    return true
  } catch {
    return false
  }
}

// --- preflight -------------------------------------------------------------

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..'
}

/** Защита от symlink/junction: удаляемый путь не должен уводить за корень. */
export async function assertSafeDeletePath(target, root) {
  const resolvedRoot = resolve(root)
  const resolvedTarget = resolve(target)
  if (resolvedTarget === resolvedRoot) return false
  try {
    const link = await lstat(resolvedTarget)
    if (link.isSymbolicLink()) return true // удаляем саму ссылку, не её цель
  } catch {
    return false
  }
  try {
    const realRoot = await realpath(resolvedRoot)
    const realTarget = await realpath(resolvedTarget)
    if (realTarget === realRoot || !inside(realRoot, realTarget)) return false
    return true
  } catch {
    return inside(resolvedRoot, resolvedTarget)
  }
}

/**
 * Проверки до ledger: local-only и чужие/защищённые правила.
 * @returns {{ok:boolean, code?:string, message?:string, status?:number}}
 */
export async function preflightPermanentDelete({ home, config = {}, ids = [], requested, deviceId = '', by = 'owner' } = {}) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const declared = []
  for (const dir of [stateDir(home), repoDir].filter(Boolean)) {
    try {
      const data = await readLocalOnly(dir)
      for (const id of ids) if (isDeclaredLocalOnly(data, id)) declared.push(id)
    } catch {
      // объявление может отсутствовать/быть битым — не блокируем удаление
    }
  }
  if (declared.length > 0) {
    return {
      ok: false,
      status: 409,
      code: DELETE_LOCAL_ONLY_CODE,
      message: 'сессия объявлена «локальная навсегда» — удаление везде недоступно; снимите режим или удалите локально',
      ids: [...new Set(declared)],
    }
  }
  try {
    const store = await readSessionRules(home)
    const rules = store?.rules ?? store
    const sessions = rules?.sessions
    if (sessions !== null && typeof sessions === 'object') {
      const blocked = []
      for (const id of ids) {
        const rule = sessions[canonicalSessionKey(id)] ?? sessions[id]
        if (rule === undefined || rule === null) continue
        const foreignOwner = typeof rule.ownerDevice === 'string' && rule.ownerDevice !== '' && deviceId !== '' && rule.ownerDevice !== deviceId
        // protect защищает от автоматического удаления; явное удаление владельца
        // разрешено, но чужое устройство-владелец — отказ.
        if (foreignOwner && rule.protect === true && by !== 'owner') blocked.push({ id, code: 'owner-foreign' })
      }
      if (blocked.length > 0) {
        return {
          ok: false,
          status: 409,
          code: 'delete/protected',
          message: 'сессия принадлежит другому устройству или защищена правилом',
          ids: blocked.map(item => item.id),
        }
      }
    }
  } catch {
    // файл правил не читается — не превращаем это в разрешение удалять чужое:
    // удаление всё равно ограничено локальными id и ledger.
  }
  return { ok: true }
}

// --- сам движок ------------------------------------------------------------

function layer(status, extra = {}) {
  return { status, ...extra }
}

function pendingIdsFromFailed(failed) {
  return [...new Set((failed ?? []).map(item => item?.id).filter(id => typeof id === 'string' && id !== ''))].slice(0, 100)
}

function pendingLayers(layers) {
  return DELETE_LAYER_NAMES.filter(name => layers[name]?.status === 'pending' || layers[name]?.status === 'failed')
}

function legacyLocationKind(kind) {
  if (kind.startsWith('mirror')) return 'mirror'
  if (kind.startsWith('replica')) return 'secondary'
  if (kind === 'attachment') return 'attachments'
  return 'local'
}

/**
 * План без подтверждения: старые поля + planId/expiresAt.
 */
export async function planPermanentDelete({ home, config = {}, ids, project, attachmentCandidates = [], deviceId = '' } = {}) {
  const requested = normalizeDeleteIds(ids)
  const plan = await collectDeleteEverywherePlan({ home, config, ids: requested, attachmentCandidates: [] })
  if (plan.ok !== true) return { ...plan, removed: 0, removedIds: [], planId: '', expiresAt: 0 }
  let uniqueBranches = []
  try {
    uniqueBranches = await findUniqueBranches({ home, config, ids: plan.ids })
  } catch {
    // защита не должна ломать сам план; ниже решение всё равно проверит ветки
  }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const { planId, expiresAt } = await saveDeletePlan({
    home,
    ids: plan.ids,
    requested: plan.requested ?? requested,
    deviceId: deviceId || config.deviceId || '',
    repoDir,
  })
  const layers = {
    ledger: layer('pending', { count: plan.ids.length }),
    local: layer('pending', { count: plan.locations.filter(item => legacyLocationKind(item.kind) === 'local').length }),
    mirror: layer('pending', { count: plan.locations.filter(item => legacyLocationKind(item.kind) === 'mirror').length }),
    primary: layer('pending'),
    secondary: layer('pending', { count: plan.locations.filter(item => item.kind.startsWith('replica-')).length }),
    attachments: layer('pending', { count: plan.attachments.delete.length }),
    history: layer('pending'),
  }
  return {
    ...plan,
    action: DELETE_EVERYWHERE_ACTION,
    ok: true,
    confirmRequired: true,
    planId,
    expiresAt,
    layers,
    overall: 'planned',
    jobId: '',
    alreadyDeleted: false,
    uniqueBranches,
    warnings: [
      ...(plan.warnings ?? []),
      ...(uniqueBranches.length > 0 ? [uniqueBranchesMessage(uniqueBranches)] : []),
    ],
    git: { rewritten: false, warning: GIT_HISTORY_WARNING },
  }
}

/**
 * Выполнить безвозвратное удаление.
 *
 * @param options.confirm должно быть true; иначе возвращается план (старый
 *   контракт `confirm-required`).
 * @param options.planId идентификатор плана из planPermanentDelete (TTL 10 мин).
 * @param options.lock брать общий лок зеркала (по умолчанию true).
 * @param options.remove подмена rm для тестов.
 * @returns отчёт: старые поля delete-everywhere + layers/overall/jobId/alreadyDeleted.
 */
export async function applyPermanentDelete(options = {}) {
  const {
    home,
    config = {},
    ids,
    confirm = false,
    planId,
    jobId: requestedJobId,
    skipLocal = false,
    lock = true,
    commit = true,
    syncMirror = false,
    attachmentCandidates = [],
    deviceId = '',
    authToken = '',
    secondaryTimeoutMs = 0,
    backgroundSecondary = false,
    by = 'owner',
    project,
    now = Date.now(),
    remove,
    requirePlanId = false,
    failOnLocked = false,
    archiveUnique = false,
    allowUnique = false,
    updateTombstones = false,
    writeTombstones: withTombstonesLegacy = false,
    // Позиционные/устаревшие опции старого вызова: игнорируются осознанно.
    // (withTombstones, syncMirror — синхронизация зеркала; томбстоуны больше
    // не пишутся, параметр оставлен только для совместимости сигнатуры.)
  } = options
  void updateTombstones
  void withTombstonesLegacy
  const action = DELETE_EVERYWHERE_ACTION
  const device = deviceId || config.deviceId || 'device'
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const requested = normalizeDeleteIds(ids)

  if (confirm !== true) {
    const plan = await planPermanentDelete({ home, config, ids: requested, project, deviceId: device })
    return {
      ok: false,
      action,
      code: 'confirm-required',
      confirmed: false,
      message: 'удаление навсегда выполняется только с подтверждением (confirm:true); ниже — план',
      plan,
      planId: plan.planId,
      expiresAt: plan.expiresAt,
      layers: plan.layers,
      overall: plan.overall,
      jobId: '',
      alreadyDeleted: false,
    }
  }
  if (requested.length === 0) {
    return { ok: false, action, code: 'request/invalid', message: 'не задан ни один корректный id сессии', removed: 0, removedIds: [], overall: 'failed', alreadyDeleted: false }
  }
  const run = () => executePermanentDelete({
    home,
    config,
    repoDir,
    requested,
    planId,
    requestedJobId,
    skipLocal,
    commit,
    syncMirror,
    attachmentCandidates,
    device,
    deviceId: device,
    authToken,
    secondaryTimeoutMs,
    backgroundSecondary,
    by,
    project,
    now,
    remove,
    requirePlanId,
    failOnLocked,
    archiveUnique,
    allowUnique,
  })
  if (lock !== true) return run()
  const outcome = await withMirrorLock(home, action, run)
  if (outcome !== null && typeof outcome === 'object' && outcome.busy === true) {
    return { ...outcome, action, code: DELETE_BUSY_CODE, overall: 'failed', alreadyDeleted: false }
  }
  return outcome
}

async function executePermanentDelete({
  home,
  config,
  repoDir,
  requested,
  planId,
  requestedJobId,
  skipLocal,
  commit,
  syncMirror,
  attachmentCandidates,
  device,
  deviceId,
  authToken,
  secondaryTimeoutMs = 0,
  backgroundSecondary = false,
  by,
  project,
  now,
  remove,
  requirePlanId,
  failOnLocked,
  archiveUnique = false,
  allowUnique = false,
}) {
  const action = DELETE_EVERYWHERE_ACTION
  const at = new Date(Number.isFinite(now) ? now : Date.now()).toISOString()
  const warnings = []
  const removeImpl = typeof remove === 'function' ? remove : rm

  // 0. Ledger читаем fail-closed ДО любых проверок/изменений: битый журнал
  // означает «ничего не удаляем».
  let ledger = await readDeletionLedger({ home, repoDir })
  if (ledger.ok !== true) {
    return {
      ok: false,
      action,
      code: DELETE_LEDGER_CODE,
      message: 'журнал удалений повреждён или недоступен — удаление остановлено, ничего не изменено',
      ledger: { errors: ledger.errors.slice(0, 10) },
      overall: 'failed',
      alreadyDeleted: false,
      removed: 0,
      removedIds: [],
    }
  }
  // planId/TTL проверяем до любых изменений.
  const planCheck = await consumeDeletePlan({
    home,
    planId,
    ids: requested,
    requested,
    deviceId: deviceId || '',
    repoDir,
    now: Number.isFinite(now) ? now : Date.now(),
    requirePlanId,
  })
  if (planCheck.ok !== true) return { ok: false, action, ...planCheck, overall: 'failed', alreadyDeleted: false, removed: 0, removedIds: [] }

  const alreadyDeleted = requested.every(id => isDeleted(ledger, id))

  // 2. План и preflight.
  let plan = await collectDeleteEverywherePlan({ home, config, ids: requested, attachmentCandidates: [] })
  if (plan.ok !== true) return { ...plan, removed: 0, removedIds: [], overall: 'failed', alreadyDeleted }
  if (syncMirror) {
    try {
      const remote = await createRemote(config)
      await remote.sync()
      plan = await collectDeleteEverywherePlan({ home, config, ids: requested, attachmentCandidates: [] })
    } catch (error) {
      warnings.push(`зеркало не обновлено перед удалением: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // Уникальные ветки: без явного решения не удаляем — иначе вместе с дублем
  // исчезнут события, которых нет в оставшейся версии. archiveUnique сохраняет
  // логи в dsh-sync/unique-branch-archive; allowUnique — осознанное удаление.
  let uniqueBranches = []
  try {
    uniqueBranches = await findUniqueBranches({ home, config, ids: plan.ids })
  } catch {
    uniqueBranches = []
  }
  let archivedUnique
  if (uniqueBranches.length > 0) {
    if (archiveUnique === true) {
      archivedUnique = await archiveUniqueBranches({
        home,
        config,
        branches: uniqueBranches,
        now: new Date(Number.isFinite(now) ? now : Date.now()),
      })
      if (archivedUnique.ok !== true) {
        return {
          ok: false,
          action,
          status: 409,
          code: DELETE_ARCHIVE_CODE,
          message: archivedUnique.message ?? 'не удалось сохранить архив уникальных веток — ничего не удалено',
          uniqueBranches,
          overall: 'failed',
          alreadyDeleted,
          removed: 0,
          removedIds: [],
          plan,
        }
      }
      warnings.push(`архив уникальных веток: ${archivedUnique.dir}`)
    } else if (allowUnique !== true) {
      return {
        ok: false,
        action,
        status: 409,
        code: DELETE_UNIQUE_CODE,
        message: `${uniqueBranchesMessage(uniqueBranches)}. Удаление остановлено, ничего не изменено. Чтобы сохранить ветки в архив, повторите с archiveUnique:true (CLI: --archive-unique); чтобы удалить без архива — allowUnique:true (CLI: --allow-unique).`,
        uniqueBranches,
        overall: 'failed',
        alreadyDeleted,
        removed: 0,
        removedIds: [],
        plan,
      }
    } else {
      warnings.push('уникальные ветки удаляются без архива по явному --allow-unique')
    }
  }
  const preflight = await preflightPermanentDelete({ home, config, ids: plan.ids, requested, deviceId, by })
  if (preflight.ok !== true) return { ...preflight, action, ok: false, overall: 'failed', alreadyDeleted, removed: 0, removedIds: [], plan }
  const lockedLocations = plan.locations.filter(location => location.locked === true)
  if (failOnLocked === true && lockedLocations.length > 0) {
    return {
      ok: false,
      action,
      status: 409,
      code: DELETE_LOCKED_CODE,
      message: 'сессия открыта (session.lock) — закройте её в DSH и повторите; ничего не удалено',
      lockedIds: [...new Set(lockedLocations.map(item => item.id))],
      overall: 'failed',
      alreadyDeleted,
      removed: 0,
      removedIds: [],
      plan,
    }
  }

  const layers = {
    ledger: layer('pending', { count: plan.ids.length }),
    local: layer('pending'),
    mirror: layer('pending'),
    primary: layer('pending'),
    secondary: layer('pending'),
    attachments: layer('pending', { count: plan.attachments.delete.length }),
    history: layer('pending'),
  }
  const startedAt = Date.now()
  let job
  if (typeof requestedJobId === 'string' && requestedJobId !== '') {
    const existing = await readDeleteJob(home, requestedJobId)
    job = existing ?? { jobId: requestedJobId, createdAt: startedAt, attempts: 0 }
    job.attempts = (Number(job.attempts) || 0) + 1
  } else {
    job = { jobId: `del-${startedAt}-${randomUUID().slice(0, 8)}`, createdAt: startedAt, attempts: 1 }
  }
  job.ids = plan.ids
  job.requested = plan.requested ?? requested
  job.updatedAt = startedAt
  job.overall = 'running'
  await writeDeleteJob(home, job)

  const finishFailure = async (code, message) => {
    layers.ledger = layer('failed', { error: code })
    job.overall = 'failed'
    job.lastError = code
    job.layers = layers
    job.updatedAt = Date.now()
    await writeDeleteJob(home, job)
    return {
      ok: false,
      action,
      code,
      message,
      ids: plan.ids,
      groups: plan.groups,
      removed: 0,
      removedIds: [],
      failed: [{ code, message }],
      failedCount: 1,
      partial: false,
      layers,
      overall: 'failed',
      jobId: job.jobId,
      alreadyDeleted,
      plan: undefined,
      warnings,
    }
  }

  // 3. Ledger-first: пишем локально и в зеркало до любого rm.
  const requestedKeys = new Set(requested.map(canonicalSessionKey))
  const userIds = plan.ids.filter(id => requestedKeys.has(canonicalSessionKey(id)))
  const childIds = plan.ids.filter(id => !requestedKeys.has(canonicalSessionKey(id)))
  if (userIds.length > 0) {
    const appended = await appendDeletion({ home, repoDir, deviceId: device, ids: userIds, reason: 'user', jobId: job.jobId, now })
    if (appended.ok !== true) return finishFailure(appended.code ?? 'ledger/write-failed', 'не удалось записать журнал удалений — ничего не удалено')
  }
  if (childIds.length > 0) {
    const appended = await appendDeletion({ home, repoDir, deviceId: device, ids: childIds, reason: 'cascade', jobId: job.jobId, now })
    if (appended.ok !== true) return finishFailure(appended.code ?? 'ledger/write-failed', 'не удалось записать журнал удалений — ничего не удалено')
  }
  ledger = await readDeletionLedger({ home, repoDir })
  if (ledger.ok !== true) return finishFailure(DELETE_LEDGER_CODE, 'журнал удалений повреждён после записи — удаление остановлено')
  layers.ledger = layer('done', { count: plan.ids.length })

  // 4. Журнал запусков: след до destructive-шага.
  const journalStart = {
    at,
    deviceId: device,
    action,
    status: 'started',
    jobId: job.jobId,
    ids: plan.ids,
    groups: plan.groups,
    planned: { locations: plan.locations.length, bytes: plan.totalBytes, attachments: plan.attachments.delete.length },
    ...(project === undefined ? {} : { project }),
  }
  const journalOk = await appendDeleteJournal(home, journalStart)
  if (!journalOk) {
    // Без журнала не удаляем (старое правило). Ledger уже записан — это
    // безопаснее: повтор добьёт удаление, а не воскресит сессию.
    return finishFailure('journal/failed', 'не удалось записать журнал удаления — действие остановлено')
  }

  const failed = []
  const removed = []
  let skippedLocked = 0
  const removedByLayer = { local: 0, mirror: 0, secondary: 0, attachments: 0 }
  const layerFailed = { local: [], mirror: [], secondary: [], attachments: [] }
  const removeLocation = async (location, layerName) => {
    if (layerName === 'local' || layerName === 'mirror') {
      const root = layerName === 'local' ? home : repoDir
      if (root !== '' && !(await assertSafeDeletePath(location.path, root))) {
        failed.push({ path: location.path, id: location.id, layer: layerName, message: 'path/unsafe' })
        layerFailed[layerName].push({ id: location.id, path: location.path, message: 'path/unsafe' })
        return
      }
    }
    const ok = await removePath(removeImpl, location.path, { failed })
    if (!ok) {
      layerFailed[layerName]?.push({ id: location.id, path: location.path })
      return
    }
    removed.push({ kind: location.kind, path: location.path, id: location.id, bytes: location.bytes })
    removedByLayer[layerName] += 1
    if (location.kind === 'local-quarantine' || location.kind === 'backup' || location.kind === 'backup-dir') {
      await cleanupEmptyParents(location.path, join(home, 'dsh-sync'), removeImpl)
    }
    if (location.kind === 'mirror-quarantine') {
      let current = dirname(location.path)
      const stopDir = join(repoDir, 'sessions')
      while (current !== stopDir && current.startsWith(stopDir)) {
        try {
          const entries = await readdir(current)
          if (entries.length > 0) break
          await removeImpl(current, { recursive: true, force: true })
        } catch {
          break
        }
        const next = dirname(current)
        if (next === current) break
        current = next
      }
    }
  }

  // 4a. Локальные копии (включая старые карантины/бэкапы с логами).
  for (const location of plan.locations) {
    if (legacyLocationKind(location.kind) !== 'local') continue
    if (skipLocal && location.kind === 'local-session') continue
    if (location.locked === true) {
      skippedLocked += 1
      warnings.push('сессия открыта (session.lock) — локальная копия оставлена; закройте DSH и повторите удаление')
      layerFailed.local.push({ id: location.id, path: location.path, message: 'session.locked' })
      continue
    }
    await removeLocation(location, 'local')
  }
  layers.local = skipLocal && removedByLayer.local === 0 && layerFailed.local.length === 0
    ? layer('skipped', { reason: 'skipLocal' })
    : (layerFailed.local.length > 0 ? layer('failed', { count: removedByLayer.local, pending: pendingIdsFromFailed(layerFailed.local), error: layerFailed.local[0]?.message ?? 'remove-failed' })
      : layer('done', { count: removedByLayer.local }))

  // 4b. Зеркало: рабочие копии, старые карантины, tombstone-артефакты.
  for (const location of plan.locations) {
    if (legacyLocationKind(location.kind) !== 'mirror') continue
    await removeLocation(location, 'mirror')
  }
  if (repoDir !== '') {
    await removeTombstoneArtifacts(repoDir, removeImpl, failed, layerFailed.mirror, warnings)
    // Свой ledger в зеркале обязан пережить fetch/reset: переписываем его
    // после удаления копий, до коммита.
    const published = await publishDeletionLedger({ home, repoDir, deviceId: device })
    if (published.ok !== true) {
      layerFailed.mirror.push({ id: '', message: published.code ?? 'ledger/publish-failed' })
    }
    layers.mirror = layerFailed.mirror.length > 0
      ? layer('failed', { count: removedByLayer.mirror, pending: pendingIdsFromFailed(layerFailed.mirror), error: layerFailed.mirror[0]?.message ?? 'mirror-failed' })
      : layer('done', { count: removedByLayer.mirror })
  } else {
    layers.mirror = layer('skipped', { reason: 'no-repo' })
  }

  // 4c. Служебные реестры (local-only, modes, conflicts, task-ledger...).
  try {
    await cleanupSessionRegistries({ home, config, ids: plan.ids, warnings })
  } catch (error) {
    warnings.push(`служебные реестры: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    await cleanupExtraRegistries({ home, ids: plan.ids, warnings })
  } catch (error) {
    warnings.push(`реестры модулей: ${error instanceof Error ? error.message : String(error)}`)
  }

  // 5. Primary remote (git snapshot push / облачный commit) + 6. secondary.
  let mirrorCommit = { committed: false, pushed: false }
  let primaryStatus = 'skipped'
  let primaryError = ''
  if (commit === true) {
    const tokenSet = typeof authToken === 'string' && authToken !== ''
    if (tokenSet) setAuthToken(authToken)
    try {
      const remote = await createRemote(config)
      if (typeof remote.commit === 'function' && (remote.kind !== 'git' || (config.remote ?? '') !== '')) {
        mirrorCommit = await remote.commit(`dsh-sync: удаление навсегда (${plan.ids.length}): ${plan.ids.slice(0, 3).join(', ')}`) ?? mirrorCommit
        primaryStatus = 'done'
      } else {
        primaryStatus = 'skipped'
      }
    } catch (error) {
      primaryStatus = 'failed'
      primaryError = sanitizeError(error)
      warnings.push(`зеркало: удаление выполнено локально, но отправка не прошла (повторите удаление)`)
    } finally {
      if (tokenSet) setAuthToken('')
    }
    // Резервный канал: кеш/папка облака + commit, чтобы облако тоже удалило.
    const replica = await purgeReplicaCopies({ home, config, plan, removeImpl, failed, removed })
    if (replica.warning !== '') warnings.push(replica.warning)
    if (replica.removed > 0) removedByLayer.secondary += replica.removed
    const secondary = secondaryConfig(config)
    if (secondary !== undefined) {
      const slowSecondary = backgroundSecondary === true && (secondary.backend === 'webdav' || secondary.backend === 'yandex')
      if (slowSecondary) {
        // Сетевой резерв (WebDAV/Яндекс) не держим в интерактивном удалении:
        // его выгрузка идёт отдельным процессом со своим локом и повторами.
        // Локальный кеш уже почищен; облако догонит фоновая синхронизация.
        layers.secondary = layer('queued', {
          count: removedByLayer.secondary,
          ...(replica.warning === '' ? {} : { note: replica.warning }),
        })
        warnings.push('резерв: копии убраны из кеша; отправка в облако идёт в фоне через синхронизацию резерва')
      } else {
      const secondaryFailures = failed.length
      try {
        const backend = await createRemote(secondary)
        if (typeof backend.commit === 'function') {
          const commitPromise = Promise.resolve(backend.commit()).then(
            () => ({ kind: 'done' }),
            error => ({ kind: 'error', error }),
          )
          const limit = Math.max(0, Number(secondaryTimeoutMs) || 0)
          let timer
          const outcome = limit > 0
            ? await Promise.race([
              commitPromise,
              new Promise(resolve => {
                timer = setTimeout(() => resolve({ kind: 'timeout' }), limit)
                timer.unref?.()
              }),
            ])
            : await commitPromise
          if (timer !== undefined) clearTimeout(timer)
          if (outcome.kind === 'timeout') {
            // Облачный резерв может отвечать минутами (Яндекс/сеть): интерактивное
            // удаление не должно держать HTTP-запрос и лок зеркала всё это время.
            // Локально/зеркало уже удалены; резерв остаётся pending для повтора.
            layers.secondary = layer('pending', {
              count: removedByLayer.secondary,
              error: `резерв не ответил за ${Math.round(limit / 1000)} с — отправка в облако не подтверждена`,
              pending: plan.ids.slice(0, 100),
            })
            warnings.push('резерв: не ответил вовремя — локально и в зеркале удалено, очистка резерва ждёт повтора')
          } else if (outcome.kind === 'error') {
            throw outcome.error
          } else {
            layers.secondary = failed.length > secondaryFailures
              ? layer('failed', { count: removedByLayer.secondary, error: failed[secondaryFailures]?.message ?? 'secondary-failed' })
              : layer('done', { count: removedByLayer.secondary, ...(replica.warning === '' ? {} : { warning: replica.warning }) })
          }
        } else {
          layers.secondary = layer('skipped', { reason: 'no-commit' })
        }
      } catch (error) {
        layers.secondary = layer('failed', { count: removedByLayer.secondary, error: sanitizeError(error), pending: plan.ids.slice(0, 100) })
        warnings.push('резерв: копии удалены в кеше, но отправка в облако не подтверждена — повтор обязателен')
      }
      }
    } else {
      layers.secondary = layer('skipped', { reason: 'not-configured' })
    }
  } else {
    layers.primary = layer('skipped', { reason: 'commit-disabled' })
    layers.secondary = layer('skipped', { reason: 'commit-disabled' })
  }
  if (commit === true) {
    layers.primary = primaryStatus === 'done'
      ? layer('done', { committed: mirrorCommit.committed === true, pushed: mirrorCommit.pushed === true })
      : primaryStatus === 'failed'
        ? layer('failed', { error: primaryError || 'commit-failed', pending: plan.ids.slice(0, 100) })
        : layer('skipped', { reason: 'not-configured' })
  }

  // 7. Вложения без живых ссылок — без бэкапов и карантина.
  let attachmentBytes = 0
  const attachmentFailsBefore = failed.length
  for (const attachment of plan.attachments.delete) {
    for (const path of attachment.paths) {
      if (await removePath(removeImpl, path, { failed })) {
        removed.push({ kind: 'attachment', path, id: '', bytes: attachment.bytes })
        attachmentBytes += attachment.bytes
        removedByLayer.attachments += 1
      }
    }
  }
  layers.attachments = failed.length > attachmentFailsBefore
    ? layer('failed', { count: removedByLayer.attachments, error: 'attachment-remove-failed' })
    : layer(plan.attachments.delete.length === 0 ? 'done' : 'done', {
      count: removedByLayer.attachments,
      ...(plan.attachments.keep?.length > 0 ? { kept: plan.attachments.keep.length } : {}),
      ...(plan.attachments.truncated === true || (plan.attachments.unreadable ?? 0) > 0 ? { keptUncertain: true } : {}),
    })

  // 8. История: для git snapshot-коммит уже без родителей и локальный gc
  // выполнен внутри push. Внешний провайдер может хранить старые объекты —
  // это честно отражаем, не обещая «везде».
  if (config.backend === 'git' && commit === true) {
    if (primaryStatus === 'done') {
      layers.history = layer('done', { note: 'snapshot: orphan-коммит + force-with-lease + локальный reflog/gc; срок хранения у Git-провайдера не гарантируется' })
    } else if (primaryStatus === 'failed') {
      layers.history = layer('pending', { error: 'primary-failed' })
    } else {
      layers.history = layer('skipped', { reason: 'no-remote' })
    }
  } else {
    layers.history = layer('skipped', { reason: config.backend === 'git' ? 'commit-disabled' : 'not-git' })
  }

  // 9. Verify sweep: остались ли копии удаляемых id после операции.
  let leftover = []
  try {
    const verify = await collectDeleteEverywherePlan({ home, config, ids: plan.ids, attachmentCandidates: [] })
    leftover = (verify.locations ?? []).filter(item => item.locked !== true && !failed.some(f => f.path === item.path))
    if (leftover.length > 0) {
      warnings.push(`проверка после удаления: найдено оставшихся копий ${leftover.length}`)
      for (const item of leftover) {
        const layerName = legacyLocationKind(item.kind)
        if (skipLocal && layerName === 'local') continue
        if (layers[layerName]?.status === 'done') {
          layers[layerName] = layer('failed', { ...layers[layerName], error: 'verify-leftover', pending: pendingIdsFromFailed(leftover) })
        }
      }
    }
  } catch (error) {
    warnings.push(`проверка после удаления не выполнена: ${sanitizeError(error)}`)
  }
  // Резерв в фоне: оставшиеся копии в его локальном кеше удалит фоновая
  // синхронизация (она уже поставлена в очередь). Не считаем их провалом.
  if (layers.secondary?.status === 'queued') {
    leftover = leftover.filter(item => legacyLocationKind(item.kind) !== 'secondary')
  }

  // Итог: ok только если нет failed/pending среди обязательных слоёв.
  const failedLayers = DELETE_LAYER_NAMES.filter(name => layers[name]?.status === 'failed')
  const pendingLayersList = DELETE_LAYER_NAMES.filter(name => layers[name]?.status === 'pending')
  const overall = failedLayers.length > 0 || pendingLayersList.length > 0 || failed.length > 0 || leftover.length > 0
    ? 'partial'
    : 'done'
  const pending = pendingLayers(layers)
  const pendingIds = [...new Set([
    ...pending.flatMap(name => layers[name]?.pending ?? []),
    ...leftover.map(item => item.id),
  ].filter(Boolean))].slice(0, 100)

  const removedIds = [...new Set(removed.map(item => item.id).filter(id => typeof id === 'string' && id !== ''))]
  const removedBytes = removed.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
  const report = {
    ok: overall === 'done',
    partial: overall !== 'done',
    action,
    confirmed: true,
    at,
    deviceId: device,
    ids: plan.ids,
    groups: plan.groups,
    removed: removed.length,
    removedIds,
    removedBytes,
    removedDetails: removed.slice(0, 200),
    removedByKind: groupCounts(removed),
    attachments: { ...attachmentBrief(plan), bytesRemoved: attachmentBytes },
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
    alreadyDeleted,
    // Новый контракт для UI.
    layers,
    overall,
    secondaryQueued: layers.secondary?.status === 'queued',
    jobId: job.jobId,
    pending,
    pendingIds,
    planId: typeof planId === 'string' ? planId : '',
    git: {
      rewritten: config.backend === 'git' && layers.history?.status === 'done',
      warning: GIT_HISTORY_WARNING,
    },
    expenses: { writtenByHost: false, note: 'историю затрат помечает плагин расходов; sessions.json не удаляется' },
    journal: deleteJournalPath(home),
    ...(uniqueBranches.length > 0 ? { uniqueBranches } : {}),
    ...(archivedUnique?.ok === true
      ? { archivedUnique: { dir: archivedUnique.dir, archived: archivedUnique.archived } }
      : {}),
    warnings: [...new Set([...(plan.warnings ?? []), ...warnings])],
  }
  // old-поля для совместимости с прежним delete-everywhere.
  if (skipLocal) report.skippedLocal = true
  const journalDone = {
    at: new Date().toISOString(),
    deviceId: device,
    action,
    status: overall === 'done' ? 'done' : 'partial',
    jobId: job.jobId,
    ids: plan.ids,
    removed: report.removed,
    bytes: removedBytes,
    attachments: report.attachments,
    failed: failed.slice(0, 20),
    layers,
    overall,
    mirrorCommit,
  }
  await appendDeleteJournal(home, journalDone)
  await recordRun(home, {
    ok: overall === 'done',
    action,
    mode: 'delete-everywhere',
    at,
    deviceId: device,
    message: overall === 'done'
      ? `удалено навсегда: сессий ${plan.ids.length}, объектов ${report.removed}, ${removedBytes} Б`
      : `удаление не завершено (${overall}): объектов ${report.removed}, ошибок ${failed.length}`,
    removed: report.removed,
    removedIds: removedIds.slice(0, 100),
    removedBytes,
    removedReason: 'user',
    reasons: plan.groups.length > 0 ? ['user', 'cascade'] : ['user'],
    by: [by],
  }).catch(() => {})

  job.overall = overall
  job.layers = layers
  job.pending = pending
  job.lastError = failedLayers.length > 0 ? (layers[failedLayers[0]]?.error ?? 'layer-failed') : ''
  job.updatedAt = Date.now()
  job.finishedAt = overall === 'done' ? job.updatedAt : undefined
  await writeDeleteJob(home, job)
  return report
}

/** Удалить старые tombstone-артефакты из зеркала (модель надгробий отменена). */
async function removeTombstoneArtifacts(repoDir, removeImpl, failed, layerFailed, warnings) {
  const targets = ['tombstones.json', 'tombstones.json.bak', 'tombstones']
  for (const name of targets) {
    const target = join(repoDir, name)
    try {
      await removeImpl(target, { recursive: true, force: true })
    } catch (error) {
      const message = sanitizeError(error)
      failed.push({ path: target, layer: 'mirror', message })
      layerFailed.push({ id: '', path: target, message })
      warnings.push(`старый tombstone-артефакт не удалён: ${name}`)
    }
  }
}

/**
 * Дополнительные реестры, которые не чистит cleanupSessionRegistries:
 * session-rules, conflicts, task-ledger, upload-progress, ledger реплики.
 * Ошибки не валят удаление — только warning.
 */
async function cleanupExtraRegistries({ home, ids, warnings }) {
  const keys = new Set(ids.map(canonicalSessionKey))
  const dir = stateDir(home)
  // session-rules.json: правила удалённых сессий.
  try {
    const file = join(dir, 'session-rules.json')
    if (existsSync(file)) {
      const data = JSON.parse(await readFile(file, 'utf8'))
      const sessions = data?.sessions
      if (sessions !== null && typeof sessions === 'object') {
        let changed = false
        for (const key of Object.keys(sessions)) {
          if (keys.has(canonicalSessionKey(key))) {
            delete sessions[key]
            changed = true
          }
        }
        if (changed) await writeJsonAtomic(file, data)
      }
    }
  } catch (error) {
    warnings.push(`правила сессий: ${sanitizeError(error)}`)
  }
  // Режимы: убрать любые оставшиеся формы.
  try {
    const modes = await readSessionModes(home)
    let changed = false
    for (const key of Object.keys(modes.sessions ?? {})) {
      if (keys.has(canonicalSessionKey(key))) {
        delete modes.sessions[key]
        changed = true
      }
    }
    if (changed) await writeSessionModes(home, modes)
  } catch { /* cleanupSessionRegistries уже попробовал */ }
  // upload-progress/ledger реплики: записи об удалённых id.
  for (const name of ['upload-progress.json', 'conflicts.json', 'task-ledger.json']) {
    try {
      const file = join(dir, name)
      if (!existsSync(file)) continue
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (data === null || typeof data !== 'object') continue
      let changed = false
      const purge = (value) => {
        if (Array.isArray(value)) {
          const kept = value.filter(item => {
            const id = typeof item === 'string' ? item : (item?.id ?? item?.sessionId ?? '')
            return id === '' || !keys.has(canonicalSessionKey(id))
          })
          if (kept.length !== value.length) changed = true
          return kept
        }
        if (value !== null && typeof value === 'object') {
          const next = {}
          for (const [key, item] of Object.entries(value)) {
            if (keys.has(canonicalSessionKey(key))) {
              changed = true
              continue
            }
            next[key] = purge(item)
          }
          return next
        }
        return value
      }
      const next = purge(data)
      if (changed) await writeJsonAtomic(file, next)
    } catch (error) {
      warnings.push(`${name}: ${sanitizeError(error)}`)
    }
  }
}

/** Не отдавать наружу секреты/URL из ошибок. */
export function sanitizeError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return raw
    .replace(/(?:https?|ftp|webdav|s3):\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/\b(token|password|passwd|secret|authorization|apikey|api_key|bearer)\b\s*[:=]\s*[^\s,;]+/gi, '$1=<hidden>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/g, 'Bearer <hidden>')
    .slice(0, 300)
}

/** Прочитать job по id; для resume-вызова applyPermanentDelete({jobId}). */
export async function resumeDeleteJob({ home, jobId, config, ...rest } = {}) {
  const job = await readDeleteJob(home, jobId)
  if (job === undefined) return { ok: false, code: 'delete/job-not-found', message: 'задание удаления не найдено' }
  return applyPermanentDelete({ home, config, ids: job.requested ?? job.ids, confirm: true, jobId, ...rest })
}
