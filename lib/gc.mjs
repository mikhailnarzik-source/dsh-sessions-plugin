/**
 * GC: безопасная уборка старых бэкапов и локального карантина dsh-sync.
 *
 * Что чистится (и только это):
 *   ~/.dsh/dsh-sync/backups/<stamp>/…   — бэкапы логов/правил/профиля перед pull
 *   ~/.dsh/dsh-sync/deleted/<stamp>/…   — локальный карантин удалённых сессий
 *
 * Правила безопасности (не «настройки», а инварианты модуля):
 *   - Удаляются только каталоги-stamp'ы старше retention по имени (не по mtime);
 *     каталог с нераспознанным именем, файл или симлинк никогда не трогается.
 *   - `sessions/`, зеркало (`dsh-sync/repo` и любой другой каталог), важные
 *     `*.json` (`history.jsonl`, `last-run.json`, `alerts.json`, правила…) не
 *     сканируются вовсе: уборка смотрит ровно в два названных каталога.
 *   - Самый свежий бэкап защищён всегда, даже если он старше retention: свежий
 *     бэкап — последняя точка восстановления.
 *   - Перед удалением каждый кандидат перепроверяется: lstat (не симлинк), это
 *     каталог, realpath внутри `home` и внутри своего корня. Иначе — пропуск.
 *   - Apply сначала пишет манифест `dsh-sync/gc/gc-<stamp>.json` (атомарно,
 *     tmp+rename) и только после этого удаляет. Ошибка на одном элементе
 *     записывается в манифест и не роняет остальные.
 *   - `backupDays`/`quarantineDays`: 0 — не трогать; карантин не моложе 30 дней
 *     (правило хранения карантина tombstones.QUARANTINE_DAYS), максимум 3650.
 *   - `gc.enabled: false` — модуль ничего не планирует и не удаляет.
 *
 * Модуль самодостаточен (только node:fs/path): его подключает и host-часть, и
 * CLI, и health-check (копия файла в фикстуре) без цепочки зависимостей.
 */

import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

/** Каталог манифестов уборки внутри dsh-sync. */
export const GC_DIR = 'gc'
/** Корень бэкапов перед pull (создаётся lib/sync.mjs). */
export const GC_BACKUPS_ROOT = 'backups'
/** Корень локального карантина удалённых сессий (lib/deletions.mjs). */
export const GC_QUARANTINE_ROOT = 'deleted'

/** Срок хранения бэкапов по умолчанию (дней). */
export const GC_DEFAULT_BACKUP_DAYS = 30
/** Срок хранения карантина по умолчанию (дней). */
export const GC_DEFAULT_QUARANTINE_DAYS = 30
/**
 * Минимальный срок для карантина: не меньше правила хранения карантина
 * (`QUARANTINE_DAYS = 30` в lib/tombstones.mjs). Меньше — значит удалять
 * карантин, который «Удалённые» ещё предлагают восстановить.
 */
export const GC_QUARANTINE_MIN_DAYS = 30
/** Верхняя граница настройки — 10 лет. */
export const GC_MAX_DAYS = 3650
/** Сколько элементов показывать в плане/манифесте (остальное — счётчиком). */
export const GC_LIST_LIMIT = 200

const DAY_MS = 24 * 60 * 60_000
const STAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/

function clampDays(value, fallback) {
  const base = Number.isFinite(Number(fallback))
    ? Math.min(GC_MAX_DAYS, Math.max(0, Math.trunc(Number(fallback))))
    : GC_DEFAULT_BACKUP_DAYS
  const days = Number(value)
  if (!Number.isFinite(days)) return base
  return Math.min(GC_MAX_DAYS, Math.max(0, Math.trunc(days)))
}

/**
 * Нормализовать срок бэкапов: целое 0–3650. `0` — не трогать бэкапы.
 * Пустое/нечисловое значение не сбрасывает сохранённую настройку (fallback).
 */
export function normalizeGcDays(value, fallback = GC_DEFAULT_BACKUP_DAYS) {
  if (value === undefined || value === null) return clampDays(fallback, GC_DEFAULT_BACKUP_DAYS)
  if (typeof value === 'string' && value.trim() === '') return clampDays(fallback, GC_DEFAULT_BACKUP_DAYS)
  return clampDays(value, fallback)
}

