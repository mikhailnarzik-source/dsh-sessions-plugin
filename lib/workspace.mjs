/**
 * Привязка сессий к рабочим пространствам между устройствами.
 *
 * DSH хранит рабочие пространства в `~/.dsh/storages/workspace.json`: это
 * «unit» с таблицей `workspaces` (`path`, `title`, `sessionIds`) и глобальными
 * полями (`defaultWorkspaceId`, `pinnedSessionIds`, `archivedSessionIds`).
 *
 * В зеркало уезжает только переносимая часть: нейтрализованный путь (или
 * идентификатор проекта), название и список сессий. Глобальные поля и
 * идентификаторы рабочих пространств — машинные: на другом устройстве они
 * свои, и возить их нельзя.
 *
 * Приём не пишет в стор DSH: владелец файла — сам DSH, и правка «мимо реестра»
 * разошлась бы с его состоянием. Вместо этого строится план привязки, который
 * host-часть применяет через `workspaceRegistry.attachSession()`.
 *
 * Исключение — страховка от потери привязок (инцидент 01.12): если за время
 * приёма из `workspace.json` пропали sessionIds, они возвращаются union'ом с
 * бэкапом рядом (`restoreWorkspaceSessionIds`). Ничего не удаляется.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { canonicalCwd } from './config.mjs'
import { samePath, normalizePath } from './format.mjs'
import {
  commitWorkspaceGlobalsPull,
  planWorkspaceGlobalsPull,
  pushWorkspaceGlobals,
} from './workspace-globals.mjs'

export const MIRROR_WORKSPACE_FILE = 'workspace.json'
export const WORKSPACE_STORE = join('storages', 'workspace.json')
export const PENDING_WORKSPACE_FILE = 'workspace-pending.json'
export const MIRROR_WORKSPACE_VERSION = 1

/** Токен домашнего каталога в зеркале. */
const HOME_TOKEN = '${HOME}'

/**
 * Домашний каталог — не рабочее пространство: если другое устройство
 * отправило в зеркало workspace с путём «${HOME}» (или самим C:\\Users\\Narzik),
 * не создаём его здесь и не привязываем к нему сессии.
 */
export function isHomeWorkspacePath(value, neutralizer) {
  const raw = String(value ?? '').trim()
  if (raw === '') return false
  if (raw === HOME_TOKEN || raw === '$HOME' || raw === '~') return true
  const localized = typeof neutralizer?.localizePath === 'function' ? neutralizer.localizePath(raw) : raw
  return samePath(localized, homedir())
}

function normalizeIds(value) {
  if (!Array.isArray(value)) return []
  const ids = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const id = item.trim()
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

/** Прочитать стор рабочих пространств (только чтение). */
export async function readLocalWorkspaces(home) {
  const file = join(home, WORKSPACE_STORE)
  const empty = { found: false, workspaces: [], global: null }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const table = parsed?.tables?.workspaces
    if (table === null || typeof table !== 'object') return { ...empty, found: true }
    const workspaces = []
    for (const [id, record] of Object.entries(table)) {
      if (record === null || typeof record !== 'object') continue
      if (typeof record.path !== 'string' || record.path === '') continue
      workspaces.push({
        id,
        path: record.path,
        title: typeof record.title === 'string' && record.title !== '' ? record.title : record.path,
        sessionIds: normalizeIds(record.sessionIds),
      })
    }
    return { found: true, workspaces, global: parsed?.global ?? null }
  } catch {
    return empty
  }
}

// --- страховка workspace.json от потери sessionIds (инцидент 01.12) --------
//
// 01.12 pull с pullOnly-алиасом принял сессии, а host переписал
// `~/.dsh/storages/workspace.json` документом без двух id: привязки пропали.
// Приём в этот файл не пишет (владелец — DSH), но обязан заметить потерю:
// снимок «до» и union после. Ничего не удаляем и другие поля не меняем.

