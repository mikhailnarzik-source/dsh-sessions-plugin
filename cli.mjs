#!/usr/bin/env node
/**
 * dsh-sync — переносимый между устройствами и ОС обмен сессиями DSH.
 *
 * Зеркало (git-репозиторий) хранит сессии с нейтральным путём
 * `/dsh-sync/projects/<id>`, устройство при приёме подставляет свой локальный
 * путь. Поэтому Windows, macOS и Linux совместимы между собой.
 *
 *   dsh-sync init --remote git@github.com:you/dsh-sessions.git
 *   dsh-sync project add dsh --path "C:\work\my-project"
 *   dsh-sync push
 *   dsh-sync pull
 */
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { loadConfig, normalizeProjectId, resolveDshHome, saveConfig, validateProjects } from './lib/config.mjs'
import { applyGc, gcSettings, planGc } from './lib/gc.mjs'
import { listLocalSessions, listMirrorSessions, sessionsOfProject } from './lib/store.mjs'
import { pull, push, applyDeletions, collectDuplicateGroups } from './lib/sync.mjs'
import { buildPlan, PLAN_PUSH_BUCKETS } from './lib/plan.mjs'
import { ensureRepo, git, setRemote } from './lib/git.mjs'
import { collectDiagnostics } from './lib/diagnostics.mjs'
import { repairLog } from './lib/repair.mjs'
import { pruneAttachments } from './lib/attachments.mjs'
import { decodeFrame, frameSlices } from './lib/frames.mjs'
import { readMeta, writeMeta } from './lib/mirror-meta.mjs'
import { createRemote } from './lib/remote.mjs'
import { hasChanges } from './lib/git.mjs'
import { listTombstones, restoreTombstones } from './lib/tombstones.mjs'
import { applyWorkspaceDefaults } from './lib/session-modes.mjs'
import { formatVerifyReport, verifyMirror } from './lib/verify.mjs'
import { recordRun, LAST_RUN_FILE } from './lib/history.mjs'
import { migrateOwnerRules } from './lib/owner-rules.mjs'
import { withMirrorLock } from './lib/mirror-write.mjs'
import { writeFileAtomic } from './lib/atomic-write.mjs'
import {
  GIT_HISTORY_WARNING,
  applyDeleteEverywhere,
  applySecondaryPrune,
  collectDeleteEverywherePlan,
  collectSecondaryPrunePlan,
  normalizeDeleteIds,
} from './lib/delete-everywhere.mjs'
import { planPermanentDelete } from './lib/permanent-delete.mjs'
import { exportSessionArchive, importSessionArchive } from './lib/archive.mjs'
import { auditPrivacy } from './lib/privacy-audit.mjs'

const VALUE_FLAGS = new Set(['home', 'remote', 'repo', 'branch', 'path', 'title', 'project', 'backend', 'months', 'yandex-token', 'yandex-path', 'id', 'out', 'to'])
/** Флаги-переключатели без значения: всё остальное с `--` — неизвестный флаг. */
const BOOLEAN_FLAGS = new Set([
  'dry-run', 'prune', 'no-prune', 'attachments', 'save', 'confirm', 'pull-only',
  'all', 'json', 'apply', 'help', 'version', 'allow-only-copy',
  'archive-unique', 'allow-unique', 'overwrite', 'no-attachments', 'all-attachments', 'encrypt',
])
/** Сколько ждём чужой лок в CLI, прежде чем честно отказать (мс). */
const CLI_LOCK_WAIT_MS = (() => {
  const raw = Number(process.env.DSH_SYNC_CLI_LOCK_WAIT_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 30_000
})()
/** Код выхода «зеркало занято другой операцией» (sysexits EX_TEMPFAIL). */
const CLI_EXIT_BUSY = 75
/** Код выхода «неизвестный флаг/команда» — ошибка вызова. */
const CLI_EXIT_USAGE = 2

/** Все известные команды CLI (для проверки и справки). */
const KNOWN_COMMANDS = new Set([
  'init', 'project', 'deleted', 'restore', 'plan', 'duplicates', 'prune', 'delete',
  'delete-everywhere', 'secondary', 'rules', 'gc', 'push', 'pull', 'status', 'compact',
  'repair', 'prune-attachments', 'device', 'diagnostics', 'verify', 'privacy', 'export', 'import', 'help', 'version',
])

/** Подписи-синонимы: `--dryrun` — то же, что `--dry-run`. */
const FLAG_ALIASES = { dryrun: 'dry-run' }

/**
 * Разобрать argv с белым списком флагов.
 *
 * Раньше любой `--что-угодно` молча становился `opts['что-угодно']`: опечатка
 * (`--dryrun`, `--conrim`) уходила в «ничего не изменено» или, хуже, в прогон
 * без подтверждения. Теперь неизвестный флаг — ошибка вызова (exit 2), а
 * значение берётся только у флагов с аргументом; пропущенное значение — тоже
 * ошибка, а не `true`.
 *
 * @param {string[]} argv
 * @returns {{ command: string, sub: string, rest: string[], opts: Record<string, any>, error: string }}
 */
function parseArgs(argv) {
  const opts = {}
  const positional = []
  let error = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      for (const rest of argv.slice(i + 1)) positional.push(rest)
      break
    }
    if (arg.startsWith('--')) {
      const raw = arg.slice(2)
      const key = FLAG_ALIASES[raw] ?? raw
      if (VALUE_FLAGS.has(key)) {
        const value = argv[i + 1]
        if (value === undefined || value.startsWith('--')) {
          error = error || `флаг --${key} требует значения`
          continue
        }
        opts[key] = value
        i += 1
        continue
      }
      if (!BOOLEAN_FLAGS.has(key)) {
        error = error || `неизвестный флаг --${raw}`
        continue
      }
      opts[key] = true
      continue
    }
    if (arg.startsWith('-') && arg !== '-') {
      error = error || `неизвестный флаг ${arg}`
      continue
    }
    positional.push(arg)
  }
  const command = positional[0]
  if (command !== undefined && !KNOWN_COMMANDS.has(command)) {
    error = error || `неизвестная команда ${command}`
  }
  return { command, sub: positional[1], rest: positional.slice(2), opts, error }
}

/**
 * Выполнить пишущее CLI-действие под межпроцессным локом зеркала.
 *
 * Тот же лок, что у host-маршрутов и child-синхронизации: CLI и панель не
 * должны писать в зеркало одновременно. Занятый лок — понятный отказ с кодом
 * EX_TEMPFAIL (75), действие не начинается. Вложенный вызов (команда сама
 * внутри берёт лок) лок второй раз не берёт.
 *
 * @param {string} dshHome
 * @param {string} action
 * @param {() => Promise<any>} fn
 */
async function withCliLock(dshHome, action, fn) {
  const result = await withMirrorLock(dshHome, `cli:${action}`, fn, { waitMs: CLI_LOCK_WAIT_MS })
  if (result !== undefined && result !== null && result.busy === true) {
    console.log(result.message ?? 'зеркало занято другой операцией — повторите через минуту')
    console.log('ничего не изменено: дождитесь окончания синхронизации и повторите команду')
    process.exitCode = CLI_EXIT_BUSY
    return undefined
  }
  return result
}


function home(opts) {
  return resolveDshHome(opts.home)
}

async function cmdInit(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (opts.remote) config.remote = opts.remote
  if (opts.branch) config.branch = opts.branch
  if (opts.repo) config.repoDir = opts.repo
  if (opts.backend) {
    if (!['git', 'folder', 'yandex'].includes(opts.backend)) throw new Error('backend: git, folder или yandex')
    config.backend = opts.backend
  }
  if (opts['yandex-token']) config.yandexToken = String(opts['yandex-token']).trim()
  if (opts['yandex-path']) config.yandexPath = String(opts['yandex-path']).trim()
  if (config.backend === 'yandex' && !config.repoDir) config.repoDir = join(dshHome, 'dsh-sync', 'yandex-cache')
  if (opts.attachments) config.attachments = true
  if (config.backend === 'git') {
    // Только git-зеркало: облачные бэкенды держат в repoDir кеш без git.
    await ensureRepo({ repoDir: config.repoDir, branch: config.branch })
    if (config.remote) await setRemote(config.repoDir, config.remote)
  }
  await saveConfig(dshHome, config)
  console.log(`конфиг:     ${join(dshHome, 'dsh-sync.json')}`)
  console.log(`бэкенд:     ${config.backend}`)
  console.log(`зеркало:    ${config.repoDir}`)
  console.log(`remote:     ${config.remote || '(не задан)'}`)
  console.log(`ветка:      ${config.branch}`)
  console.log(`устройство: ${config.deviceId}`)
  if (config.backend === 'folder') {
    console.log('\nпапка зеркала должна синхронизироваться внешним клиентом (OneDrive, Яндекс.Диск, Syncthing)')
  }
}