/**
 * Нормализовать срок карантина: целое 0–3650, но не меньше
 * GC_QUARANTINE_MIN_DAYS. `0` — не трогать карантин (выключено целиком).
 */
export function normalizeGcQuarantineDays(value, fallback = GC_DEFAULT_QUARANTINE_DAYS) {
  const days = normalizeGcDays(value, fallback)
  if (days === 0) return 0
  return Math.max(GC_QUARANTINE_MIN_DAYS, days)
}

/**
 * Настройки `gc` из конфига: старый конфиг без блока получает безопасные
 * умолчания (включено, 30/30), явные значения нормализуются, `enabled: false`
 * сохраняется.
 *
 * @param config настройки синхронизации (может быть без `gc`).
 * @returns {{ enabled: boolean, backupDays: number, quarantineDays: number }}
 */
export function gcSettings(config) {
  const raw = config?.gc
  const source = raw !== null && raw !== undefined && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    // Выключение — только явным false; старый конфиг работает как раньше.
    enabled: source.enabled !== false,
    backupDays: normalizeGcDays(source.backupDays, GC_DEFAULT_BACKUP_DAYS),
    quarantineDays: normalizeGcQuarantineDays(source.quarantineDays, GC_DEFAULT_QUARANTINE_DAYS),
  }
}

/**
 * Метка времени каталога в формате dsh-sync (`2026-12-02T18-00-12-399Z`).
 * Возвращает мс или undefined, если имя не stamp: такие каталоги не трогаем.
 */
export function parseStamp(name) {
  const match = STAMP_RE.exec(String(name ?? ''))
  if (match === null) return undefined
  const [, year, month, day, hours, minutes, seconds, millis] = match
  const time = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hours), Number(minutes), Number(seconds), Number(millis))
  if (!Number.isFinite(time)) return undefined
  // Date.UTC нормализует несуществующие даты (31 февраля и т.п.): сверяем
  // обратное преобразование, чтобы не принять мусор за настоящий stamp.
  if (new Date(time).toISOString().replace(/[:.]/g, '-') !== name) return undefined
  return time
}

/** Сводка по одному корню: сколько каталогов/файлов/байт и что пропущено. */
function emptyGroup(name, root, days) {
  return { name, root, days, off: days === 0, candidates: 0, files: 0, bytes: 0, oldest: null, items: [], skipped: [] }
}

/**
 * Пройти один корень (`backups`/`deleted`) и собрать кандидатов.
 *
 * @param options.root абсолютный путь корня.
 * @param options.realRoot realpath корня (для проверки границ), либо undefined.
 * @param options.realHome realpath DSH home.
 * @param options.now текущее время, мс.
 * @param options.days retention в днях; 0 — корень выключен.
 * @param options.kind 'backup' | 'quarantine'.
 * @param options.protectNewest не удалять самый свежий каталог корня.
 */
async function scanRoot({ root, realRoot, realHome, now, days, kind, protectNewest }) {
  const group = emptyGroup(kind, root, days)
  if (days === 0) return group

  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    // Каталога нет — убирать нечего (и создавать его dry-run не должен).
    return group
  }

  // Возраст считаем по имени stamp, а не по mtime: mtime меняется от чтения
  // и копирования, а имя фиксирует момент создания бэкапа/карантина.
  const found = []
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      group.skipped.push({ name: entry.name, reason: 'symlink' })
      continue
    }
    if (!entry.isDirectory()) {
      group.skipped.push({ name: entry.name, reason: 'not-directory' })
      continue
    }
    const at = parseStamp(entry.name)
    if (at === undefined) {
      group.skipped.push({ name: entry.name, reason: 'unknown-stamp' })
      continue
    }
    found.push({ name: entry.name, at, path: join(root, entry.name) })
  }
  if (found.length === 0) return group

  let newest
  for (const item of found) {
    if (newest === undefined || item.at > newest.at) newest = item
  }
  if (protectNewest === true && newest !== undefined) {
    group.skipped.push({ name: newest.name, reason: 'newest', at: new Date(newest.at).toISOString() })
  }

  const candidates = []
  for (const item of found) {
    if (protectNewest === true && newest !== undefined && item.name === newest.name) continue
    const ageDays = (now - item.at) / DAY_MS
    if (!(ageDays > days)) continue
    const safe = await safeCandidate({ path: item.path, realRoot, realHome })
    if (safe.ok !== true) {
      group.skipped.push({ name: item.name, reason: safe.reason })
      continue
    }
    const size = await measureTree(item.path)
    candidates.push({
      kind,
      name: item.name,
      path: item.path,
      at: new Date(item.at).toISOString(),
      ageDays: Math.round(ageDays * 100) / 100,
      files: size.files,
      bytes: size.bytes,
      partial: size.partial === true,
    })
  }
  // Старые — первыми: при случайном обрыве apply исчезает самое просроченное.
  candidates.sort((left, right) => left.at.localeCompare(right.at))
  group.candidates = candidates.length
  for (const item of candidates) {
    group.files += item.files
    group.bytes += item.bytes
    group.oldest = group.oldest === null || item.at < group.oldest ? item.at : group.oldest
  }
  group.items = candidates
  return group
}