/** Метка времени для бэкапа: безопасная для имени файла. */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** Разобрать workspace.json; BOM (если есть) не мешает. */
function parseWorkspaceStore(raw) {
  try {
    return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

/**
 * Снимок стора рабочих пространств перед приёмом: какие sessionIds за каким
 * workspace числились. Только чтение; ошибки не всплывают — приём важнее.
 *
 * @returns {{found: boolean, file: string, workspaces: Map<string, string[]>, raw?: Buffer}}
 */
export async function snapshotWorkspaceStore(home) {
  const file = join(home, WORKSPACE_STORE)
  const empty = { found: false, file, workspaces: new Map() }
  if (!existsSync(file)) return empty
  let raw
  try {
    raw = await readFile(file)
  } catch {
    return empty
  }
  const parsed = parseWorkspaceStore(raw)
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') return empty
  const table = parsed?.tables?.workspaces
  if (table === null || typeof table !== 'object') return empty
  const workspaces = new Map()
  for (const [id, record] of Object.entries(table)) {
    if (record === null || typeof record !== 'object') continue
    workspaces.set(id, normalizeIds(record.sessionIds))
  }
  return { found: true, file, workspaces, raw }
}

/**
 * Восстановить sessionIds, пропавшие из workspace.json за время приёма.
 *
 * Снимок «до» сравнивается с текущим файлом: недостающие id дописываются в
 * конец списка своего workspace (union). Существующие id, глобальные поля и
 * записи workspace не трогаются — файл не удаляет ничего. Запись атомарная
 * (tmp+rename) и без BOM; рядом остаётся бэкап `workspace.json.before-pull-*`.
 *
 * @returns {{changed: boolean, restoredIds: string[], workspaces: Array<{workspaceId: string, restored: string[]}>, backup: string, file: string}}
 */
export async function restoreWorkspaceSessionIds({ home, snapshot } = {}) {
  const result = { changed: false, restoredIds: [], workspaces: [], backup: '', file: join(home, WORKSPACE_STORE) }
  if (snapshot === undefined || snapshot === null || snapshot.found !== true) return result
  if (!(snapshot.workspaces instanceof Map) || snapshot.workspaces.size === 0) return result
  result.file = snapshot.file
  let raw
  try {
    raw = await readFile(snapshot.file)
  } catch {
    return result
  }
  const parsed = parseWorkspaceStore(raw)
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') return result
  const table = parsed?.tables?.workspaces
  if (table === null || typeof table !== 'object') return result
  const restoredIds = []
  const workspaces = []
  for (const [workspaceId, previousIds] of snapshot.workspaces) {
    const record = table[workspaceId]
    if (record === null || typeof record !== 'object') continue
    // Непонятная структура — не трогаем: чужие поля и форматы не переписываем.
    if (!Array.isArray(record.sessionIds)) continue
    const current = normalizeIds(record.sessionIds)
    const missing = previousIds.filter(id => !current.includes(id))
    if (missing.length === 0) continue
    record.sessionIds = [...current, ...missing]
    workspaces.push({ workspaceId, restored: missing })
    for (const id of missing) if (!restoredIds.includes(id)) restoredIds.push(id)
  }
  if (workspaces.length === 0) return result
  const backup = `${snapshot.file}.before-pull-${stamp()}`
  try {
    // Копия ровно тех байтов, что были в файле до правки (с BOM, если он был).
    await writeFile(backup, raw)
  } catch {
    // Без бэкапа не переписываем: это и есть страховка от повторной потери.
    return result
  }
  const tmp = `${snapshot.file}.${process.pid}.before-pull.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
    await rename(tmp, snapshot.file)
  } catch {
    await rm(tmp, { force: true }).catch(() => {})
    return result
  }
  return { changed: true, restoredIds, workspaces, backup, file: snapshot.file }
}

/** Какие рабочие пространства уже привязаны к этой машине (id сессий). */
export function attachedSessionIds(local) {
  const ids = new Set()
  for (const workspace of local?.workspaces ?? []) {
    for (const id of workspace.sessionIds) ids.add(id)
  }
  return ids
}

/**
 * Id сессий, привязанных к рабочим пространствам локального стора, включая
 * закреплённые и заархивированные глобальные списки. Нужны авто-карантину:
 * привязанную (даже пустую) сессию он не трогает.
 */
export async function workspaceAttachedSessionIds(home) {
  const local = await readLocalWorkspaces(home)
  const ids = attachedSessionIds(local)
  const global = local?.global
  if (global !== null && global !== undefined && typeof global === 'object') {
    for (const key of ['pinnedSessionIds', 'archivedSessionIds']) {
      for (const id of normalizeIds(global[key])) ids.add(id)
    }
  }
  return ids
}

/**
 * Убрать из `workspace.json` только заданные id сессий (union guard: остальные
 * id и все прочие поля остаются нетронутыми). Используется авто-карантином
 * пустых сессий: каталога больше нет, ссылка на него в списке пространства
 * должна исчезнуть — но только эта, не соседние.
 *
 * Перед записью рядом кладётся бэкап `workspace.json.before-<label>-<stamp>`;
 * без успешного бэкапа файл не переписывается.
 *
 * @returns {{changed: boolean, removed: string[], backup: string, file: string}}
 */
export async function detachWorkspaceSessionIds({ home, ids, label = 'blank', now = Date.now() } = {}) {
  const wanted = new Set(normalizeIds(ids))
  const result = { changed: false, removed: [], backup: '', file: join(home, WORKSPACE_STORE) }
  if (wanted.size === 0) return result
  let raw
  try {
    raw = await readFile(result.file)
  } catch {
    return result
  }
  const parsed = parseWorkspaceStore(raw)
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') return result
  const removed = []
  const alive = id => {
    if (!wanted.has(id)) return true
    if (!removed.includes(id)) removed.push(id)
    return false
  }
  const table = parsed?.tables?.workspaces
  if (table !== null && table !== undefined && typeof table === 'object') {
    for (const record of Object.values(table)) {
      if (record === null || typeof record !== 'object') continue
      if (!Array.isArray(record.sessionIds)) continue
      const current = normalizeIds(record.sessionIds)
      const kept = current.filter(alive)
      if (kept.length !== current.length) record.sessionIds = kept
    }
  }
  const global = parsed?.global
  if (global !== null && global !== undefined && typeof global === 'object') {
    for (const key of ['pinnedSessionIds', 'archivedSessionIds']) {
      if (!Array.isArray(global[key])) continue
      const current = normalizeIds(global[key])
      const kept = current.filter(alive)
      if (kept.length !== current.length) global[key] = kept
    }
  }
  if (removed.length === 0) return result
  const stampValue = new Date(Number.isFinite(now) ? now : Date.now()).toISOString().replace(/[:.]/g, '-')
  const backup = `${result.file}.before-${label}-${stampValue}`
  try {
    // Копия ровно тех байтов, что были до правки (с BOM, если он был).
    await writeFile(backup, raw)
  } catch {
    return result
  }
  const tmp = `${result.file}.${process.pid}.${label}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
    await rename(tmp, result.file)
  } catch {
    await rm(tmp, { force: true }).catch(() => {})
    return result
  }
  return { changed: true, removed, backup, file: result.file }
}

/** Идентификатор проекта для пути или undefined. */
export function projectIdForPath(config, path) {
  if (typeof path !== 'string' || path === '') return undefined
  for (const [projectId, entry] of Object.entries(config?.projects ?? {})) {
    if (typeof entry?.path === 'string' && samePath(entry.path, path)) return projectId
  }
  return undefined
}

/** Переносимый путь рабочего пространства для зеркала. */
export function portableWorkspacePath(path, { config, neutralizer }) {
  const projectId = projectIdForPath(config, path)
  if (projectId !== undefined) return { path: canonicalCwd(projectId), projectId }
  return { path: neutralizer.neutralizePath(path) }
}

function entryKey(entry) {
  if (typeof entry?.projectId === 'string' && entry.projectId !== '') return `project:${entry.projectId}`
  return `path:${normalizePath(String(entry?.path ?? ''))}`
}

/** Прочитать зеркало рабочих пространств. */
export async function readWorkspaceMirror(repoDir) {
  const file = join(repoDir, MIRROR_WORKSPACE_FILE)
  const empty = { version: MIRROR_WORKSPACE_VERSION, workspaces: [] }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.workspaces)) return empty
    const workspaces = []
    for (const item of parsed.workspaces) {
      if (item === null || typeof item !== 'object') continue
      if (typeof item.path !== 'string' || item.path === '') continue
      workspaces.push({
        path: item.path,
        projectId: typeof item.projectId === 'string' && item.projectId !== '' ? item.projectId : undefined,
        title: typeof item.title === 'string' && item.title !== '' ? item.title : item.path,
        sessionIds: normalizeIds(item.sessionIds),
      })
    }
    return { version: MIRROR_WORKSPACE_VERSION, workspaces }
  } catch {
    return empty
  }
}