async function cmdProject(sub, rest, opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)

  if (sub === 'add') {
    const id = normalizeProjectId(rest[0] ?? '')
    const path = typeof opts.path === 'string' ? opts.path.trim() : ''
    if (path === '') throw new Error('нужен --path <локальный путь проекта>')
    // P0-3: --pull-only — проект только принимается, push в него не отправляет.
    // На один локальный путь допустим один writable-проект; остальные могут
    // смотреть на тот же путь только как pull-only (проверка — validateProjects).
    const entry = { path, title: opts.title ?? id }
    if (opts['pull-only'] === true) entry.pullOnly = true
    config.projects[id] = entry
    validateProjects(config)
    await saveConfig(dshHome, config)
    console.log(`проект ${id} → ${path}${entry.pullOnly === true ? ' — только приём (pull-only)' : ''}`)
    return
  }

  if (sub === 'remove') {
    const id = normalizeProjectId(rest[0] ?? '')
    delete config.projects[id]
    await saveConfig(dshHome, config)
    console.log(`проект ${id} удалён`)
    return
  }

  if (Object.keys(config.projects).length === 0) {
    console.log('проекты не настроены: dsh-sync project add <id> --path <путь> [--pull-only]')
    return
  }
  console.log('проекты:')
  for (const [id, entry] of Object.entries(config.projects)) {
    const badge = entry?.pullOnly === true ? '  · только приём (pull-only)' : ''
    console.log(`  ${id.padEnd(24)} ${entry.path}${entry.title && entry.title !== id ? `  (${entry.title})` : ''}${badge}`)
  }
}

async function cmdDiagnostics(opts) {
  const dshHome = home(opts)
  let gitVersion = 'не найден'
  const probe = await git(dshHome, ['--version'], { allowFailure: true })
  if (probe.code === 0) gitVersion = probe.stdout.trim().replace(/^git version\s*/, '')
  const report = await collectDiagnostics(dshHome, { gitVersion })
  console.log(report)
  if (opts.save) {
    const dir = join(dshHome, 'dsh-sync')
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(dir, `diagnostics-${stamp}.txt`)
    await writeFile(file, `${report}\n`, 'utf8')
    console.log(`\nсохранено: ${file}`)
  }
}

async function cmdVerify(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (!config.repoDir || !existsSync(config.repoDir)) throw new Error('зеркало ещё не создано')
  const projectId = normalizeProjectId(opts.project || config.defaultProject || 'harness')
  const result = await verifyMirror({ repoDir: config.repoDir, projectId })
  console.log(formatVerifyReport(result))
  if (result.mismatched.length > 0) process.exitCode = 1
}
async function cmdDevice(sub, rest, opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (!config.repoDir || !existsSync(config.repoDir)) throw new Error('зеркало ещё не создано')

  if (sub === 'forget') {
    const id = rest[0]
    if (!id) throw new Error('укажите id устройства: dsh-sync device forget <id>')
    // Забывание устройства меняет метаданные зеркала и делает коммит — под локом.
    return withCliLock(dshHome, 'device-forget', async () => {
    const remote = await createRemote(config)
    await remote.sync()
    const meta = await readMeta(config.repoDir)
    for (const project of Object.values(meta.projects ?? {})) {
      if (project?.devices !== undefined) delete project.devices[id]
    }
    await writeMeta(config.repoDir, meta)
    const result = await remote.commit(`dsh-sync: forget device ${id}`)
    console.log(`устройство ${id} убрано из метаданных; коммит: ${result.committed ? 'создан' : 'нет изменений'}`)
    })
  }

  const remote = await createRemote(config)
  await remote.sync()
  const meta = await readMeta(config.repoDir)
  const devices = new Set()
  for (const project of Object.values(meta.projects ?? {})) {
    for (const id of Object.keys(project?.devices ?? {})) devices.add(id)
  }
  if (devices.size === 0) {
    console.log('в метаданных зеркала нет устройств')
    return
  }
  console.log('устройства в зеркале:')
  for (const id of [...devices].sort()) console.log(`  ${id}`)
}

/**
 * Свернуть историю старше N месяцев в один корневой коммит.
 * Нужный для роста репозитория случай: старые версии бинарных логов больше не
 * нужны, а места занимают много.
 */
async function cmdCompact(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const months = Number(opts.months ?? 36)
  if (!Number.isFinite(months) || months <= 0) throw new Error('--months должен быть положительным числом')
  if (config.backend === 'folder') throw new Error('для папки-бэкенда история не ведётся')
  if (!config.repoDir || !existsSync(config.repoDir)) throw new Error('зеркало ещё не создано')

  const cutoffMs = Date.now() - months * 30 * 24 * 60 * 60 * 1000
  const cutoff = new Date(cutoffMs).toISOString()
  const revList = await git(config.repoDir, ['rev-list', '-1', `--before=${cutoff}`, 'HEAD'], { allowFailure: true })
  const base = revList.stdout.trim()
  if (base === '') {
    console.log(`нечего сворачивать: все коммиты моложе ${months} мес.`)
    return
  }

  const tree = (await git(config.repoDir, ['rev-parse', `${base}^{tree}`])).stdout.trim()
  const root = (await git(config.repoDir, [
    '-c', 'user.name=dsh-sync', '-c', 'user.email=dsh-sync@localhost',
    'commit-tree', tree, '-m', `base: история до ${cutoff.slice(0, 10)} свёрнута`,
  ])).stdout.trim()

  console.log(`база (последний коммит старше отсечки): ${base.slice(0, 12)}`)
  console.log(`новый корневой коммит:                  ${root.slice(0, 12)}`)

  if (opts['dry-run']) {
    console.log('сухой прогон: ничего не изменено')
    return
  }

  // Перезапись истории зеркала — только под общим локом.
  return withCliLock(dshHome, 'compact', async () => {
  const rebased = await git(config.repoDir, ['rebase', '--onto', root, base, 'HEAD'], { allowFailure: true })
  if (rebased.code !== 0) {
    await git(config.repoDir, ['rebase', '--abort'], { allowFailure: true })
    throw new Error(`rebase не удался: ${(rebased.stderr || rebased.stdout).trim().slice(0, 300)}`)
  }

  await git(config.repoDir, ['gc', '--prune=now', '--quiet'], { allowFailure: true })
  console.log('история свёрнута. Чтобы обновить удалённый репозиторий, нужен force-push:')
  console.log(`  git -C "${config.repoDir}" push --force origin HEAD:${config.branch}`)
  })
}

/**
 * Починить логи, скопированные при конфликте: в копии новый идентификатор в
 * заголовке, а события называют исходную сессию, и DSH считает лог битым.
 */
/** Собрать хеши вложений, на которые ссылаются оставшиеся сессии. */
async function collectAttachmentReferences(sessions) {
  const references = new Set()
  for (const session of sessions) {
    if (typeof session.path !== 'string' || !existsSync(session.path)) continue
    let bytes
    try {
      bytes = await readFile(session.path)
    } catch {
      continue
    }
    for (const [start, end] of frameSlices(bytes).slice(1)) {
      try {
        const text = decodeFrame(bytes, start, end)
        for (const match of text.matchAll(/sha256:([0-9a-f]{64})/g)) references.add(match[1])
      } catch {
        // битый кадр не мешает остальным
      }
    }
  }
  return references
}

/** Удалить вложения, которые больше не нужны ни одной сессии. */
async function cmdPruneAttachments(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const sessions = await listLocalSessions(dshHome)
  const references = await collectAttachmentReferences(sessions)
  console.log(`ссылок в сессиях: ${references.size}, сессий просмотрено: ${sessions.length}`)

  const prune = async () => {
  const result = await pruneAttachments({
    home: dshHome,
    repoDir: config.repoDir,
    references,
    dryRun: opts['dry-run'] === true,
  })
  console.log(`удалено файлов: ${result.removed}, оставлено: ${result.kept}, объём: ${(result.bytes / 1024 / 1024).toFixed(1)} MB`)
  if (result.archive) console.log(`архив: ${result.archive}`)

  if (!opts['dry-run'] && result.removed > 0 && config.backend !== 'folder') {
    const remote = await createRemote(config)
    const commit = await remote.commit('dsh-sync: убраны неиспользуемые вложения')
    console.log(`зеркало: ${commit.committed ? 'коммит создан' : 'без изменений'}`)
  }
  }
  // Сухой прогон ничего не пишет — лок не нужен.
  return opts['dry-run'] ? prune() : withCliLock(dshHome, 'prune-attachments', prune)
}

