#!/usr/bin/env node
/**
 * Миграция со старой модели «удаление = надгробие + карантин» на безвозвратное
 * удаление с deletion-ledger.
 *
 * По умолчанию — DRY-RUN: ничего не пишет и не удаляет, только печатает план.
 * `--apply` выполняет:
 *   1. tombstones.json → deletions/<device>.jsonl (restored пропускаются,
 *      made-local → local-only.json, duplicate/superseded → dedupe,
 *      prune/expired/replaced → auto, blank → blank, manual → user,
 *      children → cascade);
 *   2. удаляет легаси-артефакты: repo/sessions/<проект>/_deleted,
 *      repo/tombstones.json(.bak), repo/tombstones/, verify-quarantine,
 *      blank-quarantine, home/dsh-sync/deleted, сессионные бэкапы;
 *   3. чистит реплику от ledger-ID;
 *   4. переписывает git-историю зеркала orphan-снимком (snapshot + gc).
 *
 * Повторный запуск идемпотентен. Живые данные без явного `--apply` не меняются.
 *
 * Использование:
 *   node tools/migrate-permanent-delete.mjs [--home <DSH_HOME>] [--apply] [--json]
 */
import { existsSync } from 'node:fs'
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, resolveDshHome } from '../lib/config.mjs'
import { readTombstones } from '../lib/tombstones.mjs'
import { encodeSegment } from '../lib/format.mjs'
import {
  LEDGER_VERSION,
  deletionLedgerDir,
  ledgerDeviceFile,
  ledgerReasonOf,
  makeLedgerEntry,
  readDeletionLedger,
  readLedgerFile,
  appendDeletionToFile,
} from '../lib/deletion-ledger.mjs'
import {
  canonicalSessionKey,
  declareLocalOnly,
  idForms,
  publishLocalOnly,
  readLocalOnly,
  writeLocalOnly,
} from '../lib/session-modes.mjs'
import { secondaryConfig } from '../lib/replica.mjs'
import { snapshotCommitAndPush } from '../lib/git.mjs'

const MANUAL_REASONS = new Set(['manual', 'user', 'owner'])
const CASCADE_REASONS = new Set(['children', 'cascade'])
const DEDUPE_REASONS = new Set(['duplicate', 'duplicates', 'superseded', 'dedupe'])
const BLANK_REASONS = new Set(['blank'])
const LOCAL_ONLY_REASONS = new Set(['made-local'])

function mapTombstone(entry) {
  if (entry === null || typeof entry !== 'object') return { skip: 'invalid' }
  if (entry.reason === 'restored' || typeof entry.restoredAt === 'string') return { skip: 'restored' }
  if (LOCAL_ONLY_REASONS.has(entry.reason)) return { action: 'local-only' }
  if (MANUAL_REASONS.has(entry.reason)) return { action: 'ledger', reason: 'user' }
  if (CASCADE_REASONS.has(entry.reason)) return { action: 'ledger', reason: 'cascade' }
  if (DEDUPE_REASONS.has(entry.reason)) return { action: 'ledger', reason: 'dedupe' }
  if (BLANK_REASONS.has(entry.reason)) return { action: 'ledger', reason: 'blank' }
  return { action: 'ledger', reason: ledgerReasonOf(entry.reason, 'auto') }
}

async function listSubdirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name)
  } catch {
    return []
  }
}

async function removeTarget(target, removed) {
  if (!existsSync(target)) return false
  try {
    await rm(target, { recursive: true, force: true })
    removed.push(target)
    return true
  } catch {
    return false
  }
}

/** Похоже ли содержимое бэкапа на сессию (а не на подтверждённо несессионные данные). */
function looksLikeSessionName(name, ids, encodedIds) {
  if (ids.has(canonicalSessionKey(name))) return true
  if (encodedIds.has(name)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name)) return true
  if (/^session-[0-9a-f-]{36}$/i.test(name)) return true
  if (/\.(zstd|jsonl|json)$/i.test(name) && /session/.test(name)) return true
  return false
}

