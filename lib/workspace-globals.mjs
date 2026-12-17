/**
 * Синхронизация глобальных списков рабочих пространств DSH: архив и закрепление.
 *
 * DSH хранит их в локальном `storages/workspace.json`, а не в `workspace.json`
 * зеркала. Поэтому здесь — отдельный переносимый журнал операций
 * `workspace-global.json`: последняя операция по каждой сессии с ревизией,
 * временем и устройством-автором. Старые версии плагина этот файл не читают и
 * не удаляют.
 *
 * Локальный `dsh-sync/workspace-global-state.json` хранит последнюю ревизию
 * зеркала и снимок зеркального состояния. PUSH публикует отличия локальных
 * списков от снимка, PULL строит очередь действий из операций новее ревизии.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { samePath } from './format.mjs'

export const WORKSPACE_GLOBAL_MIRROR_FILE = 'workspace-global.json'
export const WORKSPACE_GLOBAL_STATE_FILE = join('dsh-sync', 'workspace-global-state.json')

const STATE_VERSION = 1
const KINDS = ['archived', 'pinned']

function normalizeIds(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))]
}

function normalizeEntry(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const rev = Number(entry.rev)
  if (!Number.isFinite(rev) || rev <= 0) return null
  return {
    value: entry.value === true,
    rev,
    at: typeof entry.at === 'string' ? entry.at : '',
    by: typeof entry.by === 'string' ? entry.by : '',
  }
}

function normalizeEntries(value) {
  const result = {}
  if (value === null || typeof value !== 'object') return result
  for (const [id, entry] of Object.entries(value)) {
    const normalized = normalizeEntry(entry)
    if (normalized !== null) result[id] = normalized
  }
  return result
}

function emptyMirror() {
  return { version: 1, rev: 0, archived: {}, pinned: {} }
}

function emptyLocalState() {
  return { version: STATE_VERSION, appliedRev: 0, archived: [], pinned: [] }
}

/** Прочитать отдельный переносимый журнал глобальных операций. */
export async function readWorkspaceGlobalMirror(repoDir) {
  const file = join(repoDir, WORKSPACE_GLOBAL_MIRROR_FILE)
  if (!existsSync(file)) return emptyMirror()
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return emptyMirror()
    return {
      version: 1,
      rev: Math.max(0, Number(parsed.rev) || 0),
      archived: normalizeEntries(parsed.archived),
      pinned: normalizeEntries(parsed.pinned),
    }
  } catch {
    return emptyMirror()
  }
}

async function writeWorkspaceGlobalMirror(repoDir, state) {
  const file = join(repoDir, WORKSPACE_GLOBAL_MIRROR_FILE)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify({
    version: 1,
    rev: state.rev,
    archived: state.archived,
    pinned: state.pinned,
  }, null, 2)}\n`, 'utf8')
}

/** Локальный снимок последней применённой ревизии зеркала. */
export async function readWorkspaceGlobalState(home) {
  const file = join(home, WORKSPACE_GLOBAL_STATE_FILE)
  if (!existsSync(file)) return { ...emptyLocalState(), found: false }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return { ...emptyLocalState(), found: false }
    return {
      version: 1,
      found: true,
      appliedRev: Math.max(0, Number(parsed.appliedRev) || 0),
      archived: normalizeIds(parsed.archived),
      pinned: normalizeIds(parsed.pinned),
    }
  } catch {
    return { ...emptyLocalState(), found: false }
  }
}

/** Записать снимок зеркального состояния (после PULL/применения очереди). */
export async function writeWorkspaceGlobalState(home, state) {
  const file = join(home, WORKSPACE_GLOBAL_STATE_FILE)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify({
    version: STATE_VERSION,
    appliedRev: Math.max(0, Number(state?.appliedRev) || 0),
    archived: normalizeIds(state?.archived),
    pinned: normalizeIds(state?.pinned),
  }, null, 2)}\n`, 'utf8')
}

/** Локальные списки DSH из его стора (только чтение). */
export async function readLocalGlobalLists(home) {
  try {
    const parsed = JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
    return {
      found: true,
      archived: normalizeIds(parsed?.global?.archivedSessionIds),
      pinned: normalizeIds(parsed?.global?.pinnedSessionIds),
    }
  } catch {
    return { found: false, archived: [], pinned: [] }
  }
}

function stateSets(state) {
  return {
    archived: new Set(normalizeIds(state?.archived)),
    pinned: new Set(normalizeIds(state?.pinned)),
  }
}

/**
 * PUSH: отправить в зеркало изменения локальных списков архива/закрепления.
 * При первом запуске публикуем только новые для зеркала значения, чтобы не
 * затереть архив/закрепления другого устройства.
 */