async function cmdRepair(opts) {
  const dshHome = home(opts)
  const sessions = await listLocalSessions(dshHome)
  let fixed = 0
  let checked = 0

  for (const session of sessions) {
    if (typeof session.path !== 'string' || !existsSync(session.path)) continue
    checked += 1
    try {
      const bytes = await readFile(session.path)
      const result = repairLog(bytes)
      if (result.changed > 0) {
        if (!opts['dry-run']) {
          // Не writeFile поверх лога: обрыв посреди записи испортил бы сессию.
          // Атомарная запись + бэкап прежней версии `<лог>.bak-last`.
          const written = await writeFileAtomic(session.path, result.bytes, { backup: true })
          if (written?.backupPath) console.log(`  ${session.id}: бэкап ${written.backupPath}`)
        }
        fixed += 1
        console.log(`  ${session.id}: исправлено событий ${result.changed}${opts['dry-run'] ? ' (сухой прогон)' : ''}`)
      }
    } catch (error) {
      console.log(`  ${session.id}: не удалось проверить (${error instanceof Error ? error.message : String(error)})`)
      if (!opts['dry-run']) process.exitCode = 1
    }
  }

  console.log(`проверено сессий: ${checked}, исправлено: ${fixed}`)
  if (fixed > 0 && !opts['dry-run']) {
    console.log('теперь выполните dsh-sync push — исправления уедут в зеркало')
  }
}

async function cmdStatus(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const local = await listLocalSessions(dshHome)
  // Новые сессии получают умолчание рабочего пространства и в CLI.
  const modes = (await applyWorkspaceDefaults(dshHome)).modes
  const localModes = Object.values(modes.sessions).filter(mode => mode === 'local').length
  console.log(`устройство: ${config.deviceId}`)
  console.log(`бэкенд:     ${config.backend ?? 'git'}`)
  console.log(`зеркало:    ${config.repoDir}${existsSync(config.repoDir) ? '' : ' (ещё не создано)'}`)
  console.log(`remote:     ${config.remote || '(не задан)'}`)
  console.log(`режимы:     локальных ${localModes}, явных записей ${Object.keys(modes.sessions).length}`)
  const workspaceDefaults = Object.entries(modes.workspaces ?? {})
  if (workspaceDefaults.length > 0) {
    console.log(`умолчания пространств: ${workspaceDefaults.map(([id, mode]) => `${id}=${mode}`).join(', ')}`)
  }
  try {
    const lastRun = JSON.parse(await readFile(join(dshHome, 'dsh-sync', LAST_RUN_FILE), 'utf8'))
    if (lastRun?.at) {
      console.log(`последний запуск: ${lastRun.at} — ${lastRun.ok ? 'успешно' : 'ошибка'}: ${lastRun.message ?? ''}`)
    }
    if ((lastRun?.skippedLocal ?? 0) > 0) {
      console.log(`локальных сессий пропущено: ${lastRun.skippedLocal}${(lastRun.localMirrorProtected ?? 0) > 0 ? ` (копий в зеркале защищено: ${lastRun.localMirrorProtected})` : ''}`)
    }
    // P0-4: сколько логов при приёме не совпало с logHash (карантин проверки).
    const mismatched = Number(lastRun?.verify?.mismatchedCount ?? 0) || 0
    if (mismatched > 0) {
      console.log(`логов с расхождением logHash (не приняты, в карантине проверки): ${mismatched}`)
    }
  } catch {
    // истории ещё нет — не ошибка
  }
  console.log('')
  for (const [id, entry] of Object.entries(config.projects)) {
    const mine = sessionsOfProject(local, entry.path)
    const mirrored = existsSync(config.repoDir) ? await listMirrorSessions(config.repoDir, id) : []
    const localIds = new Set(mine.map(s => s.id))
    const mirrorIds = new Set(mirrored.map(s => s.id))
    const onlyLocal = mine.filter(s => !mirrorIds.has(s.id)).length
    const onlyMirror = mirrored.filter(s => !localIds.has(s.id)).length
    const badge = entry?.pullOnly === true ? '  · только приём (pull-only)' : ''
    console.log(`${id}  (${entry.path})${badge}`)
    console.log(`  локально: ${mine.length}, в зеркале: ${mirrored.length}, только локально: ${onlyLocal}, только в зеркале: ${onlyMirror}`)
  }
}

/**
 * Список удалённых сессий: причина, автор, срок карантина. Те же данные, что
 * показывает карточка «Удалённые» в панели.
 */
async function cmdDeleted(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const sessions = await listTombstones({
    home: dshHome,
    repoDir: config.repoDir,
    projects: config.projects ?? {},
  })
  if (sessions.length === 0) {
    console.log('удалённых сессий нет')
    return
  }
  console.log(`удалённых сессий: ${sessions.length} (карантин 30 дней)`)
  for (const entry of sessions) {
    const title = entry.title !== '' ? entry.title : entry.id
    const quarantine = entry.expired
      ? 'срок истёк'
      : entry.quarantined
        ? `ещё ${entry.remainingDays} дн.`
        : 'карантина нет'
    console.log(`  ${title}`)
    console.log(`    ${entry.id} · ${entry.at} · ${entry.reason}/${entry.by} · ${quarantine}`)
  }
  console.log('\nвосстановить: dsh-sync restore <id> или dsh-sync restore --all')
}

/**
 * Восстановить удалённые сессии: снять надгробие (reason=restored), вернуть
 * карантинную копию зеркала и локальную копию, закоммитить зеркало.
 */
async function cmdRestore(sub, rest, opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const ids = opts.all === true ? undefined : [sub, ...rest].filter(value => typeof value === 'string' && value !== '')
  if (opts.all !== true && ids.length === 0) throw new Error('укажите id сессии или --all')
  // Восстановление пишет локальные логи, надгробия и зеркало — под общим локом.
  return withCliLock(dshHome, 'restore', async () => {
  const remote = await createRemote(config)
  if (config.backend === 'git' && existsSync(config.repoDir)) {
    const clean = !(await hasChanges(config.repoDir))
    if (clean) {
      const synced = await remote.sync()
      if (synced === false) throw new Error('не удалось получить зеркало — повторите после синхронизации')
    }
  }
  const result = await restoreTombstones({
    home: dshHome,
    repoDir: config.repoDir,
    projects: config.projects ?? {},
    ids,
    deviceId: config.deviceId,
    by: 'owner',
  })
  console.log(`восстановлено: ${result.restored.length}`)
  for (const entry of result.restored) {
    console.log(`  ${entry.id} · зеркало: ${entry.mirror ? 'да' : 'нет'} · локально: ${entry.local ? 'да' : 'нет'}`)
  }
  for (const entry of result.failed) console.log(`  ${entry.id}: ${entry.message}`)
  for (const id of result.skipped) console.log(`  ${id}: пропущено (метка снята или карантин истёк)`)
  if (result.restored.length > 0) {
    try {
      const commit = await remote.commit(`dsh-sync: restore ${result.restored.length} session(s)`)
      console.log(`коммит: ${commit.committed ? 'создан' : 'нет изменений'}, push: ${commit.pushed ? 'да' : 'нет'}`)
    } catch (error) {
      console.log(`зеркало обновлено, но отправить не удалось: ${error instanceof Error ? error.message : String(error)}`)
    }
    console.log('перезапустите DSH, чтобы сессии появились в списке')
  }
  })
}

/** Подписи семи корзин плана — те же, что в интерфейсе. */
const PLAN_BUCKET_LABELS = {
  onlyLocal: 'только локально',
  onlyCloud: 'только в зеркале',
  same: 'одинаковые',
  localAhead: 'локально новее',
  cloudAhead: 'в зеркале новее',
  conflicts: 'расхождения',
  duplicates: 'дубли (лишние копии, останется каноническая)',
}

/**
 * `dsh-sync plan` — проверка без изменений: корзины и список удалений.
 * `dsh-sync push --dry-run` — тот же план плюс строка «к отправке»: сколько
 * реально уедет (только writable-проекты; pull-only не отправляется).
 * Сравнение идёт с локальной копией зеркала (сеть не используется).
 */