/**
 * Собрать зеркало из локальных рабочих пространств и объединить с уже
 * лежащим в зеркале: записи другого устройства не должны потеряться от
 * отправки этого, а идентификаторы сессий объединяются.
 */
export async function pushWorkspace({ home, config, repoDir, neutralizer }) {
  const local = await readLocalWorkspaces(home)
  const existing = await readWorkspaceMirror(repoDir)
  const merged = new Map()
  for (const entry of existing.workspaces) {
    if (isHomeWorkspacePath(entry.path, neutralizer)) continue
    merged.set(entryKey(entry), entry)
  }

  let workspaces = 0
  let added = 0
  for (const workspace of local.workspaces) {
    if (isHomeWorkspacePath(workspace.path, neutralizer)) continue
    const portable = portableWorkspacePath(workspace.path, { config, neutralizer })
    const candidate = {
      path: portable.path,
      ...(portable.projectId !== undefined ? { projectId: portable.projectId } : {}),
      title: workspace.title,
      sessionIds: [...workspace.sessionIds],
    }
    const key = entryKey(candidate)
    const previous = merged.get(key)
    const sessionIds = [...new Set([...(previous?.sessionIds ?? []), ...candidate.sessionIds])].sort()
    merged.set(key, { ...previous, ...candidate, sessionIds })
    workspaces += 1
    if (previous === undefined) added += 1
  }

  const value = {
    version: MIRROR_WORKSPACE_VERSION,
    workspaces: [...merged.values()].sort((a, b) => String(a.title).localeCompare(String(b.title))),
  }
  if (!existsSync(repoDir)) return { ok: false, written: false, workspaces, added, reason: 'каталог зеркала недоступен' }
  await writeFile(join(repoDir, MIRROR_WORKSPACE_FILE), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  let globals = { changed: 0, changedArchived: 0, changedPinned: 0, rev: 0 }
  try {
    globals = await pushWorkspaceGlobals({ home, repoDir, deviceId: config.deviceId })
  } catch {
    // Глобальные списки — дополнение; сбой их чтения не должен отменять
    // перенос рабочих пространств.
  }
  return {
    ok: true,
    written: true,
    workspaces,
    added,
    sessions: value.workspaces.reduce((total, item) => total + item.sessionIds.length, 0),
    globalChanged: globals.changed,
    globalRev: globals.rev,
  }
}

/** Нормализованное имя последней папки пути. */
function folderName(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean)
  return (parts.pop() ?? '').toLowerCase()
}

