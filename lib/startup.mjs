/**
 * Стартовая сверка DSH: маленький файл состояния, который читает client
 * (плашка «Проверяем облако → синхронизация → перезапустите DSH»).
 *
 * Это не блокировка на уровне ядра DSH: UI перекрывается плашкой до конца
 * сверки, а после изменения локальных логов остаётся перекрытым до полного
 * перезапуска DSH — только так DSH перечитает логи, а не использует старое
 * состояние сессии из памяти (именно это ломало abdc 17.12.2026).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const STARTUP_FILE = 'startup-sync.json'
const AUTO_RESUME_MARKER = 'enable-auto-after-update.json'

export function startupPath(home) {
  return join(home, 'dsh-sync', STARTUP_FILE)
}

function emptyState() {
  return {
    version: 1,
    bootId: '',
    enabled: false,
    active: false,
    phase: 'idle',
    percent: 0,
    message: '',
    startedAt: '',
    updatedAt: '',
    finishedAt: '',
    restartRequired: false,
    error: '',
    summary: null,
  }
}

function normalize(raw) {
  const base = emptyState()
  if (raw === null || typeof raw !== 'object') return base
  return {
    ...base,
    version: 1,
    bootId: typeof raw.bootId === 'string' ? raw.bootId : '',
    enabled: raw.enabled === true,
    active: raw.active === true,
    phase: typeof raw.phase === 'string' ? raw.phase : base.phase,
    percent: Math.max(0, Math.min(100, Number(raw.percent) || 0)),
    message: typeof raw.message === 'string' ? raw.message : '',
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : '',
    restartRequired: raw.restartRequired === true,
    error: typeof raw.error === 'string' ? raw.error : '',
    summary: raw.summary !== null && typeof raw.summary === 'object' ? raw.summary : null,
  }
}

export function readStartupState(home) {
  try {
    const file = startupPath(home)
    if (!existsSync(file)) return emptyState()
    return normalize(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return emptyState()
  }
}

export function writeStartupState(home, state) {
  const file = startupPath(home)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(normalize(state), null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
  return normalize(state)
}

/** Включена ли автосинхронизация и настроен ли хотя бы один проект. */
export function startupEnabledFromConfig(home) {
  try {
    const file = join(home, 'dsh-sync.json')
    if (!existsSync(file)) return false
    const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return config?.autoSync?.enabled !== false
      && Object.keys(config?.projects ?? {}).length > 0
  } catch {
    return false
  }
}

/**
 * Одноразово вернуть autoSync после обновления плагина. Маркер создаём, пока
 * ещё работает старый host (он его не читает); новый host применит маркер до
 * стартовой сверки — иначе уже установленный «паузой» autoSync не включил бы
 * новый стартовый шлюз.
 */
export function resumeAutoSyncIfRequested(home) {
  const marker = join(home, 'dsh-sync', AUTO_RESUME_MARKER)
  if (!existsSync(marker)) return false
  try {
    const file = join(home, 'dsh-sync.json')
    const raw = readFileSync(file, 'utf8')
    const bom = raw.startsWith('\uFEFF')
    const config = JSON.parse(raw.replace(/^\uFEFF/, ''))
    config.autoSync = {
      ...(config.autoSync ?? {}),
      enabled: true,
      pullOnStart: true,
    }
    writeFileSync(file, `${bom ? '\uFEFF' : ''}${JSON.stringify(config, null, 2)}\n`, 'utf8')
    rmSync(marker, { force: true })
    return true
  } catch {
    return false
  }
}

/** Начало нового запуска DSH: прежний результат больше не «текущий». */
export function startupBoot(home, { enabled = false } = {}) {
  const now = new Date().toISOString()
  return writeStartupState(home, {
    ...emptyState(),
    bootId: randomUUID(),
    enabled: enabled === true,
    active: enabled === true,
    phase: enabled === true ? 'queued' : 'disabled',
    percent: enabled === true ? 1 : 0,
    message: enabled === true ? 'Подготовка к сверке с облаком…' : 'Автосинхронизация выключена',
    startedAt: now,
    updatedAt: now,
  })
}

export function startupIsActive(home) {
  return readStartupState(home).active === true
}

/** Обновить только текущий запуск (после завершения файл больше не трогаем). */
export function updateStartupState(home, patch) {
  const current = readStartupState(home)
  if (!current.active) return current
  return writeStartupState(home, {
    ...current,
    ...patch,
    active: patch.active === undefined ? current.active : patch.active === true,
    percent: patch.percent === undefined
      ? current.percent
      : Math.max(current.percent, Math.min(100, Number(patch.percent) || 0)),
    updatedAt: new Date().toISOString(),
  })
}

function changeSummary(record) {
  if (record === null || typeof record !== 'object') return null
  const pull = record.pull && typeof record.pull === 'object' ? record.pull : null
  return {
    imported: Number(pull?.imported ?? 0) || 0,
    updated: Number(pull?.updated ?? 0) || 0,
    conflicts: Number(pull?.conflicts ?? 0) || 0,
    deleted: Number(record.removed ?? pull?.deleted ?? 0) || 0,
    pushed: Number(record.push?.pushed ?? 0) || 0,
    ok: record.ok !== false,
  }
}

export function startupComplete(home, record, { error = '' } = {}) {
  const current = readStartupState(home)
  if (!current.active) return current
  const summary = changeSummary(record)
  const now = new Date().toISOString()
  const failed = error !== '' || record?.ok === false
  // Любая перезапись/импорт/удаление локального лога при уже запущенном DSH
  // требует полного перезапуска: старый объект сессии в памяти иначе допишет
  // события со старой нумерацией в новый файл (инцидент abdc 17.12.2026).
  const restartRequired = summary !== null && (
    summary.updated > 0 || summary.imported > 0 || summary.deleted > 0
  )
  return writeStartupState(home, {
    ...current,
    active: false,
    phase: failed ? 'error' : 'done',
    percent: failed ? current.percent : 100,
    message: failed
      ? (error || String(record?.message ?? 'Не удалось завершить синхронизацию'))
      : restartRequired
        ? 'Синхронизация готова. Перезапустите DSH, чтобы открыть обновлённые сессии.'
        : 'Синхронизация готова. Приятного пользования!',
    finishedAt: now,
    updatedAt: now,
    restartRequired: !failed && restartRequired,
    error: failed ? (error || String(record?.message ?? '')) : '',
    summary,
  })
}

export function startupFail(home, message) {
  const current = readStartupState(home)
  if (!current.active) return current
  return writeStartupState(home, {
    ...current,
    active: false,
    phase: 'error',
    error: String(message ?? ''),
    message: 'Синхронизация не завершилась',
    finishedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
}