async function cmdPlan(opts, { pushDryRun = false } = {}) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (Object.keys(config.projects).length === 0) throw new Error('проекты не настроены: dsh-sync project add <id> --path <путь>')
  const plan = await buildPlan({ home: dshHome, config, project: opts.project })
  // Общие корзины считаются по всем проектам (приём идёт из любого зеркала),
  // но push отправляет только writable-проекты: «к отправке» — по pushCounts,
  // а вклад pull-only показываем отдельным пояснением.
  const sumBuckets = (counts) => PLAN_PUSH_BUCKETS.reduce((total, bucket) => total + (Number(counts?.[bucket] ?? 0) || 0), 0)
  const toPush = sumBuckets(plan.pushCounts)
  const pullOnlySkipped = sumBuckets(plan.pullOnlyCounts)
  console.log('проверка: ничего не изменено — это план, а не действие')
  if (pushDryRun) {
    console.log(`к отправке: ${toPush}${pullOnlySkipped > 0 ? ` (pull-only пропущено: ${pullOnlySkipped})` : ''}`)
  }
  for (const [bucket, label] of Object.entries(PLAN_BUCKET_LABELS)) {
    const count = plan.counts[bucket] ?? 0
    const size = plan.sizes[bucket] ?? 0
    console.log(`${label}: ${count}${size > 0 ? ` (${(size / 1024).toFixed(1)} КБ)` : ''}`)
  }
  if (!pushDryRun && pullOnlySkipped > 0) {
    console.log(`в pull-only не отправляется: ${pullOnlySkipped}`)
  }
  const deletions = plan.deletions ?? []
  if (deletions.length === 0) {
    console.log('удалений нет')
  } else {
    console.log(`\nудалений ждёт подтверждения: ${deletions.length}`)
    for (const item of deletions.slice(0, 20)) {
      const title = item.title !== undefined && item.title !== '' ? ` — ${item.title}` : ''
      console.log(`  ${item.id}${title} (${item.humanReason ?? item.reason})`)
    }
    if (deletions.length > 20) console.log(`  … ещё ${deletions.length - 20}`)
    console.log('применить: dsh-sync prune --confirm')
  }
  for (const warning of plan.warnings ?? []) console.log(`внимание: ${warning}`)
}

/**
 * `dsh-sync prune --confirm` — подтверждённое удаление из зеркала в карантин.
 * Без `--confirm` только подсказывает команду и ничего не трогает.
 */
async function cmdPrune(sub, rest, opts) {
  const dshHome = home(opts)
  if (opts.confirm !== true) {
    console.log('удаление из зеркала выполняется только с подтверждением: dsh-sync prune --confirm')
    console.log('сначала посмотрите план: dsh-sync plan')
    process.exitCode = 2
    return
  }
  const config = await loadConfig(dshHome)
  if (Object.keys(config.projects).length === 0) throw new Error('проекты не настроены: dsh-sync project add <id> --path <путь>')
  const ids = rest.filter(id => typeof id === 'string' && id.trim() !== '')
  return withCliLock(dshHome, 'prune', async () => {
  const result = await applyDeletions({
    home: dshHome,
    config,
    project: opts.project,
    confirm: true,
    ids: ids.length > 0 ? ids : undefined,
  })
  if (result.ok !== true) throw new Error(result.message ?? 'удаление не выполнено')
  // Журнал: ручное удаление с причиной и автором, как из панели.
  await recordRun(dshHome, {
    ok: true,
    at: new Date().toISOString(),
    action: 'prune',
    mode: 'cli',
    message: result.message ?? `перенесено в карантин: ${result.removed}`,
    removed: result.removed ?? 0,
    removedIds: (result.removedIds ?? []).slice(0, 100),
    removedReason: result.removedReason ?? '',
    reasons: result.reasons ?? ['manual'],
    by: result.by ?? ['owner'],
    removedDetails: result.removedDetails ?? [],
    committed: result.committed === true,
  })
  console.log(`перенесено в карантин: ${result.removed}`)
  for (const detail of (result.removedDetails ?? []).slice(0, 30)) {
    console.log(`  ${detail.id} — ${detail.reason}/${detail.by}`)
  }
  if ((result.removed ?? 0) > 0) {
    console.log(`коммит: ${result.committed ? 'создан' : 'нет изменений'}, push: ${result.pushedToRemote ? 'да' : 'нет'}`)
    console.log('вернуть можно командой: dsh-sync restore <id>')
  } else if (result.message !== undefined) {
    console.log(result.message)
  }
  })
}

/**
 * `dsh-sync duplicates` — только чтение: группы копий одной сессии с разными id
 * (локальный стор + зеркало + карантин) и канонический id каждой группы.
 * Ничего не удаляет и не меняет — убрать лишние копии можно из панели.
 */
async function cmdDuplicates(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (Object.keys(config.projects).length === 0) throw new Error('проекты не настроены: dsh-sync project add <id> --path <путь>')
  const report = await collectDuplicateGroups({ home: dshHome, config, project: opts.project })
  console.log('проверка дублей: ничего не изменено — это список, а не действие')
  if ((report.count ?? 0) === 0) {
    console.log(report.message)
    return
  }
  const size = Number(report.bytes ?? 0) || 0
  console.log(`групп: ${report.count}, лишних копий: ${report.duplicates ?? 0}${size > 0 ? ` (${(size / 1024).toFixed(1)} КБ)` : ''}`)
  for (const group of (report.groups ?? []).slice(0, 20)) {
    const children = Number(group.children ?? 0) || 0
    console.log(`\nгруппа (${group.match}${group.projectId !== undefined ? `, ${group.projectId}` : ''}): канонический ${group.canonicalId}${children > 0 ? `, детей: ${children}` : ''}`)
    for (const session of group.sessions ?? []) {
      const mark = session.canonical === true ? '=' : '-'
      const events = Number(session.events ?? 0) || 0
      console.log(`  ${mark} ${session.id} [${session.side ?? '?'}] событий: ${events}, ${(Number(session.sizeBytes ?? 0) || 0)} Б`)
    }
  }
  const shown = Math.min(report.groups?.length ?? 0, 20)
  if ((report.count ?? 0) > shown) console.log(`\n… ещё групп: ${report.count - shown}`)
  console.log('\nубрать лишние копии в карантин: панель «Синхронизация сессий» → «Найти дубли» → «Убрать дубли в карантин»')
  for (const warning of report.warnings ?? []) console.log(`внимание: ${warning}`)
}

/** Подпись причины назначения владельца для человека. */
function ownerReasonText(entry) {
  const paths = (entry?.evidence ?? []).map(item => item.path).filter(path => path !== '')
  if (entry?.reason === 'first-local') {
    return `создана здесь (первое появление в зеркале${paths.length > 0 ? `: ${paths.join(', ')}` : ''})`
  }
  if (entry?.reason === 'local-sidecar') {
    return `в зеркале локальный путь${paths.length > 0 ? ` ${paths.join(', ')}` : ''}`
  }
  if (entry?.reason === 'local-new') return 'локальная, копии в зеркале ещё нет'
  return entry?.reason ?? 'неизвестно'
}

/**
 * `dsh-sync rules owners [--apply] [--json]` — назначить `ownerDevice` всем
 * локальным сессиям, не трогая импортированные с другой машины (у них в
 * `session.json` чужой `path`). Без `--apply` — только план, ничего не пишет.
 */