/**
 * Найти локальное рабочее пространство для записи зеркала.
 * @returns {{by: 'project'|'path'|'folder', workspace: object} | undefined}
 */
export function matchLocalWorkspace(entry, { config, local, neutralizer }) {
  if (isHomeWorkspacePath(entry?.path, neutralizer)) return undefined
  const byPath = (path) => (local?.workspaces ?? []).find(workspace => samePath(workspace.path, path))
  if (typeof entry.projectId === 'string' && entry.projectId !== '') {
    const configured = config?.projects?.[entry.projectId]?.path
    if (typeof configured === 'string' && configured !== '') {
      const hit = byPath(configured)
      if (hit !== undefined) return { by: 'project', workspace: hit }
    }
  }
  const localized = neutralizer.localizePath(entry.path)
  const byExact = byPath(localized)
  if (byExact !== undefined) return { by: 'path', workspace: byExact }
  const wanted = folderName(localized)
  if (wanted === '') return undefined
  const byFolder = (local?.workspaces ?? []).find(workspace => folderName(workspace.path) === wanted)
  return byFolder === undefined ? undefined : { by: 'folder', workspace: byFolder }
}

/**
 * id сессий, реально лежащих в локальном sessions-каталоге. Нужен, чтобы не
 * тащить в вечную очередь привязки id давно отсутствующих сессий. null —
 * каталога сессий ещё нет, фильтр не применяется (свежий/тестовый профиль).
 */
function existingLocalSessionIds(home) {
  try {
    const root = join(home, 'sessions')
    if (!existsSync(root)) return null
    const ids = new Set()
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue
      for (const entry of readdirSync(join(root, project.name), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        ids.add(entry.name.startsWith('session-') ? entry.name : `session-${entry.name}`)
      }
    }
    return ids
  } catch {
    return null
  }
}

/**
 * План привязки: что из зеркала уже совпало с локальными рабочими
 * пространствами, какие сессии нужно привязать и какие записи остались без
 * пары (подсказка в панели).
 */