/** Кандидат обязан быть каталогом (не симлинком) внутри home и внутри корня. */
async function safeCandidate({ path, realRoot, realHome }) {
  let info
  try {
    info = await lstat(path)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' }
  if (!info.isDirectory()) return { ok: false, reason: 'not-directory' }
  if (realHome === undefined) return { ok: false, reason: 'home-unresolved' }
  let real
  try {
    real = await realpath(path)
  } catch {
    return { ok: false, reason: 'unresolved' }
  }
  if (real === realHome) return { ok: false, reason: 'home-root' }
  if (!real.startsWith(`${realHome}${sep}`)) return { ok: false, reason: 'outside-home' }
  if (realRoot !== undefined && !real.startsWith(`${realRoot}${sep}`)) return { ok: false, reason: 'outside-root' }
  return { ok: true }
}

/** Размер дерева: регулярные файлы и их байты; симлинки не разыменовываются. */
async function measureTree(path) {
  let files = 0
  let bytes = 0
  let partial = false
  const walk = async (current) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      partial = true
      return
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(child)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await lstat(child)
        files += 1
        bytes += info.size
      } catch {
        partial = true
      }
    }
  }
  await walk(path)
  return { files, bytes, partial }
}

/** Общая часть plan: скан обоих корней без записи на диск. */
async function scanGc({ home, now = Date.now(), backupDays, quarantineDays, enabled = true } = {}) {
  const settings = {
    enabled: enabled !== false,
    backupDays: normalizeGcDays(backupDays, GC_DEFAULT_BACKUP_DAYS),
    quarantineDays: normalizeGcQuarantineDays(quarantineDays, GC_DEFAULT_QUARANTINE_DAYS),
  }
  const current = Number.isFinite(now) ? now : Date.now()
  const base = resolve(String(home ?? ''))
  const roots = {
    backups: join(base, 'dsh-sync', GC_BACKUPS_ROOT),
    deleted: join(base, 'dsh-sync', GC_QUARANTINE_ROOT),
    manifestDir: join(base, 'dsh-sync', GC_DIR),
  }
  const result = {
    at: new Date(current).toISOString(),
    now: current,
    home: base,
    settings,
    roots,
    missing: false,
    groups: { backups: emptyGroup('backup', roots.backups, settings.backupDays), deleted: emptyGroup('quarantine', roots.deleted, settings.quarantineDays) },
    candidates: 0,
    files: 0,
    bytes: 0,
    oldest: null,
    items: [],
    skipped: [],
    limit: GC_LIST_LIMIT,
  }
  if (!settings.enabled) return result
  if (!existsSync(base)) {
    result.missing = true
    return result
  }
  const realHome = await realpath(base).catch(() => undefined)
  const realRoots = {
    backups: await realpath(roots.backups).catch(() => undefined),
    deleted: await realpath(roots.deleted).catch(() => undefined),
  }
  result.groups.backups = await scanRoot({
    root: roots.backups,
    realRoot: realRoots.backups,
    realHome,
    now: current,
    days: settings.backupDays,
    kind: 'backup',
    protectNewest: true,
  })
  result.groups.deleted = await scanRoot({
    root: roots.deleted,
    realRoot: realRoots.deleted,
    realHome,
    now: current,
    days: settings.quarantineDays,
    kind: 'quarantine',
    // Карантин старше срока хранения уже недоступен «Удалённым» — защищать
    // самый свежий его каталог не нужно (в отличие от бэкапа).
    protectNewest: false,
  })
  const all = [...result.groups.backups.items, ...result.groups.deleted.items]
  all.sort((left, right) => left.at.localeCompare(right.at))
  result.candidates = all.length
  for (const item of all) {
    result.files += item.files
    result.bytes += item.bytes
    if (result.oldest === null || item.at < result.oldest) result.oldest = item.at
  }
  result.items = all.slice(0, GC_LIST_LIMIT)
  result.skipped = [...result.groups.backups.skipped, ...result.groups.deleted.skipped].slice(0, GC_LIST_LIMIT)
  result.truncated = all.length > result.items.length
  return result
}

