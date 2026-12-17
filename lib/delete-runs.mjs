/**
 * Состояние фоновых запусков «Удалить сессию навсегда».
 *
 * Маршрут `delete` с `background:true` сразу отвечает 202 и пишет сюда
 * запись о запуске. Сама работа идёт в host-процессе, а клиент опрашивает
 * `POST /api/session-delete/status` по `jobId`. Файл переживает перезапуск
 * DSH: по нему можно возобновить прерванный запуск и показать результат,
 * даже если страница была перезагружена.
 *
 * Каталог — `<DSH_HOME>/dsh-sync/session-delete-runs/`. Здесь только
 * состояние фоновых обёрток; отчёт движка по-прежнему лежит в
 * `delete-jobs/<jobId>.json` (lib/permanent-delete.mjs).
 */
import { mkdir, readFile, readdir, stat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-write.mjs'

export const DELETE_RUNS_DIR = 'session-delete-runs'
export const DELETE_RUN_LIMIT = 30

const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

/** Безопасный id запуска: только буквы/цифры/._- до 80 символов. */
export function normalizeDeleteRunId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  return JOB_ID_PATTERN.test(id) ? id : ''
}

export function deleteRunsDir(home) {
  return join(home, 'dsh-sync', DELETE_RUNS_DIR)
}

export function deleteRunPath(home, jobId) {
  const id = normalizeDeleteRunId(jobId)
  return id === '' ? undefined : join(deleteRunsDir(home), `${id}.json`)
}

/** Прочитать запись о фоновом запуске; битый/чужой файл — undefined. */
export async function readDeleteRun(home, jobId) {
  const file = deleteRunPath(home, jobId)
  if (file === undefined) return undefined
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (normalizeDeleteRunId(parsed.jobId) === '') return undefined
    return parsed
  } catch {
    return undefined
  }
}

/** Записать состояние запуска; `updatedAt` всегда текущий. */
export async function writeDeleteRun(home, run) {
  const id = normalizeDeleteRunId(run?.jobId)
  if (id === '') throw new Error('delete-run: invalid jobId')
  const dir = deleteRunsDir(home)
  await mkdir(dir, { recursive: true })
  const saved = { ...run, jobId: id, updatedAt: Date.now() }
  await writeJsonAtomic(deleteRunPath(home, id), saved)
  await pruneDeleteRuns(home).catch(() => {})
  return saved
}

/** Оставить последние DELETE_RUN_LIMIT файлов; старые запуски не нужны. */
export async function pruneDeleteRuns(home) {
  const dir = deleteRunsDir(home)
  let names = []
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json'))
  } catch {
    return
  }
  if (names.length <= DELETE_RUN_LIMIT) return
  const withTimes = []
  for (const name of names) {
    try {
      withTimes.push({ name, mtime: (await stat(join(dir, name))).mtimeMs })
    } catch { /* файл уже исчез */ }
  }
  withTimes.sort((left, right) => left.mtime - right.mtime)
  for (const item of withTimes.slice(0, Math.max(0, withTimes.length - DELETE_RUN_LIMIT))) {
    await rm(join(dir, item.name), { force: true }).catch(() => {})
  }
}
