/**
 * Применение deletion-ledger в синхронизации.
 *
 * Заменяет логику надгробий: после fetch/reset и перед push читается union
 * ledger (fail-closed); каждый id из ledger удаляется локально и в зеркале
 * безусловно (никаких mtime/grace/restored), импорт и отправка таких сессий
 * запрещены. Ребёнок, чей parentSession есть в ledger, удаляется локально с
 * причиной cascade и тоже попадает в ledger (чтобы каскад доехал до других).
 */
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { appendDeletion, isDeleted, publishDeletionLedger, readDeletionLedger, ledgerDeviceFile } from './deletion-ledger.mjs'
import { canonicalSessionKey, idForms } from './session-modes.mjs'
import { encodeSegment } from './format.mjs'
import { listLocalSessions } from './store.mjs'
import { groupsOf } from './plan-utils.mjs'
import { assertSafeDeletePath } from './permanent-delete.mjs'

/** Состояние ledger для синхронизации: fail-closed. */
export async function readSyncLedger({ home, repoDir, throwOnCorrupt = true } = {}) {
  const ledger = await readDeletionLedger({ home, repoDir })
  if (ledger.ok !== true && throwOnCorrupt) {
    const error = new Error('журнал удалений повреждён — синхронизация остановлена, ничего не удалено и не отправлено')
    error.code = 'ledger/corrupt'
    error.ledger = ledger
    throw error
  }
  return ledger
}

/**
 * Превратить ledger-записи в tombstones-совместимую карту для старого кода
 * (blocking import в pull/plan). Только в памяти; на диск tombstones больше
 * не пишутся.
 */
export function mergeLedgerIntoTombstones(tombstones, ledger) {
  if (tombstones === null || typeof tombstones !== 'object') return tombstones
  if (tombstones.sessions === null || typeof tombstones.sessions !== 'object') tombstones.sessions = {}
  for (const [id, entry] of ledger?.entries ?? []) {
    if (tombstones.sessions[id] === undefined) {
      tombstones.sessions[id] = {
        reason: entry.r === 'cascade' ? 'children' : 'manual',
        by: 'owner',
        at: new Date(Number(entry.at) || Date.now()).toISOString(),
        device: 'ledger',
        ledger: true,
        ...(entry.j === undefined ? {} : { jobId: entry.j }),
      }
    }
  }
  return tombstones
}

/** Предикат «сессия удалена по ledger», с учётом каскада по родителю. */
export function ledgerDeletedPredicate(ledger, sessions = []) {
  const idSet = new Set([...((ledger?.ids) ?? [])].map(canonicalSessionKey))
  const deleted = sessionId => idSet.has(canonicalSessionKey(sessionId))
  let parentById = new Map()
  try {
    parentById = groupsOf(sessions).parentById ?? new Map()
  } catch {
    parentById = new Map()
  }
  return (session) => {
    if (deleted(session?.id)) return true
    let current = session?.parent ?? session?.parentSession ?? parentById.get(session?.id) ?? ''
    let depth = 0
    while (typeof current === 'string' && current !== '' && depth < 64) {
      if (deleted(current)) return true
      current = parentById.get(current) ?? parentById.get(`session-${String(current).replace(/^session-/, '')}`) ?? ''
      depth += 1
    }
    return false
  }
}

/** Все id сессий, которые нужно удалить по ledger с учётом локального каскада. */
export function ledgerDeleteTargets(ledger, sessions = []) {
  const isDeletedNow = ledgerDeletedPredicate(ledger, sessions)
  const direct = []
  const cascade = []
  for (const session of sessions) {
    if (isDeleted(ledger, session.id)) direct.push(session)
    else if (isDeletedNow(session)) cascade.push(session)
  }
  return { direct, cascade }
}

