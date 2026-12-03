/**
 * Состояние движка синхронизации: какие сессии это устройство отправляло,
 * плюс служебные отметки (например, `secondary.initialized` для резервного
 * канала). Файл общий: его читают push/pull, план «Проверить» и сверка резерва.
 *
 * Вынесено отдельным модулем, чтобы план мог читать состояние, не подтягивая
 * весь движок синхронизации (профиль, вложения, git-бэкенды).
 *
 * В том же `state.json` живёт персистентный backoff автоматической
 * синхронизации (P2-3): счётчик ошибок, пауза и время следующей попытки
 * переживают перезапуск DSH. Плану и движку эти поля не мешают — они просто
 * едут рядом с `projects` и сохраняются при записи состояния.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { backoffSnapshot, emptyBackoff } from './backoff.mjs'
import { jsonText, writeFileAtomic } from './atomic-write.mjs'

export const STATE_FILE = 'state.json'

/** Пустое состояние: версия и пустая карта проектов. */
export function emptySyncState() {
  return { version: 1, projects: {} }
}

/** Пустое персистентное состояние автоматизации: пауз нет, ошибок нет. */
export function emptyAutomationState() {
  return { state: 'idle', backoff: emptyBackoff(), lastError: '', at: 0 }
}

/** Путь файла состояния в домашнем каталоге DSH. */
export function syncStatePath(home) {
  return join(home, 'dsh-sync', STATE_FILE)
}

/** Прочитать состояние; битый файл — пустое состояние, а не падение. */
export async function readSyncState(home) {
  const file = syncStatePath(home)
  if (!existsSync(file)) return emptySyncState()
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed?.projects ? parsed : emptySyncState()
  } catch {
    return emptySyncState()
  }
}

/**
 * Записать состояние: список отправленных сессий по проектам.
 *
 * Если вызывающий не передал `automation`, персистентный backoff, уже лежащий
 * в файле, не теряется: движок и host пишут один файл.
 */
export async function writeSyncState(home, state) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  let next = state ?? emptySyncState()
  if (next?.automation === undefined) {
    const current = await readSyncState(home)
    if (current?.automation !== undefined) next = { ...next, automation: current.automation }
  }
  await writeFileAtomic(syncStatePath(home), jsonText(next))
}

// --- персистентный backoff автоматической синхронизации ---------------------

/** Допустимые состояния фоновой синхронизации (running после старта — idle). */
const KNOWN_AUTOMATION_STATES = new Set(['idle', 'backoff', 'error', 'paused'])

function normalizeNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

/** Нормализовать backoff из файла: битые поля не ломают машину состояний. */
export function normalizeBackoffState(value) {
  const base = emptyBackoff()
  if (value === null || typeof value !== 'object') return base
  return {
    attempts: Math.max(0, Math.trunc(normalizeNumber(value.attempts))),
    delayMs: normalizeNumber(value.delayMs),
    nextAt: normalizeNumber(value.nextAt),
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 500) : '',
    since: normalizeNumber(value.since),
    ...(normalizeNumber(value.lastBusyAt) > 0 ? { lastBusyAt: normalizeNumber(value.lastBusyAt) } : {}),
  }
}

/** Персистентное состояние автоматизации из произвольного JSON. */
export function normalizeAutomationState(value) {
  if (value === null || typeof value !== 'object') return undefined
  const state = typeof value.state === 'string' && KNOWN_AUTOMATION_STATES.has(value.state) ? value.state : 'idle'
  return {
    state,
    backoff: normalizeBackoffState(value.backoff),
    lastError: typeof value.lastError === 'string' ? value.lastError : '',
    at: normalizeNumber(value.at),
  }
}

/** Прочитать сохранённый backoff/state автоматизации; нет файла — undefined. */
export async function readAutomationState(home) {
  const state = await readSyncState(home)
  return normalizeAutomationState(state?.automation)
}

/**
 * Синхронное чтение для старта плагина: восстановить паузу до первого такта,
 * чтобы перезапуск DSH не «долбил» недоступное зеркало сразу.
 */
export function readAutomationStateSync(home) {
  const file = syncStatePath(home)
  if (!existsSync(file)) return undefined
  try {
    return normalizeAutomationState(JSON.parse(readFileSync(file, 'utf8'))?.automation)
  } catch {
    return undefined
  }
}

/**
 * Сохранить состояние/backoff автоматизации, не теряя `projects` движка.
 *
 * `state` при перезапуске всегда восстанавливается как `idle`, а не `running`:
 * «выполняется» относилось к прошлому процессу. `busy` сюда не попадает —
 * занятое зеркало не ошибка и счётчик не меняет.
 *
 * @returns {Promise<object|undefined>} сохранённое персистентное состояние
 */
export async function writeAutomationState(home, { state, backoff, lastError } = {}) {
  const current = await readSyncState(home)
  const previous = normalizeAutomationState(current?.automation) ?? emptyAutomationState()
  const normalizedState = typeof state === 'string' && KNOWN_AUTOMATION_STATES.has(state) ? state : previous.state
  const next = {
    state: normalizedState,
    backoff: normalizeBackoffState(backoff ?? previous.backoff),
    lastError: typeof lastError === 'string' ? lastError : previous.lastError,
    at: Date.now(),
  }
  // Полный снимок: projects движка сохраняются как есть, automation заменяется.
  const payload = { version: 1, projects: current?.projects ?? {}, ...current, automation: next }
  await writeFileAtomic(syncStatePath(home), jsonText(payload))
  return next
}

/** Снимок для /state: состояние + backoff одним объектом. */
export function persistedAutomationSnapshot(persisted, { now } = {}) {
  const current = persisted ?? emptyAutomationState()
  return {
    state: current.state,
    lastError: current.lastError ?? '',
    backoff: backoffSnapshot(current.backoff, { now }),
  }
}