export async function planWorkspace({ home, config, repoDir, neutralizer, local }) {
  const store = local ?? await readLocalWorkspaces(home)
  const mirror = await readWorkspaceMirror(repoDir)
  const matched = []
  const pendingAttach = []
  const hints = []
  const existingSessions = existingLocalSessionIds(home)
  for (const entry of mirror.workspaces) {
    if (isHomeWorkspacePath(entry.path, neutralizer)) continue
    const hit = matchLocalWorkspace(entry, { config, local: store, neutralizer })
    if (hit === undefined) {
      hints.push({
        title: entry.title,
        path: neutralizer.localizePath(entry.path),
        projectId: entry.projectId ?? '',
        sessionIds: entry.sessionIds,
        reason: 'нет рабочего пространства с таким путём на этом устройстве',
      })
      continue
    }
    const known = new Set(hit.workspace.sessionIds)
    const fresh = entry.sessionIds.filter(id => !known.has(id)
      && (existingSessions === null || existingSessions.has(id)))
    matched.push({
      workspaceId: hit.workspace.id,
      path: hit.workspace.path,
      title: hit.workspace.title,
      by: hit.by,
      sessionIds: entry.sessionIds,
    })
    if (fresh.length > 0) {
      pendingAttach.push({
        workspaceId: hit.workspace.id,
        path: hit.workspace.path,
        title: hit.workspace.title,
        sessionIds: fresh,
      })
    }
  }
  return {
    mirrorWorkspaces: mirror.workspaces.length,
    localWorkspaces: store.workspaces.length,
    matched,
    pendingAttach,
    hints,
    missingLocalStore: store.found === false,
  }
}

/** Сохранить план привязки, чтобы host применил его через реестр. */
export async function writeWorkspacePending(home, plan) {
  const file = join(home, 'dsh-sync', PENDING_WORKSPACE_FILE)
  const globalActions = ['archiveSessionIds', 'unarchiveSessionIds', 'pinSessionIds', 'unpinSessionIds']
    .flatMap(key => Array.isArray(plan?.[key]) ? plan[key] : [])
  if ((plan?.pendingAttach ?? []).length === 0 && globalActions.length === 0) {
    await rm(file, { force: true }).catch(() => {})
    return { written: false, pending: 0 }
  }
  await mkdir(join(home, 'dsh-sync'), { recursive: true })
  await writeFile(file, `${JSON.stringify({
    version: 1,
    at: new Date().toISOString(),
    pendingAttach: plan.pendingAttach,
    hints: plan.hints,
    ...(Array.isArray(plan.archiveSessionIds) ? { archiveSessionIds: plan.archiveSessionIds } : {}),
    ...(Array.isArray(plan.unarchiveSessionIds) ? { unarchiveSessionIds: plan.unarchiveSessionIds } : {}),
    ...(Array.isArray(plan.pinSessionIds) ? { pinSessionIds: plan.pinSessionIds } : {}),
    ...(Array.isArray(plan.unpinSessionIds) ? { unpinSessionIds: plan.unpinSessionIds } : {}),
    ...(Number.isFinite(Number(plan.mirrorRev)) ? { mirrorRev: Number(plan.mirrorRev) } : {}),
    ...(Array.isArray(plan.archived) ? { archived: plan.archived } : {}),
    ...(Array.isArray(plan.pinned) ? { pinned: plan.pinned } : {}),
  }, null, 2)}\n`, 'utf8')
  return { written: true, pending: plan.pendingAttach.length }
}

export async function readWorkspacePending(home) {
  try {
    const parsed = JSON.parse(await readFile(join(home, 'dsh-sync', PENDING_WORKSPACE_FILE), 'utf8'))
    return {
      at: parsed?.at ?? '',
      pendingAttach: Array.isArray(parsed?.pendingAttach) ? parsed.pendingAttach : [],
      hints: Array.isArray(parsed?.hints) ? parsed.hints : [],
      archiveSessionIds: Array.isArray(parsed?.archiveSessionIds) ? parsed.archiveSessionIds : [],
      unarchiveSessionIds: Array.isArray(parsed?.unarchiveSessionIds) ? parsed.unarchiveSessionIds : [],
      pinSessionIds: Array.isArray(parsed?.pinSessionIds) ? parsed.pinSessionIds : [],
      unpinSessionIds: Array.isArray(parsed?.unpinSessionIds) ? parsed.unpinSessionIds : [],
      mirrorRev: Number.isFinite(Number(parsed?.mirrorRev)) ? Number(parsed.mirrorRev) : 0,
      archived: Array.isArray(parsed?.archived) ? parsed.archived : [],
      pinned: Array.isArray(parsed?.pinned) ? parsed.pinned : [],
    }
  } catch {
    return {
      at: '', pendingAttach: [], hints: [],
      archiveSessionIds: [], unarchiveSessionIds: [], pinSessionIds: [], unpinSessionIds: [],
      mirrorRev: 0, archived: [], pinned: [],
    }
  }
}