async function cleanBackupDir(root, ids, encodedIds, mode, removed, skipped) {
  const walk = async (dir, depth) => {
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = join(dir, entry.name)
      // Ручные снимки правил/конфигурации (manual-*) не являются копиями сессий.
      if (entry.isDirectory() && entry.name.startsWith('manual-')) continue
      if (entry.isDirectory() && entry.name === 'tombstones') {
        if (mode === 'apply') {
          if (!(await removeTarget(absolute, removed))) skipped.push(absolute)
        } else removed.push(absolute)
        continue
      }
      if (/^tombstones(\.json|[-.].*)$/i.test(entry.name)) {
        if (mode === 'apply') {
          if (!(await removeTarget(absolute, removed))) skipped.push(absolute)
        } else removed.push(absolute)
        continue
      }
      if (looksLikeSessionName(entry.name, ids, encodedIds)) {
        if (mode === 'apply') {
          if (!(await removeTarget(absolute, removed))) skipped.push(absolute)
        } else removed.push(absolute)
        continue
      }
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < 6) await walk(absolute, depth + 1)
    }
    // Опустевшие каталоги бэкапов убираем только на apply.
    if (mode === 'apply') {
      try {
        const left = await readdir(dir)
        if (left.length === 0 && dir !== root) await rm(dir, { recursive: true, force: true })
      } catch { /* ignore */ }
    }
  }
  await walk(root, 0)
}

async function scanReplica(secondary, ledgerIds) {
  const roots = [...new Set([secondary.repoDir, secondary.folderDir].filter(value => typeof value === 'string' && value !== ''))]
  const targets = []
  for (const root of roots) {
    for (const project of await listSubdirs(join(root, 'sessions'))) {
      const projectDir = join(root, 'sessions', project)
      for (const name of await listSubdirs(projectDir)) {
        if (name === '_deleted') {
          targets.push(join(projectDir, name))
          continue
        }
        const id = canonicalSessionKey(name)
        if (ledgerIds.has(id)) targets.push(join(projectDir, name))
      }
    }
  }
  return targets
}