/** Плоская сводка для /state и health-check (без списка элементов). */
function summarize(scan) {
  const group = item => ({
    candidates: item.candidates,
    files: item.files,
    bytes: item.bytes,
    oldest: item.oldest,
    off: item.off === true,
    days: item.days,
  })
  return {
    enabled: scan.settings.enabled,
    backupDays: scan.settings.backupDays,
    quarantineDays: scan.settings.quarantineDays,
    candidates: scan.candidates,
    files: scan.files,
    bytes: scan.bytes,
    oldest: scan.oldest,
    groups: { backups: group(scan.groups.backups), deleted: group(scan.groups.deleted) },
    missing: scan.missing,
  }
}

/**
 * Dry-run: сколько каталогов и байт будет удалено, без каких-либо изменений.
 *
 * @returns сводка плана: { ok, dryRun, planned, removed, freedBytes, errors,
 *   backupManifest, candidates, files, bytes, oldest, items, groups, settings }
 */
export async function planGc(options = {}) {
  const scan = await scanGc(options)
  return {
    ok: true,
    dryRun: true,
    applied: false,
    // `planned` — по контракту задачи; равен числу каталогов-кандидатов.
    planned: scan.candidates,
    removed: 0,
    freedBytes: 0,
    errors: [],
    backupManifest: null,
    ...summarize(scan),
    at: scan.at,
    home: scan.home,
    items: scan.items,
    skipped: scan.skipped,
    truncated: scan.truncated === true,
  }
}

/** Сводка для панели: те же цифры, что у плана, но без списка элементов. */
export async function readGcStatus({ home, now = Date.now(), backupDays, quarantineDays, enabled } = {}) {
  const scan = await scanGc({ home, now, backupDays: backupDays ?? undefined, quarantineDays: quarantineDays ?? undefined, enabled })
  return { ...summarize(scan), at: scan.at, home: scan.home, oldest: scan.oldest }
}

function manifestStamp(now) {
  return new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
}

/** Атомарная запись JSON (tmp + rename): недописанного манифеста не бывает. */
async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Применить уборку: перепроверить кандидатов, записать манифест и удалить
 * каталоги по одному. Ошибка одного элемента не мешает остальным.
 *
 * @param options.removeImpl инъекция удаления для тестов (по умолчанию fs.rm):
 *   нужна, чтобы проверить «ошибка элемента не роняет остальные».
 * @returns {Promise<{ok: boolean, applied: boolean, planned: number,
 *   removed: number, freedBytes: number, errors: Array, backupManifest: string|null}>}
 */