export async function pushWorkspaceGlobals({ home, repoDir, deviceId = '', dryRun = false } = {}) {
  const local = await readLocalGlobalLists(home)
  const prior = await readWorkspaceGlobalState(home)
  const mirror = await readWorkspaceGlobalMirror(repoDir)
  const changedIds = { archived: new Set(), pinned: new Set() }
  const nextState = { archived: new Set(prior.archived), pinned: new Set(prior.pinned) }

  for (const kind of KINDS) {
    const localSet = new Set(local[kind])
    const priorSet = new Set(prior[kind])
    const ids = new Set([...localSet, ...priorSet])
    for (const id of ids) {
      const wanted = localSet.has(id)
      const known = prior.found ? priorSet.has(id) : false
      if (prior.found ? wanted !== known : wanted) changedIds[kind].add(id)
    }
  }

  let changed = 0
  let rev = mirror.rev
  const publish = (kind, id) => {
    const wanted = new Set(local[kind]).has(id)
    rev += 1
    mirror[kind][id] = {
      value: wanted,
      rev,
      at: new Date().toISOString(),
      by: String(deviceId ?? ''),
    }
    if (wanted) nextState[kind].add(id)
    else nextState[kind].delete(id)
    changed += 1
  }
  for (const kind of KINDS) for (const id of changedIds[kind]) publish(kind, id)

  if (!dryRun) {
    if (changed > 0) {
      mirror.rev = rev
      await writeWorkspaceGlobalMirror(repoDir, mirror)
    }
    // Снимок хранит последнее зеркальное состояние: применяем только что
    // опубликованные значения, не сдвигая appliedRev (чужие новые ревизии
    // применит следующий PULL).
    await writeWorkspaceGlobalState(home, {
      appliedRev: prior.appliedRev,
      archived: [...nextState.archived],
      pinned: [...nextState.pinned],
    })
  }
  return {
    changed,
    changedArchived: changedIds.archived.size,
    changedPinned: changedIds.pinned.size,
    rev,
  }
}

/**
 * PULL: построить очередь изменений архива/закрепления из операций зеркала.
 * Возвращает список действий для host-части и целевое зеркальное состояние.
 */
export async function planWorkspaceGlobalsPull({ home, repoDir, deviceId = '' } = {}) {
  const local = await readLocalGlobalLists(home)
  const prior = await readWorkspaceGlobalState(home)
  const mirror = await readWorkspaceGlobalMirror(repoDir)
  const target = stateSets(prior)
  const actions = {
    archiveSessionIds: [],
    unarchiveSessionIds: [],
    pinSessionIds: [],
    unpinSessionIds: [],
  }

  for (const kind of KINDS) {
    for (const [id, entry] of Object.entries(mirror[kind])) {
      if (entry.rev <= prior.appliedRev) continue
      if (entry.value) target[kind].add(id)
      else target[kind].delete(id)
      // Собственные операции не превращаем в откат более свежего локального
      // действия: они лишь обновляют снимок зеркала, а PUSH отправит разницу.
      if (entry.by === String(deviceId ?? '') && deviceId !== '') continue
      const localHas = local[kind].includes(id)
      if (entry.value === localHas) continue
      if (kind === 'archived') {
        if (entry.value) actions.archiveSessionIds.push(id)
        else actions.unarchiveSessionIds.push(id)
      } else if (entry.value) actions.pinSessionIds.push(id)
      else actions.unpinSessionIds.push(id)
    }
  }

  const pending = Object.values(actions).some(ids => ids.length > 0)
  return {
    ...actions,
    pending,
    mirrorRev: mirror.rev,
    archived: [...target.archived].sort(),
    pinned: [...target.pinned].sort(),
    localArchived: local.archived,
    localPinned: local.pinned,
  }
}

/** Записать снимок применённого зеркального состояния после PULL. */
export async function commitWorkspaceGlobalsPull(home, state) {
  await writeWorkspaceGlobalState(home, {
    appliedRev: state.mirrorRev,
    archived: state.archived,
    pinned: state.pinned,
  })
}

/**
 * Применить очередь archive/pin/unarchive/unpin к DSH workspaceRegistry.
 * Удалённая на другом устройстве сессия даёт WorkspaceUnknownSessionError —
 * такое действие считается выполненным, иначе очередь никогда не сдвинется.
 */
export async function applyWorkspaceGlobals(registry, pending) {
  const actions = [
    ['archiveSessionIds', 'archiveSession', { stopActivity: false }],
    ['unarchiveSessionIds', 'unarchiveSession'],
    ['pinSessionIds', 'pinSession'],
    ['unpinSessionIds', 'unpinSession'],
  ]
  let changed = 0
  let unknown = 0
  let failed = 0
  for (const [key, method, options] of actions) {
    for (const id of Array.isArray(pending?.[key]) ? pending[key] : []) {
      try {
        if (registry === undefined || registry === null || typeof registry[method] !== 'function') {
          throw new Error(`workspaceRegistry.${method} is unavailable`)
        }
        if (options === undefined) await registry[method](id)
        else await registry[method](id, options)
        changed += 1
      } catch (error) {
        const name = error && typeof error === 'object' ? String(error.name ?? '') : ''
        const message = error instanceof Error ? error.message : String(error)
        if (name === 'WorkspaceUnknownSessionError'
          || /live sessions and session persistence hold no such session/i.test(message)) {
          changed += 1
          unknown += 1
        } else {
          failed += 1
        }
      }
    }
  }
  return { changed, unknown, failed }
}

/** Совпадает ли путь с одним из проектов (для уборки легаси-автофорков). */
export function matchesProjectPath(path, config) {
  if (typeof path !== 'string' || path === '') return false
  return Object.values(config?.projects ?? {}).some(entry =>
    typeof entry?.path === 'string' && entry.path !== '' && samePath(entry.path, path))
}