async function safeRemove(target, root) {
  try {
    const safe = await assertSafeDeletePath(target, root)
    if (!safe) return false
    await rm(target, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Безусловно применить ledger к локальным копиям и зеркалу.
 *
 * @returns {{ok:boolean, code?:string, deleted:number, deletedIds:string[],
 *   cascadeIds:string[], mirrorDeleted:string[], failed:string[]}}
 */
export async function applyLedgerDeletions({
  home,
  config = {},
  now = Date.now(),
  dryRun = false,
  deviceId = '',
  removeMirror = true,
} = {}) {
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const device = deviceId || config.deviceId || 'device'
  const result = { ok: true, deleted: 0, deletedIds: [], cascadeIds: [], mirrorDeleted: [], failed: [] }
  let ledger
  try {
    ledger = await readSyncLedger({ home, repoDir, throwOnCorrupt: !dryRun })
  } catch (error) {
    return { ...result, ok: false, code: 'ledger/corrupt', errors: error.ledger?.errors ?? [] }
  }
  if (ledger.ok !== true && dryRun) return { ...result, ok: false, code: 'ledger/corrupt' }

  let local = []
  try {
    local = await listLocalSessions(home)
  } catch {
    local = []
  }
  const { direct, cascade } = ledgerDeleteTargets(ledger, local)
  const cascadeIds = cascade.map(session => session.id)
  if (cascadeIds.length > 0 && !dryRun) {
    // Каскад фиксируем в ledger (локально + зеркало), чтобы его применили и
    // другие устройства. Ошибка записи — не удаляем ребёнка.
    const appended = await appendDeletion({ home, repoDir, deviceId: device, ids: cascadeIds, reason: 'cascade', now })
    if (appended.ok !== true) {
      return { ...result, ok: false, code: 'ledger/write-failed' }
    }
  }
  const allIds = [...new Set([...direct.map(session => session.id), ...cascadeIds])]
  for (const session of [...direct, ...cascade]) {
    const dir = typeof session.path === 'string' && session.path !== '' ? dirname(session.path) : ''
    if (dir === '') continue
    if (dryRun) {
      result.deletedIds.push(session.id)
      if (cascadeIds.includes(session.id)) result.cascadeIds.push(session.id)
      continue
    }
    if (await safeRemove(dir, join(home, 'sessions'))) {
      result.deleted += 1
      result.deletedIds.push(session.id)
      if (cascadeIds.includes(session.id)) result.cascadeIds.push(session.id)
    } else if (existsSync(dir)) {
      result.failed.push(session.id)
    }
  }

  const mirrorIds = [...new Set([...ledger.ids, ...allIds.map(canonicalSessionKey)])]
  if (repoDir !== '' && !dryRun && mirrorIds.length > 0) {
    for (const project of await safeSubdirs(join(repoDir, 'sessions'))) {
      const projectDir = join(repoDir, 'sessions', project)
      for (const id of mirrorIds) {
        for (const form of idForms(id)) {
          const encoded = encodeSegment(form)
          for (const [target, root] of [
            [join(projectDir, encoded), join(repoDir, 'sessions')],
            [join(projectDir, '_deleted', encoded), join(repoDir, 'sessions')],
            [join(projectDir, `.superseded-${encoded}`), join(repoDir, 'sessions')],
          ]) {
            if (!existsSync(target)) continue
            if (await safeRemove(target, root)) result.mirrorDeleted.push(target)
          }
        }
      }
      // Легаси-архив `_deleted` в зеркале целиком: его содержимое — удалённые
      // сессии, восстановление отменено.
      if (removeMirror !== false) {
        const legacy = join(projectDir, '_deleted')
        if (existsSync(legacy)) {
          if (await safeRemove(legacy, join(repoDir, 'sessions'))) result.mirrorDeleted.push(legacy)
        }
      }
    }
    // Tombstone-артефакты старой модели.
    for (const name of ['tombstones.json', 'tombstones.json.bak', 'tombstones']) {
      const target = join(repoDir, name)
      if (existsSync(target) && await safeRemove(target, repoDir)) result.mirrorDeleted.push(target)
    }
    const published = await publishDeletionLedger({ home, repoDir, deviceId: device })
    if (published.ok !== true) result.failed.push('ledger/publish')
  }
  result.deletedIds = [...new Set(result.deletedIds)]
  result.cascadeIds = [...new Set(result.cascadeIds)]
  result.ok = result.failed.length === 0
  if (!result.ok) result.code = 'ledger/apply-failed'
  return result
}

async function safeSubdirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** Список локальных файлов ledger, которые надо не потерять при fetch+reset. */
export function localLedgerFile(home, deviceId) {
  return join(String(home ?? ''), 'dsh-sync', 'deletions', ledgerDeviceFile(deviceId))
}
