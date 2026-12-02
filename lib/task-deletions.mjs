/**
 * Удалённые задачи автоматизации.
 *
 * Задачи синхронизируются объединением по id: если локально задачу удалили,
 * а в зеркале она осталась, приём возвращала её — «удаляю, а они появляются
 * после перезапуска». Здесь ведётся список удалений: id и время. Зеркало
 * хранит копию списка, поэтому удаление видно и на другом устройстве.
 *
 * Файлы:
 *   ~/.dsh/dsh-sync/task-deletions.json      — на устройстве
 *   profile/task-deletions.json в зеркале    — общий
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const TASK_LEDGER_FILE = 'task-deletions.json'
export const TASK_LEDGER_MIRROR = 'profile/task-deletions.json'
export const TASK_LEDGER_VERSION = 1

/** Время из числа (эпоха мс) или ISO-строки; 0 — если не разобрать. */
const time = (value) => {
  const n = Number(value)
  if (Number.isFinite(n)) return n
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : 0
}

function emptyLedger() {
  return { version: TASK_LEDGER_VERSION, known: {}, deleted: {}, updatedAt: '' }
}

function normalize(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    version: TASK_LEDGER_VERSION,
    known: value.known !== null && typeof value.known === 'object' ? value.known : {},
    deleted: value.deleted !== null && typeof value.deleted === 'object' ? value.deleted : {},
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
  }
}

export function ledgerPath(home) {
  return join(home, 'dsh-sync', TASK_LEDGER_FILE)
}

export async function readTaskLedger(home) {
  const file = ledgerPath(home)
  if (!existsSync(file)) return emptyLedger()
  try {
    return normalize(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return emptyLedger()
  }
}

export async function writeTaskLedger(home, ledger) {
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  const value = { ...normalize(ledger), updatedAt: new Date().toISOString() }
  await writeFile(ledgerPath(home), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return value
}

/** Копия списка удалений из зеркала. */
export async function readMirrorTaskLedger(repoDir) {
  const file = join(repoDir, TASK_LEDGER_MIRROR)
  if (!existsSync(file)) return emptyLedger()
  try {
    return normalize(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return emptyLedger()
  }
}

export async function writeMirrorTaskLedger(repoDir, ledger) {
  const file = join(repoDir, TASK_LEDGER_MIRROR)
  await mkdir(join(repoDir, 'profile'), { recursive: true })
  const value = { ...normalize(ledger), updatedAt: new Date().toISOString() }
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return value
}

/**
 * Найти задачи, удалённые на этом устройстве: они были в `known`, но пропали
 * из локальных. Возвращает обновлённый список удалений.
 */
export function detectTaskDeletions(ledger, localTasks, now = Date.now()) {
  const deleted = { ...normalize(ledger).deleted }
  const present = new Set(Object.keys(localTasks ?? {}))
  for (const id of Object.keys(normalize(ledger).known)) {
    if (present.has(id)) continue
    if (deleted[id] === undefined) deleted[id] = new Date(now).toISOString()
  }
  return deleted
}

/** Запомнить текущий набор задач как известный. */
export function rememberTasks(ledger, tasks) {
  const known = {}
  for (const [id, entry] of Object.entries(tasks ?? {})) {
    known[id] = time(entry?.updatedAt) > 0 ? new Date(time(entry.updatedAt)).toISOString() : new Date().toISOString()
  }
  return { ...normalize(ledger), known }
}

/** Объединить два списка удалений: берём самую позднюю отметку по каждому id. */
export function mergeTaskLedgers(left, right) {
  const a = normalize(left)
  const b = normalize(right)
  const deleted = { ...a.deleted }
  for (const [id, at] of Object.entries(b.deleted)) {
    if (deleted[id] === undefined || time(new Date(at)) > time(new Date(deleted[id]))) deleted[id] = at
  }
  return { version: TASK_LEDGER_VERSION, known: { ...a.known, ...b.known }, deleted, updatedAt: a.updatedAt || b.updatedAt }
}

/**
 * Убрать из набора задач те, что удалены и не пересозданы позже.
 * Задача, изменённая позже отметки удаления, считается новой и остаётся.
 */
export function filterDeletedTasks(tasks, ledger) {
  const deleted = normalize(ledger).deleted
  const result = {}
  for (const [id, entry] of Object.entries(tasks ?? {})) {
    const at = deleted[id]
    if (at === undefined) { result[id] = entry; continue }
    const updated = time(entry?.updatedAt)
    if (updated > time(new Date(at))) { result[id] = entry; continue }
  }
  return result
}

/** Убрать отметки старше срока, чтобы файл не рос бесконечно. */
export function pruneTaskLedger(ledger, days = 90, now = Date.now()) {
  const limit = now - days * 86_400_000
  const value = normalize(ledger)
  const deleted = {}
  for (const [id, at] of Object.entries(value.deleted)) {
    if (time(new Date(at)) >= limit) deleted[id] = at
  }
  return { ...value, deleted }
}
