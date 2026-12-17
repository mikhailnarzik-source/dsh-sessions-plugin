/**
 * Метаданные зеркала: какой проект как называется и по каким путям он живёт
 * на устройствах. Лежат в репозитории (`projects.json`), чтобы новое
 * устройство могло подхватить проект автоматически, без ввода идентификатора.
 *
 * Формат:
 * {
 *   "version": 1,
 *   "projects": {
 *     "harness": {
 *       "title": "DeepSeek Harness",
 *       "devices": { "device-8a4d5777d969": "E:\\DeepSeek Harness" }
 *     }
 *   }
 * }
 */
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeUnicode } from './format.mjs'
import { jsonText, writeFileAtomic } from './atomic-write.mjs'

export const META_FILE = 'projects.json'
export const PROTOCOL_FILE = 'protocol.json'
export const PROTOCOL_VERSION = 3
export const MIN_CLIENT = '1.5.3'

/**
 * Явный протокол зеркала для новых сборок: ledger вместо tombstones и
 * snapshot-история вместо «удалить только текущую версию».
 * @returns {{v:number, minClient:string, ledger:string, history:string}}
 */
export function protocolDescriptor() {
  return { v: PROTOCOL_VERSION, minClient: MIN_CLIENT, ledger: 'deletions', history: 'snapshot' }
}

export async function writeProtocol(repoDir) {
  await writeFileAtomic(join(repoDir, PROTOCOL_FILE), jsonText(protocolDescriptor()))
  return protocolDescriptor()
}

export async function readProtocol(repoDir) {
  try {
    const parsed = JSON.parse(await readFile(join(repoDir, PROTOCOL_FILE), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Фактический формат зеркала.
 *
 * Новая сборка пишет явную отметку `dsh.format` (LOG_FORMAT на момент отправки).
 * У старых зеркал такой отметки нет — там есть только версия схемы
 * `projects.json` (`version`), поэтому она используется как запасной источник.
 * undefined — формат неизвестен, проверять нечего.
 *
 * @param meta — результат readMeta().
 * @returns число или undefined.
 */
export function readMirrorFormat(meta) {
  const explicit = Number(meta?.dsh?.format)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const schema = Number(meta?.version)
  if (Number.isFinite(schema) && schema > 0) return schema
  return undefined
}

export async function readMeta(repoDir) {
  const path = join(repoDir, META_FILE)
  if (!existsSync(path)) return { version: 1, projects: {} }
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.projects !== 'object' || parsed.projects === null) {
      return { version: 1, projects: {} }
    }
    return { version: 1, ...parsed, projects: parsed.projects }
  } catch {
    return { version: 1, projects: {} }
  }
}

/** Записать проект устройства в метаданные; возвращает изменённый объект. */
export function mergeDevice(meta, { projectId, title, deviceId, path }) {
  const projects = { ...(meta.projects ?? {}) }
  const current = projects[projectId] ?? { title: title ?? projectId, devices: {} }
  projects[projectId] = {
    title: current.title ?? title ?? projectId,
    devices: { ...(current.devices ?? {}), [deviceId]: path },
  }
  // Отметка версии/формата DSH не относится к проектам, но терять её нельзя:
  // иначе сверка версий перестанет работать после первого же push.
  return { version: 1, projects, ...(meta?.dsh !== undefined ? { dsh: meta.dsh } : {}) }
}

export async function writeMeta(repoDir, meta) {
  await writeFileAtomic(join(repoDir, META_FILE), jsonText(meta))
}

/**
 * Ключ имени проекта для сопоставления: NFC, нижний регистр, только буквы и
 * цифры любого алфавита.
 *
 * Кириллица/эмодзи-имена раньше вырезались (`[^a-z0-9]`) и давали пустой ключ —
 * проект `Проект` не сопоставлялся ни с чем. Теперь ключ одинаков для
 * `DeepSeek Harness`, `deepseek-harness` и NFD-варианта названия: регистр и
 * разделители не значимы (так устроены APFS по умолчанию и NTFS), а разные
 * проекты по-прежнему различаются (`Проект` ≠ `Проект2`, латиница и кириллица
 * не смешиваются).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function projectNameKey(value) {
  // NFKC не берём: он склеил бы лигатуры/полноширинные формы с обычными буквами
  // и мог бы свести разные проекты в один. NFC+lower — только эквивалентность
  // Unicode и регистр.
  return normalizeUnicode(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * Сопоставить неизвестный проект из зеркала с локальным путём: сравниваем
 * название проекта/его id с именем последней папки пути.
 *
 * Сравнение Unicode- и регистронезависимое (см. `projectNameKey`): заголовок
 * зеркала `DeepSeek Harness` находит папку `deepseek-harness`, NFD-вариант
 * названия — NFC-папку. Id проекта не меняется — это только поиск.
 *
 * @param {string} projectId id проекта в зеркале (`harness`, `deepseek-harness`)
 * @param {string} title человекочитаемое название проекта
 * @param {string[]} candidatePaths локальные пути рабочих пространств
 * @returns {string|undefined} первый подходящий путь
 */
export function matchProjectPath(projectId, title, candidatePaths) {
  if (!Array.isArray(candidatePaths)) return undefined
  const wanted = [projectNameKey(projectId), projectNameKey(title)].filter(value => value.length > 0)
  if (wanted.length === 0) return undefined
  let best
  for (const path of candidatePaths) {
    if (typeof path !== 'string' || path === '') continue
    const folder = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() ?? ''
    if (folder === '') continue
    const folderKey = projectNameKey(folder)
    if (folderKey === '' || !wanted.includes(folderKey)) continue
    if (best === undefined) best = path
  }
  return best
}