async function cmdRules(sub, rest, opts) {
  if (sub !== 'owners') {
    console.log('использование: dsh-sync rules owners [--apply] [--json]')
    console.log('  без --apply — только план (ничего не изменено); --apply — бэкап и запись правил')
    process.exitCode = 2
    return
  }
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (Object.keys(config.projects ?? {}).length === 0) {
    throw new Error('проекты не настроены: dsh-sync project add <id> --path <путь>')
  }
  const apply = opts.apply === true || opts.confirm === true
  // `--apply` пишет правила и копию в зеркало — под общим локом; план только читает.
  const migrate = () => migrateOwnerRules({ home: dshHome, config, apply })
  const result = apply ? await withCliLock(dshHome, 'rules-owners', migrate) : await migrate()
  if (result === undefined) return
  if (opts.json === true) {
    console.log(JSON.stringify(result))
    return
  }
  console.log(`владельцы сессий: ${apply ? 'применено' : 'план (ничего не изменено)'}`)
  console.log(`устройство:    ${config.deviceId}`)
  if (result.firstSeenUnavailable === true) {
    console.log('внимание: история git зеркала недоступна — создатель не определяется;')
    console.log('         сессии со смешанными/чужими путями не назначаются (ambiguous)')
  } else {
    console.log('создатель:     по первому появлению в истории зеркала')
  }
  console.log(`локально:      ${result.total}`)
  console.log(`к назначению:  ${result.planned}`)
  console.log(`пропущено чужих (импорт): ${result.skippedForeign}`)
  if ((result.skippedAmbiguous ?? 0) > 0) console.log(`пропущено неоднозначных (своя+чужая копия, нет истории): ${result.skippedAmbiguous}`)
  console.log(`уже с владельцем: ${result.alreadyOwned}`)
  for (const entry of (result.entries ?? []).slice(0, 100)) {
    console.log(`  ${entry.id} — владелец ${entry.ownerDevice} (${ownerReasonText(entry)})`)
  }
  if ((result.planned ?? 0) > 100) console.log(`  … ещё ${result.planned - 100}`)
  for (const item of (result.foreign ?? []).slice(0, 20)) {
    const paths = (item.evidence ?? []).map(evidence => evidence.path).filter(path => path !== '')
    console.log(`  ${item.id} — импорт с другой машины, не трогаем${paths.length > 0 ? ` (${paths.join(', ')})` : ''}`)
  }
  if ((result.skippedForeign ?? 0) > 20) console.log(`  … ещё чужих: ${result.skippedForeign - 20}`)
  for (const item of (result.ambiguous ?? []).slice(0, 20)) {
    const paths = (item.evidence ?? []).map(evidence => evidence.path).filter(path => path !== '')
    console.log(`  ${item.id} — неоднозначно (своя и чужая копии), не трогаем${paths.length > 0 ? ` (${paths.join(', ')})` : ''}`)
  }
  if ((result.skippedAmbiguous ?? 0) > 20) console.log(`  … ещё неоднозначных: ${result.skippedAmbiguous - 20}`)
  if (apply) {
    console.log(`назначено владельцев: ${result.assigned}`)
    if (result.backup !== null) console.log(`бэкап правил: ${result.backup}`)
    console.log(`копия правил в зеркале: ${result.profileWritten ? 'обновлена' : 'не обновлена'}`)
  } else {
    console.log('\nничего не записано. применить: dsh-sync rules owners --apply')
  }
}

/**
 * `dsh-sync gc [--apply] [--json]`: уборка старых бэкапов и карантина.
 *
 * Без `--apply` — только план: ничего не удаляется и не создаётся. С `--apply`
 * удаляются каталоги старше `gc.backupDays`/`gc.quarantineDays`, сначала
 * пишется манифест `dsh-sync/gc/gc-<stamp>.json`. Сессии, зеркало и важные
 * json не трогаются никогда (см. lib/gc.mjs).
 */
async function cmdGc(opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const settings = gcSettings(config)
  const apply = opts.apply === true
  const result = apply
    ? await applyGc({ home: dshHome, ...settings })
    : await planGc({ home: dshHome, ...settings })

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
    return
  }

  const mib = (bytes) => (Number(bytes || 0) / (1024 * 1024)).toFixed(1).replace('.', ',')
  const money = (bytes) => `${mib(bytes)} МиБ`
  console.log(apply ? 'уборка старых бэкапов и карантина' : 'уборка старых бэкапов и карантина (план, ничего не удаляется)')
  if (settings.enabled === false) {
    console.log('  выключено: gc.enabled = false в dsh-sync.json')
    console.log('  включить: "gc": { "enabled": true, "backupDays": 30, "quarantineDays": 30 }')
    return
  }
  const describe = (label, group) => {
    const days = Number(group?.days ?? 0)
    if (days === 0) {
      console.log(`  ${label}: не трогаем (срок 0)`)
      return
    }
    console.log(`  ${label}: ${group?.candidates ?? 0} каталог(ов), ${money(group?.bytes)}, старше ${days} дн.`)
  }
  describe('бэкапы', result.groups?.backups)
  describe('карантин', result.groups?.deleted)

  if (result.candidates === 0) {
    console.log(apply ? 'удалено: 0 — убирать нечего' : 'к удалению: 0 — убирать нечего')
    return
  }
  const activeDays = [result.groups?.backups?.days ?? 0, result.groups?.deleted?.days ?? 0].filter(days => days > 0)
  const minDays = activeDays.length === 0 ? 0 : Math.min(...activeDays)
  if (!apply) {
    console.log(`к удалению ${result.candidates}, ${money(result.bytes)}; старше ${minDays} дней`)
    if (result.oldest) console.log(`самый старый: ${result.oldest}`)
    for (const item of (result.items ?? []).slice(0, 10)) {
      console.log(`  ${item.kind === 'backup' ? 'бэкап' : 'карантин'} ${item.name} — ${item.ageDays} дн., ${money(item.bytes)}`)
    }
    if ((result.items?.length ?? 0) > 10) console.log(`  … ещё ${result.candidates - 10}`)
    if (result.truncated === true) console.log(`  (список ограничен ${result.items?.length ?? 0} из ${result.candidates})`)
    console.log('\nничего не удалено. применить: dsh-sync gc --apply')
    return
  }
  console.log(`удалено каталогов: ${result.removed}, освобождено ${money(result.freedBytes)}`)
  if (result.errors.length > 0) {
    for (const error of result.errors.slice(0, 20)) console.log(`  ошибка (${error.kind}: ${error.name ?? error.path}): ${error.message}`)
    console.log(`ошибок: ${result.errors.length}`)
  }
  if (result.backupManifest) console.log(`манифест: ${result.backupManifest}`)
}

/** Человеческий размер для отчёта об удалении. */
function bytesText(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} Б`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} КБ`
  return `${(value / 1024 / 1024).toFixed(1)} МБ`
}

/** Детали по видам копий: «где хранилось». */
const DELETE_KIND_LABELS = {
  'local-session': 'локальная сессия',
  'local-quarantine': 'локальный архив удалённых',
  'mirror-session': 'рабочая копия зеркала',
  'mirror-session-conflict': 'конфликтная копия зеркала',
  'mirror-quarantine': 'карантин зеркала (_deleted)',
  'replica-session': 'резервная копия',
  'replica-quarantine': 'карантин резерва',
  'backup': 'бэкап',
  'backup-dir': 'каталог бэкапа',
  attachment: 'вложение',
}

/** Сколько копий какого вида удалено — одной строкой. */
function kindSummary(counts = {}) {
  return Object.entries(counts)
    .filter(([, count]) => Number(count) > 0)
    .map(([kind, count]) => `${DELETE_KIND_LABELS[kind] ?? kind}: ${count}`)
    .join(', ')
}

/** Отчёт по плану удаления «навсегда» (общий для dry-run и действия). */
function printDeletePlan(plan, opts) {
  if (opts.json === true) return
  if (plan.ok !== true) {
    console.log(plan.message ?? 'нечего удалять')
    return
  }
  console.log(`к удалению навсегда: сессий ${plan.ids.length}${plan.children.length > 0 ? ` (из них субагентов: ${plan.children.length})` : ''}`)
  for (const group of plan.groups ?? []) {
    console.log(`  группа ${group.parent}: детей ${group.children.length}, всего ${group.size}`)
  }
  for (const row of plan.sessions ?? []) {
    const title = row.title !== '' ? ` — ${row.title}` : ''
    const bytes = row.locations.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
    console.log(`  ${row.id}${title}: копий ${row.locations.length} (${bytesText(bytes)})`)
    for (const location of row.locations) {
      console.log(`    ${DELETE_KIND_LABELS[location.kind] ?? location.kind}: ${location.path}`)
    }
  }
  console.log(`итого: объектов ${plan.locations.length} (${bytesText(plan.totalBytes)}), вложений к удалению: ${plan.attachments.delete.length} (${bytesText(plan.attachments.delete.reduce((sum, item) => sum + item.bytes, 0))})`)
  if (plan.attachments.keep.length > 0) {
    const shared = plan.attachments.keep.filter(item => item.refs > 0).length
    console.log(`вложений оставлено: ${plan.attachments.keep.length}${shared > 0 ? ` (из них общих со ссылками: ${shared})` : ''} — пересчёт ссылок, объекты не тронуты`)
  }
  const uniqueBranches = Array.isArray(plan.uniqueBranches) ? plan.uniqueBranches : []
  if (uniqueBranches.length > 0) {
    console.log(`ветки с уникальными событиями: ${uniqueBranches.length}`)
    for (const branch of uniqueBranches) {
      const title = typeof branch.title === 'string' && branch.title !== '' ? ` — ${branch.title}` : ''
      console.log(`  ${branch.id}${title}: ${branch.uniqueEvents} уник. событий из ${branch.events}; остаётся: ${branch.comparedWith.join(', ')}`)
    }
    console.log('  удаление уничтожит эти события: --archive-unique — сохранить логи веток в архив и удалить; --allow-unique — удалить без архива')
  }
  for (const warning of plan.warnings ?? []) console.log(`внимание: ${warning}`)
}