export async function applyGc(options = {}) {
  const removeImpl = typeof options.removeImpl === 'function' ? options.removeImpl : rm
  const scan = await scanGc(options)
  const summary = summarize(scan)
  const base = {
    ok: true,
    applied: false,
    dryRun: false,
    planned: scan.candidates,
    removed: 0,
    freedBytes: 0,
    errors: [],
    backupManifest: null,
    ...summary,
    at: scan.at,
    home: scan.home,
    items: scan.items,
    skipped: scan.skipped,
  }
  if (!scan.settings.enabled) return { ...base, message: 'уборка выключена (gc.enabled: false)' }
  if (scan.candidates === 0) return { ...base, message: 'убирать нечего' }

  const all = [...scan.groups.backups.items, ...scan.groups.deleted.items]
  all.sort((left, right) => left.at.localeCompare(right.at))
  const manifestPath = join(scan.roots.manifestDir, `gc-${manifestStamp(scan.now)}.json`)
  const manifest = {
    version: 1,
    tool: 'dsh-sync gc',
    at: new Date(scan.now).toISOString(),
    home: scan.home,
    settings: scan.settings,
    roots: { backups: scan.roots.backups, deleted: scan.roots.deleted },
    planned: all.map(item => ({ kind: item.kind, name: item.name, at: item.at, files: item.files, bytes: item.bytes, path: item.path })),
    plannedTotals: { candidates: scan.candidates, files: scan.files, bytes: scan.bytes },
    removed: [],
    removedTotals: { candidates: 0, files: 0, bytes: 0 },
    errors: [],
    finishedAt: null,
  }
  // Манифест — обязательное условие удаления: если его не записать, ничего не
  // удаляем (пусть лучше останется место на диске, чем след без аудита).
  try {
    await writeJsonAtomic(manifestPath, manifest)
  } catch (error) {
    return {
      ...base,
      ok: false,
      errors: [{ kind: 'manifest', path: manifestPath, message: error instanceof Error ? error.message : String(error) }],
      message: 'манифест уборки не записан — ничего не удалено',
    }
  }

  const errors = []
  let removed = 0
  let freedBytes = 0
  const realHome = await realpath(scan.home).catch(() => undefined)
  const realRoots = {
    backup: await realpath(scan.roots.backups).catch(() => undefined),
    quarantine: await realpath(scan.roots.deleted).catch(() => undefined),
  }
  const updateManifest = async () => {
    manifest.removedTotals = { candidates: removed, files: manifest.removed.reduce((sum, item) => sum + item.files, 0), bytes: freedBytes }
    manifest.finishedAt = new Date().toISOString()
    try {
      await writeJsonAtomic(manifestPath, manifest)
    } catch (error) {
      manifest.errors.push({ kind: 'manifest-update', path: manifestPath, message: error instanceof Error ? error.message : String(error) })
    }
  }

  for (const item of all) {
    try {
      // Перепроверка прямо перед удалением: между планом и apply каталог мог
      // стать симлинком/исчезнуть, а home мог размонтироваться.
      const safe = await safeCandidate({ path: item.path, realRoot: realRoots[item.kind], realHome })
      if (safe.ok !== true) throw new Error(`пропуск: ${safe.reason}`)
      await removeImpl(item.path, { recursive: true, force: false })
      removed += 1
      freedBytes += item.bytes
      manifest.removed.push({ kind: item.kind, name: item.name, at: item.at, files: item.files, bytes: item.bytes })
      manifest.removedTotals = {
        candidates: removed,
        files: manifest.removed.reduce((sum, row) => sum + row.files, 0),
        bytes: freedBytes,
      }
    } catch (error) {
      const entry = { kind: item.kind, name: item.name, path: item.path, message: error instanceof Error ? error.message : String(error) }
      errors.push(entry)
      manifest.errors.push(entry)
    }
    // Манифест обновляется после каждого элемента: после обрыва процесса видно
    // ровно то, что успело удалиться.
    await updateManifest()
  }
  manifest.finishedAt = new Date().toISOString()
  const manifestErrors = manifest.errors.filter(entry => entry.kind === 'manifest-update')
  try {
    await writeJsonAtomic(manifestPath, manifest)
  } catch (error) {
    errors.push({ kind: 'manifest', path: manifestPath, message: error instanceof Error ? error.message : String(error) })
  }
  return {
    ...base,
    ok: errors.length === 0,
    applied: true,
    removed,
    freedBytes,
    errors,
    manifestErrors: manifestErrors.length,
    backupManifest: manifestPath,
    message: errors.length === 0
      ? `удалено каталогов: ${removed}`
      : `удалено: ${removed}, ошибок: ${errors.length}`,
  }
}