export async function clearWorkspacePending(home) {
  await rm(join(home, 'dsh-sync', PENDING_WORKSPACE_FILE), { force: true }).catch(() => {})
}

/** Приём: посчитать план и сохранить его для host-части. */
export async function pullWorkspace({ home, config, repoDir, neutralizer, dryRun = false, extraAttach = [] }) {
  const plan = await planWorkspace({ home, config, repoDir, neutralizer })
  // Автофорки (копии, созданные при развилке версий) отсутствуют в
  // зеркальном workspace.json: их только что создал pull. Привязываем каждую
  // к локальному рабочему пространству с тем же путём, что у исходной сессии,
  // — иначе копия навсегда остаётся в «Разгруппировано».
  if (Array.isArray(extraAttach) && extraAttach.length > 0) {
    try {
      const store = await readLocalWorkspaces(home)
      for (const item of extraAttach) {
        const sessionId = typeof item?.sessionId === 'string' ? item.sessionId : ''
        const path = typeof item?.path === 'string' ? item.path : ''
        if (sessionId === '' || path === '') continue
        const workspace = store.workspaces.find(candidate => samePath(candidate.path, path))
        if (workspace === undefined) continue
        if (workspace.sessionIds.includes(sessionId)) continue
        const already = plan.matched.find(candidate => candidate.workspaceId === workspace.id)
        if (already !== undefined && already.sessionIds.includes(sessionId)) continue
        let pending = plan.pendingAttach.find(candidate => candidate.workspaceId === workspace.id)
        if (pending === undefined) {
          pending = {
            workspaceId: workspace.id,
            path: workspace.path,
            title: workspace.title,
            sessionIds: [],
          }
          plan.pendingAttach.push(pending)
        }
        if (!pending.sessionIds.includes(sessionId)) pending.sessionIds.push(sessionId)
      }
    } catch {
      // привязка копий — вспомогательный шаг, приём не отменяется
    }
  }
  let globalPlan = {
    pending: false, mirrorRev: 0, archived: [], pinned: [],
    archiveSessionIds: [], unarchiveSessionIds: [], pinSessionIds: [], unpinSessionIds: [],
  }
  try {
    globalPlan = await planWorkspaceGlobalsPull({ home, repoDir, deviceId: config.deviceId })
  } catch {
    // Сбой чтения архивных списков не должен ломать перенос папок.
  }
  const combined = {
    ...plan,
    archiveSessionIds: globalPlan.archiveSessionIds,
    unarchiveSessionIds: globalPlan.unarchiveSessionIds,
    pinSessionIds: globalPlan.pinSessionIds,
    unpinSessionIds: globalPlan.unpinSessionIds,
    mirrorRev: globalPlan.mirrorRev,
    archived: globalPlan.archived,
    pinned: globalPlan.pinned,
  }
  let pending = { written: false, pending: 0 }
  if (!dryRun) {
    pending = await writeWorkspacePending(home, combined)
    if (!globalPlan.pending) await commitWorkspaceGlobalsPull(home, globalPlan).catch(() => {})
  }
  return {
    mirrorWorkspaces: plan.mirrorWorkspaces,
    localWorkspaces: plan.localWorkspaces,
    matched: plan.matched.length,
    toAttach: plan.pendingAttach.reduce((total, item) => total + item.sessionIds.length, 0),
    hints: plan.hints.length,
    pending: pending.pending,
    missingLocalStore: plan.missingLocalStore,
    archiveActions: globalPlan.archiveSessionIds.length + globalPlan.unarchiveSessionIds.length,
    pinActions: globalPlan.pinSessionIds.length + globalPlan.unpinSessionIds.length,
    globalPending: globalPlan.pending === true,
  }
}