/** Отчёт о выполненном удалении «навсегда». */
function printDeleteReport(report, opts) {
  if (opts.json === true) return
  if (report.ok !== true && report.code === 'confirm-required') {
    printDeletePlan(report.plan, opts)
    return
  }
  if (report.busy === true) {
    console.log(report.message ?? 'зеркало занято — повторите через минуту')
    return
  }
  if (report.ok !== true && (report.code === 'delete/unique-branch' || report.code === 'delete/archive-failed')) {
    console.log(report.message)
    if (report.code === 'delete/unique-branch') {
      console.log('  --archive-unique — сохранить логи веток в ~/.dsh/dsh-sync/unique-branch-archive и повторить удаление')
      console.log('  --allow-unique — удалить без архива (безвозвратно)')
    }
    for (const warning of report.warnings ?? []) console.log(`внимание: ${warning}`)
    return
  }
  console.log(`удалено навсегда: объектов ${report.removed} (${bytesText(report.removedBytes)})`)
  if (report.removedIds?.length > 0) console.log(`сессии: ${report.removedIds.join(', ')}`)
  const summary = kindSummary(report.removedByKind)
  if (summary !== '') console.log(`где: ${summary}`)
  const attachments = report.attachments ?? {}
  if ((attachments.removed ?? 0) > 0) console.log(`вложений удалено: ${attachments.removed} (${bytesText(attachments.bytes)})`)
  if ((attachments.keptShared ?? 0) > 0) console.log(`общих вложений оставлено: ${attachments.keptShared} (есть ссылки у других сессий)`)
  if (report.mirrorCommit !== undefined) {
    console.log(`зеркало: коммит ${report.mirrorCommit.committed ? 'создан' : 'нет изменений'}${report.mirrorCommit.pushed ? ', отправлен' : ''}`)
  }
  for (const failure of report.failed ?? []) console.log(`ошибка: ${failure.path ?? ''} — ${failure.message}`)
  if ((report.failedCount ?? 0) > 0) console.log(`ошибок: ${report.failedCount} — повторное действие доведёт удаление до конца`)
  for (const warning of report.warnings ?? []) console.log(`внимание: ${warning}`)
  if (report.archivedUnique?.dir) console.log(`архив уникальных веток: ${report.archivedUnique.dir}`)
  if (report.journal !== undefined) console.log(`журнал: ${report.journal}`)
  console.log('')
  console.log(`история: ${GIT_HISTORY_WARNING}`)
  console.log('восстановить эти сессии нельзя; у других устройств копии удалит скрытый журнал удалений')
}

/**
 * `dsh-sync delete <id...> [--confirm] [--json]` — «удалить навсегда».
 *
 * Без `--confirm` показывает план (где лежат копии и сколько байт) и ничего не
 * трогает. С `--confirm` удаляет локально, ставит метки удаления, чистит зеркало
 * (рабочую копию и все `_deleted`), резерв, локальный архив, бэкапы, вложения.
 * Родитель тянет за собой субагентов.
 */
async function cmdDelete(sub, rest, opts) {
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  const requested = normalizeDeleteIds([
    ...(typeof sub === 'string' && sub !== '' ? [sub] : []),
    ...(Array.isArray(rest) ? rest : []),
    ...(typeof opts.id === 'string' ? [opts.id] : []),
  ])
  if (requested.length === 0) {
    console.log('использование: dsh-sync delete <session-id...> [--confirm] [--json]')
    console.log('  без --confirm — только план (где лежат копии, сколько байт), ничего не изменено')
    process.exitCode = 2
    return
  }
  if (opts.confirm !== true) {
    const plan = await planPermanentDelete({ home: dshHome, config, ids: requested, deviceId: config.deviceId })
    if (opts.json === true) {
      console.log(JSON.stringify({ ok: true, dryRun: true, plan }))
      return
    }
    console.log('проверка «удалить навсегда»: ничего не изменено — это план, а не действие')
    printDeletePlan(plan, {})
    if (plan.ok === true && plan.ids.length > 0) console.log('\nприменить: dsh-sync delete <id...> --confirm')
    return
  }
  // «Удалить навсегда» меняет локальные копии, метки и зеркало — под общим
  // локом, чтобы не пересечься с синхронизацией.
  return withCliLock(dshHome, 'delete', async () => {
  // Свежий план + planId (TTL 10 минут): подтверждение не может удалить id,
  // которых не было в пересчитанном плане.
  const planned = await planPermanentDelete({ home: dshHome, config, ids: requested, deviceId: config.deviceId })
  const report = await applyDeleteEverywhere({
    home: dshHome,
    config,
    ids: requested,
    confirm: true,
    planId: planned.planId,
    requirePlanId: true,
    syncMirror: true,
    deviceId: config.deviceId,
    by: 'owner',
    archiveUnique: opts['archive-unique'] === true,
    allowUnique: opts['allow-unique'] === true,
  })
  if (opts.json === true) {
    console.log(JSON.stringify(report))
  } else {
    printDeleteReport(report, {})
  }
  if (report.ok !== true && report.busy !== true && report.code !== 'confirm-required') process.exitCode = 1
  })
}

/**
 * `dsh-sync secondary prune [--confirm] [--json]` — чистка резервного канала:
 * каталоги сессий, которых нет в зеркале или которые в зеркале уже удалены.
 * Без `--confirm` — только список и байты.
 */
async function cmdSecondary(sub, rest, opts) {
  if (sub !== 'prune') {
    console.log('использование: dsh-sync secondary prune [--confirm] [--allow-only-copy] [--json]')
    console.log('  без --confirm — только список лишних каталогов резерва, ничего не изменено')
    console.log('  --allow-only-copy — разрешить удаление единственных копий (только осознанно)')
    process.exitCode = 2
    return
  }
  const dshHome = home(opts)
  const config = await loadConfig(dshHome)
  if (opts.confirm !== true) {
    const plan = await collectSecondaryPrunePlan({ home: dshHome, config })
    if (opts.json === true) {
      console.log(JSON.stringify(plan))
      return
    }
    console.log('проверка резерва: ничего не изменено — это план, а не действие')
    if (plan.message !== undefined) {
      console.log(plan.message)
      return
    }
    if (plan.count === 0) {
      console.log('лишних каталогов в резерве нет')
      for (const warning of plan.warnings ?? []) console.log(`внимание: ${warning}`)
      return
    }
    console.log(`лишних каталогов: ${plan.count} (${bytesText(plan.totalBytes)})`)
    for (const item of plan.items.slice(0, 50)) {
      const reason = item.reason === 'tombstoned'
        ? 'в зеркале помечен удалённым'
        : item.reason === 'only-replica'
          ? 'ЕДИНСТВЕННАЯ КОПИЯ — нет ни в зеркале, ни локально'
          : 'нет в зеркале (локально есть)'
      console.log(`  ${item.id} — ${reason}, ${bytesText(item.bytes)}: ${item.path}`)
    }
    if (plan.items.length > 50) console.log(`  … ещё ${plan.items.length - 50}`)
    if ((plan.onlyReplica ?? 0) > 0) {
      console.log(`внимание: единственных копий ${plan.onlyReplica} — после --confirm восстановить их будет неоткуда`)
    }
    for (const warning of plan.warnings ?? []) console.log(`внимание: ${warning}`)
    console.log('\nприменить: dsh-sync secondary prune --confirm')
    if ((plan.onlyReplica ?? 0) > 0) console.log('для единственных копий добавьте: --allow-only-copy')
    return
  }
  // Чистка резерва меняет каталоги и метаданные зеркала — под общим локом.
  return withCliLock(dshHome, 'secondary-prune', async () => {
  const report = await applySecondaryPrune({
    home: dshHome,
    config,
    confirm: true,
    deviceId: config.deviceId,
    allowOnlyCopy: opts['allow-only-copy'] === true,
  })
  if (opts.json === true) {
    console.log(JSON.stringify(report))
  } else {
    if (report.busy === true) {
      console.log(report.message ?? 'зеркало занято — повторите через минуту')
      return
    }
    if (report.code === 'confirm-required' || report.code === 'only-replica-required' || report.code === 'prune/blocked') {
      console.log(report.message ?? 'нужно подтверждение')
      process.exitCode = 1
      return
    }
    console.log(`резерв: удалено каталогов ${report.removed} (${bytesText(report.removedBytes)})`)
    for (const item of (report.removedDetails ?? []).slice(0, 30)) console.log(`  ${item.path}`)
    for (const failure of report.failed ?? []) console.log(`ошибка: ${failure.path ?? ''} — ${failure.message}`)
    if (report.commit !== undefined) console.log(`резерв: коммит ${report.commit.committed ? 'создан' : 'нет изменений'}`)
    for (const warning of report.warnings ?? []) console.log(`внимание: ${warning}`)
  }
  if (report.ok !== true && report.busy !== true) process.exitCode = 1
  })
}