async function gitScrub({ repoDir, branch, mode, report }) {
  if (!existsSync(join(repoDir, '.git'))) return
  if (process.env.DSH_MIGRATE_SKIP_GIT === '1') {
    report.git = { rewritten: false, skipped: 'DSH_MIGRATE_SKIP_GIT=1' }
    return
  }
  const message = 'dsh-sync: миграция на безвозвратное удаление (snapshot)'
  if (mode !== 'apply') {
    report.git = { rewritten: false, planned: true }
    return
  }
  try {
    const result = await snapshotCommitAndPush({ repoDir, branch: branch || 'main', message, retries: 2 })
    report.git = { rewritten: true, pushed: result.pushed === true, commit: result.commit ?? '' }
  } catch (error) {
    report.git = { rewritten: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function planPermanentDeleteMigration({ home, mode = 'dry-run' } = {}) {
  const apply = mode === 'apply'
  const report = {
    ok: true,
    mode: apply ? 'apply' : 'dry-run',
    home,
    ledger: { entries: 0, alreadyPresent: 0, added: 0, byReason: {}, skipped: [] },
    localOnly: { added: 0, ids: [] },
    artifacts: [],
    artifactsPlanned: [],
    replica: [],
    skippedBackups: [],
    git: undefined,
    warnings: [],
  }
  const remove = async (target) => {
    if (apply) return removeTarget(target, report.artifacts)
    if (existsSync(target)) report.artifactsPlanned.push(target)
    return existsSync(target)
  }
  const config = await loadConfig(home)
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  const deviceId = config?.deviceId ?? 'device'

  // 0. Ledger не должен быть битым: миграция не «чинит» его перезаписью.
  const before = await readDeletionLedger({ home, repoDir })
  if (before.ok !== true) {
    report.ok = false
    report.code = 'ledger/corrupt'
    report.warnings.push('журнал удалений повреждён — миграция остановлена, ничего не изменено')
    return report
  }

  // 1. tombstones → ledger (+ made-local → local-only).
  const planned = new Map()
  const localOnlyIds = []
  const tombstones = repoDir === '' ? { sessions: {} } : await readTombstones(repoDir)
  if (tombstones.unreadable === true) {
    report.ok = false
    report.code = 'tombstones/unreadable'
    report.warnings.push('tombstones.json не читается — миграция остановлена')
    return report
  }
  if (tombstones.corrupt === true) report.warnings.push('tombstones.json повреждён: перенесены только читаемые записи')
  for (const [rawId, entry] of Object.entries(tombstones.sessions ?? {})) {
    const id = canonicalSessionKey(rawId)
    if (id === '') continue
    const mapped = mapTombstone(entry)
    if (mapped.skip !== undefined) {
      report.ledger.skipped.push({ id, why: mapped.skip })
      continue
    }
    if (mapped.action === 'local-only') {
      localOnlyIds.push(id)
      continue
    }
    if (before.ids.has(id)) {
      report.ledger.alreadyPresent += 1
      continue
    }
    const at = Number.isFinite(Date.parse(String(entry?.at ?? ''))) ? Date.parse(entry.at) : Date.now()
    planned.set(id, makeLedgerEntry(id, { at, reason: mapped.reason }))
  }
  report.ledger.entries = planned.size
  for (const entry of planned.values()) {
    report.ledger.byReason[entry.r] = (report.ledger.byReason[entry.r] ?? 0) + 1
  }
  if (apply && planned.size > 0) {
    const entries = [...planned.values()]
    const localFile = join(deletionLedgerDir(home), ledgerDeviceFile(deviceId))
    const repoFile = repoDir === '' ? '' : join(repoDir, 'deletions', ledgerDeviceFile(deviceId))
    const local = await appendDeletionToFile(localFile, entries)
    if (local.ok !== true) {
      report.ok = false
      report.code = local.code ?? 'ledger/write-failed'
      report.warnings.push('не удалось записать локальный ledger — миграция остановлена')
      return report
    }
    if (repoFile !== '') {
      const repo = await appendDeletionToFile(repoFile, entries)
      if (repo.ok !== true) {
        report.ok = false
        report.code = repo.code ?? 'ledger/write-failed'
        report.warnings.push('не удалось записать ledger в зеркало — миграция остановлена')
        return report
      }
    }
    report.ledger.added = local.appended ?? 0
  }
  if (localOnlyIds.length > 0) {
    report.localOnly.ids = localOnlyIds
    if (apply) {
      for (const dir of [join(home, 'dsh-sync'), repoDir].filter(Boolean)) {
        try {
          const data = await readLocalOnly(dir)
          let changed = 0
          for (const id of localOnlyIds) if (declareLocalOnly(data, id, { by: 'migration' })) changed += 1
          if (changed > 0) {
            await writeLocalOnly(dir, data)
            report.localOnly.added += changed
          }
        } catch (error) {
          report.warnings.push(`local-only: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      try {
        await publishLocalOnly({ home, repoDir })
      } catch { /* best-effort */ }
    } else {
      report.localOnly.added = localOnlyIds.length
    }
  }

  // 2. Легаси-артефакты в зеркале.
  if (repoDir !== '') {
    const repoArtifacts = ['tombstones.json', 'tombstones.json.bak', 'tombstones', 'verify-quarantine', 'blank-quarantine']
    for (const name of repoArtifacts) await remove(join(repoDir, name))
    try {
      for (const entry of await readdir(repoDir)) {
        if (/^tombstones(\.json|[-.].*)$/i.test(entry)) await remove(join(repoDir, entry))
      }
    } catch { /* ignore */ }
    for (const project of await listSubdirs(join(repoDir, 'sessions'))) {
      const projectDir = join(repoDir, 'sessions', project)
      await remove(join(projectDir, '_deleted'))
      for (const name of await listSubdirs(projectDir)) {
        if (name.startsWith('.superseded-')) await remove(join(projectDir, name))
      }
    }
  }
  // Локальные артефакты: архив deleted, verify/blank-карантины, бэкапы с логами.
  await remove(join(home, 'dsh-sync', 'deleted'))
  await remove(join(home, 'dsh-sync', 'verify-quarantine'))
  await remove(join(home, 'dsh-sync', 'blank-quarantine'))
  const backupsRoot = join(home, 'dsh-sync', 'backups')
  if (existsSync(backupsRoot)) {
    const ids = new Set([...before.ids, ...planned.keys(), ...localOnlyIds])
    const encoded = new Set([...ids].flatMap(id => idForms(id).map(form => encodeSegment(form))))
    const removed = []
    await cleanBackupDir(backupsRoot, ids, encoded, apply ? 'apply' : 'dry-run', removed, report.skippedBackups)
    if (apply) report.artifacts.push(...removed)
    else report.artifactsPlanned.push(...removed)
  }
  // tombstone-бэкапы в домашнем каталоге (если остались от прежних версий).
  for (const stamp of await listSubdirs(join(home, 'dsh-sync', 'tombstones'))) {
    await remove(join(home, 'dsh-sync', 'tombstones', stamp))
  }
  if (existsSync(join(home, 'dsh-sync', 'tombstones'))) {
    const left = await readdir(join(home, 'dsh-sync', 'tombstones')).catch(() => [])
    if (left.length === 0) await remove(join(home, 'dsh-sync', 'tombstones'))
  }

  // 3. Реплика: убрать копии ledger-ID и _deleted.
  const secondary = secondaryConfig(config)
  if (secondary !== undefined) {
    const ledgerIds = new Set([...before.ids, ...planned.keys()])
    const targets = await scanReplica(secondary, ledgerIds)
    for (const target of targets) {
      if (apply) {
        if (await removeTarget(target, report.replica)) { /* recorded */ }
      } else report.replica.push(target)
    }
    if (apply && targets.length > 0) {
      try {
        const { createRemote } = await import('../lib/remote.mjs')
        const backend = await createRemote(secondary)
        await backend.commit?.()
      } catch (error) {
        report.warnings.push(`резерв: изменения в облаке не подтверждены (${error instanceof Error ? error.message : String(error)})`)
      }
    }
  }

  // 4. Git-история зеркала.
  if (repoDir !== '') await gitScrub({ repoDir, branch: config.branch, mode: apply ? 'apply' : 'dry-run', report })

  report.ledger.ids = [...new Set([...before.ids, ...planned.keys()])].length
  return report
}

function formatReport(report) {
  const lines = []
  lines.push(`режим: ${report.mode === 'apply' ? 'ПРИМЕНЕНИЕ' : 'dry-run (ничего не изменено)'}`)
  lines.push(`ledger: записей к переносу ${report.ledger.entries} (новых ${report.ledger.added}, уже было ${report.ledger.alreadyPresent}); всего id ${report.ledger.ids ?? 0}`)
  for (const [reason, count] of Object.entries(report.ledger.byReason)) lines.push(`  ${reason}: ${count}`)
  if (report.ledger.skipped.length > 0) lines.push(`  пропущено: ${report.ledger.skipped.length} (${[...new Set(report.ledger.skipped.map(item => item.why))].join(', ')})`)
  lines.push(`local-only: ${report.localOnly.ids.length}`)
  lines.push(report.mode === 'apply'
    ? `удалено артефактов: ${report.artifacts.length}`
    : `артефактов к удалению: ${report.artifactsPlanned.length}`)
  for (const item of (report.mode === 'apply' ? report.artifacts : report.artifactsPlanned).slice(0, 100)) lines.push(`  ${item}`)
  if (report.replica.length > 0) lines.push(`реплика: ${report.replica.length} каталогов`)
  for (const item of report.replica.slice(0, 50)) lines.push(`  ${item}`)
  if (report.skippedBackups.length > 0) lines.push(`бэкапы, которые не удалось убрать: ${report.skippedBackups.length}`)
  if (report.git !== undefined) lines.push(`git: ${JSON.stringify(report.git)}`)
  for (const warning of report.warnings) lines.push(`внимание: ${warning}`)
  return lines.join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const json = args.includes('--json')
  let homeArg
  const homeIndex = args.indexOf('--home')
  if (homeIndex >= 0) homeArg = args[homeIndex + 1]
  const home = resolveDshHome(homeArg)
  const report = await planPermanentDeleteMigration({ home, mode: apply ? 'apply' : 'dry-run' })
  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatReport(report))
  if (report.ok !== true) process.exitCode = 1
  if (!apply && !json) console.log('\nприменить: node tools/migrate-permanent-delete.mjs --apply')
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((error) => {
    console.error(`миграция не выполнена: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}

export { planPermanentDeleteMigration as migratePermanentDelete }