/**
 * `dsh-sync privacy [--json]` — прочитать зеркало и показать, куда уходят
 * данные и не похоже ли что-то в профиле/служебных файлах на секрет.
 */
async function cmdPrivacy(opts) {
  const report = await auditPrivacy({ home: home(opts) })
  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2))
    if (report.ok !== true) process.exitCode = 1
    return
  }
  console.log('Аудит приватности dsh-sessions')
  console.log(`Хранилище: ${report.mirror.label}`)
  console.log(`Зеркало: ${report.mirror.dir}${report.mirror.exists ? '' : ' (ещё не создано)'}`)
  console.log(`Резерв: ${report.secondary === null ? 'не настроен' : report.secondary.label}`)
  console.log(`В зеркале: файлов ${report.counts.totalFiles}; сессий ${report.counts.sessionFiles}; вложений ${report.counts.attachmentFiles}; профиль ${report.counts.profileFiles}`)
  console.log(`Синхронизируется: сессии; вложения — ${report.layers.attachments ? 'включены' : 'выключены'}; профиль — ${report.layers.profile ? 'включён' : 'выключен'}; workspace — ${report.layers.workspace ? 'включён' : 'выключен'}`)
  console.log('Пароли, OAuth-токены и credential store плагин в зеркало не отправляет.')
  console.log('Шифрование содержимого: нет — сессии и вложения лежат в хранилище открытым текстом. Нужен приватный репозиторий/папка.')
  console.log(`Проверено файлов: ${report.scannedFiles}; локальных значений секретов сверено: ${report.checkedLocalSecretValues}`)
  for (const note of report.notes) console.log(`  примечание: ${note}`)
  for (const warning of report.warnings) console.log(`  внимание: ${warning}`)
  if (report.findings.length === 0) {
    console.log('Результат: подозрительных файлов и секретов в проверенных файлах зеркала не найдено.')
    return
  }
  console.log(`Результат: найдено проблем — ${report.findings.length}; проверьте файлы ниже (значения секретов не печатаются):`)
  for (const finding of report.findings) console.log(`  ${finding.path}: ${finding.message}`)
  process.exitCode = 1
}

/**
 * `dsh-sync export [--out <zip>] [--project <id>] [--no-attachments|--all-attachments]`
 * — переносимый локальный архив без сети и без плагина для чтения.
 */
async function cmdExport(opts) {
  const dshHome = home(opts)
  // Пароль не принимается аргументом (он остался бы в истории процессов) —
  // только из окружения. Он не печатается и не пишется в архив.
  const passphrase = typeof process.env.DSH_ARCHIVE_PASSPHRASE === 'string' ? process.env.DSH_ARCHIVE_PASSPHRASE : ''
  if (opts.encrypt === true && passphrase === '') {
    console.error('для --encrypt задайте пароль в переменной окружения DSH_ARCHIVE_PASSPHRASE')
    process.exitCode = CLI_EXIT_USAGE
    return
  }
  const result = await exportSessionArchive({
    home: dshHome,
    outPath: opts.out,
    project: typeof opts.project === 'string' ? opts.project : '',
    attachments: opts['no-attachments'] === true ? 'none' : (opts['all-attachments'] === true ? 'all' : 'referenced'),
    passphrase: opts.encrypt === true ? passphrase : '',
  })
  if (opts.json === true) {
    console.log(JSON.stringify({
      ok: result.ok,
      path: result.path,
      encrypted: result.encrypted === true,
      archiveBytes: result.archiveBytes,
      files: result.files,
      sessions: result.sessions,
      attachments: result.attachments,
      attachmentMissing: result.attachmentMissing,
      workspaceIncluded: result.workspaceIncluded,
      manifest: result.manifest,
    }, null, 2))
    return
  }
  console.log(`архив: ${result.path}`)
  if (result.encrypted === true) console.log('шифрование: включено (AES-256-GCM, ключ из пароля через scrypt); пароль не сохраняется')
  console.log(`файлов: ${result.files}; сессий: ${result.sessions}; вложений: ${result.attachments}; размер: ${(result.archiveBytes / 1048576).toFixed(1)} MB`)
  console.log(`workspace.json: ${result.workspaceIncluded ? 'включён' : 'не найден'}; manifest: ${result.manifest.files.length} файлов с SHA-256`)
  if (result.attachmentMissing > 0) console.log(`внимание: не найдено вложений, упомянутых в логах: ${result.attachmentMissing}`)
  console.log(`проверить: dsh-sync import "${result.path}" --to <каталог DSH>`)
  console.log(`восстановить: dsh-sync import "${result.path}" --to <каталог DSH> --apply`)
}

/** `dsh-sync import <zip> [--to <каталог DSH>] [--apply] [--overwrite]` */
async function cmdImportArchive(sub, rest, opts) {
  const archivePath = (typeof sub === 'string' && sub !== '' ? sub : rest[0]) ?? ''
  if (archivePath === '') {
    console.error('укажите zip: dsh-sync import <файл.zip> [--to <каталог DSH>] [--apply]')
    process.exitCode = CLI_EXIT_USAGE
    return
  }
  const targetHome = typeof opts.to === 'string' && opts.to !== '' ? opts.to : home(opts)
  const passphrase = typeof process.env.DSH_ARCHIVE_PASSPHRASE === 'string' ? process.env.DSH_ARCHIVE_PASSPHRASE : ''
  const result = await importSessionArchive({
    archivePath,
    targetHome,
    apply: opts.apply === true,
    overwrite: opts.overwrite === true,
    passphrase,
  })
  if (opts.json === true) {
    console.log(JSON.stringify(result, null, 2))
    if (result.ok !== true) process.exitCode = 1
    return
  }
  if (result.ok !== true) {
    console.log(result.message ?? 'архив не прошёл проверку')
    for (const problem of (result.problems ?? []).slice(0, 20)) console.log(`  ${problem}`)
    if ((result.problems ?? []).length > 20) console.log(`  … и ещё ${result.problems.length - 20}`)
    process.exitCode = 1
    return
  }
  console.log(result.message)
  if (result.encrypted === true) console.log('архив зашифрован; расшифровка выполнена во временный файл, пароль не сохраняется')
  const manifest = result.manifest
  console.log(`архив: сессий ${manifest.counts?.sessions ?? '?'}, вложений ${manifest.counts?.attachments ?? '?'}, файлов ${manifest.counts?.files ?? '?'}; создан ${manifest.createdAt ?? '?'}`)
  if (result.dryRun === true) {
    console.log(`будет записано файлов: ${result.plannedWrites.length}; уже есть и будет пропущено: ${result.skippedExisting.length}`)
    for (const path of result.plannedWrites.slice(0, 12)) console.log(`  + ${path}`)
    if (result.plannedWrites.length > 12) console.log(`  … и ещё ${result.plannedWrites.length - 12} файлов`)
    if (result.skippedExisting.length > 0) console.log(`существующие файлы не перезаписываются; для замены добавьте --overwrite`)
    return
  }
  if (result.workspaceAlternate !== undefined && result.workspaceAlternate !== '') {
    console.log(`workspace.json уже был — версия из архива сохранена рядом: ${result.workspaceAlternate}`)
  }
  if ((manifest.missingAttachments ?? []).length > 0) {
    console.log(`внимание: при экспорте не нашлись вложения: ${manifest.missingAttachments.length} (см. manifest.json)`)
  }
  console.log(`каталог восстановления: ${result.targetHome}; перезапустите DSH, чтобы сессии появились в списке`)
}

/** Справка CLI: список команд и общих флагов. */
function printUsage() {
  console.log('использование:')
  console.log('  dsh-sync init --backend git|folder|yandex|webdav --repo <каталог> [--remote <git-url>] [--branch main]')
  console.log('  dsh-sync project add <id> --path <локальный путь> [--title <название>] [--pull-only]')
  console.log('  dsh-sync project list | remove <id> — --pull-only: проект только принимается')
  console.log('  dsh-sync status')
  console.log('  dsh-sync diagnostics [--save]')
  console.log('  dsh-sync verify [--project <id>] — сверить логи зеркала с logHash')
  console.log('  dsh-sync device list | forget <id>')
  console.log('  dsh-sync compact [--months 36] [--dry-run]')
  console.log('  dsh-sync repair [--dry-run]')
  console.log('  dsh-sync prune-attachments [--dry-run]')
  console.log('  dsh-sync push [--project <id>] [--dry-run] — без удалений; --dry-run показывает план')
  console.log('  dsh-sync pull [--project <id>] [--dry-run]')
  console.log('  dsh-sync plan [--project <id>] — проверить без изменений (семь корзин и удаления)')
  console.log('  dsh-sync duplicates [--project <id>] — найти дубли без изменений (канонический id и лишние копии)')
  console.log('  dsh-sync prune --confirm [--project <id>] — применить удаления из плана в карантин')
  console.log('  dsh-sync delete <id...> [--confirm] — удалить навсегда: локально, зеркало, _deleted, резерв,')
  console.log('                             вложения, карантины, бэкапы; без --confirm — только план')
  console.log('                             уникальные ветки: --archive-unique (сначала архив) или --allow-unique (без архива)')
  console.log('  dsh-sync export [--out <zip>] [--project <id>] [--no-attachments|--all-attachments] [--encrypt]')
  console.log('                             --encrypt: пароль из DSH_ARCHIVE_PASSPHRASE, ZIP шифруется AES-256-GCM/scrypt')
  console.log('                             — локальный архив: сессии, вложения, workspace, manifest SHA-256;')
  console.log('                               по умолчанию вложения только из экспортируемых сессий')
  console.log('  dsh-sync import <zip> [--to <каталог DSH>] [--apply] [--overwrite] (пароль зашифрованного архива — DSH_ARCHIVE_PASSPHRASE)')
  console.log('                             — проверить архив (без --apply) или восстановить отсутствующие файлы')
  console.log('  dsh-sync privacy [--json]   — аудит: куда уходят данные и нет ли секретов в зеркале')
  console.log('  dsh-sync secondary prune [--confirm] — лишние каталоги резерва (нет в зеркале/удалены)')
  console.log('  dsh-sync deleted — список удалённых сессий в карантине')
  console.log('  dsh-sync restore <id> | --all — вернуть сессию из карантина')
  console.log('  dsh-sync rules owners [--apply] [--json] — назначить владельца локальным сессиям')
  console.log('                             (импортированные с другой машины не трогаются; без --apply — план)')
  console.log('  dsh-sync gc [--apply] [--json] — старые бэкапы и карантин по сроку (без --apply — план)')
  console.log('')
  console.log('общие ключи: --home <каталог DSH> (по умолчанию $DSH_HOME или ~/.dsh)')
  console.log('пишущие команды берут общий лок зеркала: если синхронизация идёт,')
  console.log('команда ждёт и при занятости выходит с кодом 75 (EX_TEMPFAIL), ничего не меняя')
  console.log('')
  console.log('примеры:')
  console.log('  dsh-sync init --backend git --remote git@github.com:me/dsh-sessions.git')
  console.log('  dsh-sync init --backend folder --repo "C:\\Users\\me\\YandexDisk\\dsh-sync"')
  console.log('  dsh-sync project add myproject --path "C:\\work\\my-project"')
  console.log('  dsh-sync project add harness --path "J:\\Harness" --pull-only')
}

async function main() {
  const { command, sub, rest, opts, error } = parseArgs(process.argv.slice(2))
  const dshHome = home(opts)

  // Ошибка вызова (неизвестный флаг/команда): ничего не запускаем, exit 2.
  if (error !== '') {
    console.error(`ошибка: ${error}`)
    if (command === undefined || command === 'help') printUsage()
    else console.error('подсказка: dsh-sync help')
    process.exitCode = CLI_EXIT_USAGE
    return
  }
  if (opts.help === true || command === 'help') {
    printUsage()
    return
  }
  if (opts.version === true || command === 'version') {
    const packageJson = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
    console.log(packageJson.version ?? 'неизвестно')
    return
  }

  if (command === 'export') return cmdExport(opts)
  if (command === 'import') return cmdImportArchive(sub, rest, opts)
  if (command === 'privacy') return cmdPrivacy(opts)
  if (command === 'init') return cmdInit(opts)
  if (command === 'project') return cmdProject(sub, rest, opts)
  if (command === 'deleted') return cmdDeleted(opts)
  if (command === 'restore') return cmdRestore(sub, rest, opts)
  if (command === 'plan') return cmdPlan(opts)
  if (command === 'duplicates') return cmdDuplicates(opts)
  if (command === 'prune') return cmdPrune(sub, rest, opts)
  if (command === 'delete' || command === 'delete-everywhere') return cmdDelete(sub, rest, opts)
  if (command === 'secondary') return cmdSecondary(sub, rest, opts)
  if (command === 'rules') return cmdRules(sub, rest, opts)
  if (command === 'gc') return cmdGc(opts)

  if (command === 'push' || command === 'pull') {
    const config = await loadConfig(dshHome)
    if (Object.keys(config.projects).length === 0) throw new Error('проекты не настроены: dsh-sync project add <id> --path <путь>')
    if (command === 'push') {
      // `--dry-run` показывает тот же план, что и `dsh-sync plan` (общий модуль
      // планирования, ничего не меняется и не удаляется), плюс строку «к
      // отправке»: push шлёт только writable-проекты, pull-only пропускается.
      if (opts['dry-run']) return cmdPlan(opts, { pushDryRun: true })
      // push ничего не удаляет из зеркала: только добавляет и обновляет.
      // Под общим локом зеркала: CLI, панель и child-синхронизация не пишут вместе.
      return withCliLock(dshHome, 'push', async () => {
        const result = await push({ home: dshHome, config, project: opts.project, prune: opts['no-prune'] ? false : true })
        console.log(`отправлено сессий: ${result.pushed}`)
        console.log(`удалено в зеркале: ${result.removed}`)
        if (Array.isArray(result.pullOnlySkipped) && result.pullOnlySkipped.length > 0) {
          console.log(`только приём (pull-only), не отправлено: ${result.pullOnlySkipped.join(', ')}`)
        }
        const skippedDeletions = result.skippedDeletions?.removed ?? 0
        if (skippedDeletions > 0) {
          console.log(`удалений ждёт подтверждения: ${skippedDeletions} (ничего не удалено)`)
          console.log('посмотреть план: dsh-sync plan; применить: dsh-sync prune --confirm')
        }
        if (result.attachments) {
          console.log(`вложений добавлено: ${result.attachments.added} (${(result.attachments.bytes / 1048576).toFixed(1)} MB)`)
        }
        console.log(`коммит: ${result.committed ? 'да' : 'нет изменений'}, push: ${result.pushedToRemote ? 'да' : 'нет'}`)
      })
    }
    const runPull = async () => {
      const result = await pull({ home: dshHome, config, project: opts.project, dryRun: opts['dry-run'] === true })
      console.log(`импортировано: ${result.imported}`)
      console.log(`обновлено:     ${result.updated}`)
      console.log(`конфликтов:    ${result.conflicts}`)
      console.log(`без изменений: ${result.unchanged}, локально новее: ${result.ahead}, открыто: ${result.locked}`)
      if ((result.deleted ?? 0) > 0) console.log(`удалено по отметкам других устройств: ${result.deleted}`)
      if (result.attachments) console.log(`вложений восстановлено: ${result.attachments.restored}`)
      for (const fork of result.forkIds ?? []) console.log(`  fork: ${fork.from} → ${fork.to}`)
      if (result.unknownProjects.length > 0) {
        console.log(`\nв зеркале есть проекты, не настроенные здесь: ${result.unknownProjects.join(', ')}`)
        console.log('добавьте их: dsh-sync project add <id> --path <локальный путь>')
      }
      if (result.imported + result.updated + result.conflicts > 0 && !opts['dry-run']) {
        console.log('\nперезапустите DSH, чтобы новые сессии появились в списке')
      }
    }
    // `pull --dry-run` только читает — лок не нужен и не мешает идущей синхронизации.
    if (opts['dry-run']) return runPull()
    return withCliLock(dshHome, 'pull', runPull)
  }

  if (command === 'status') return cmdStatus(opts)
  if (command === 'compact') return cmdCompact(opts)
  if (command === 'repair') return cmdRepair(opts)
  if (command === 'prune-attachments') return cmdPruneAttachments(opts)
  if (command === 'device') return cmdDevice(sub, rest, opts)
  if (command === 'diagnostics') return cmdDiagnostics(opts)
  if (command === 'verify') return cmdVerify(opts)

  printUsage()
  process.exitCode = CLI_EXIT_USAGE
}

main().catch((error) => {
  console.error(`ошибка: ${error.message}`)
  process.exitCode = 1
})
