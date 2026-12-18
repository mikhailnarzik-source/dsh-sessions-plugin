/**
 * Защита уникальных веток при безвозвратном удалении.
 *
 * Форк-ветка может содержать события, которых нет в оставшейся версии
 * (родителе, другой копии или соседнем форке). Такое удаление — потеря
 * данных, а не очистка дубля. Здесь мы находим такие ветки и (по явному
 * разрешению) сохраняем их логи в `dsh-sync/unique-branch-archive/`.
 *
 * Субагентов не считаем ветками: их отдельные логи — часть работы родителя,
 * и удаление субагента не повод сравнивать его с родительским логом. Ветка —
 * это сессия-форк (есть parentSession, origin !== 'subagent').
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { listLocalSessions, listMirrorSessions } from './store.mjs'
import { canonicalSessionKey } from './session-modes.mjs'
import { semanticEvents } from './plan-utils.mjs'

const END_SEED_RE = /"type":"session\/end-seed"/
export const UNIQUE_BRANCH_ARCHIVE_DIR = 'unique-branch-archive'

function idKeyOf(session) {
  const value = session?.id ?? session?.header?.id ?? ''
  return canonicalSessionKey(typeof value === 'string' ? value : '')
}

function parentKeyOf(session) {
  const value = session?.header?.parentSession ?? session?.parent ?? ''
  return canonicalSessionKey(typeof value === 'string' ? value : '')
}

function isSubagent(session) {
  return session?.header?.origin === 'subagent'
}

function eventsOf(bytes) {
  return semanticEvents(bytes).filter(event => !END_SEED_RE.test(event))
}

async function sessionPool({ home, config = {} }) {
  const pool = []
  try {
    for (const session of await listLocalSessions(home)) pool.push({ item: session, source: 'local' })
  } catch {
    // локальный стор может быть пуст/недоступен — сравниваем с тем, что есть
  }
  const repoDir = typeof config?.repoDir === 'string' ? config.repoDir : ''
  if (repoDir !== '') {
    for (const projectId of Object.keys(config?.projects ?? {})) {
      try {
        for (const session of await listMirrorSessions(repoDir, projectId)) pool.push({ item: session, source: 'mirror' })
      } catch {
        // проекта может не быть в зеркале
      }
    }
  }
  return pool
}

function readSessionEvents(session) {
  try {
    return eventsOf(session.bytes)
  } catch {
    return undefined
  }
}

function titleOf(session) {
  const title = session?.header?.title
  return typeof title === 'string' ? title : ''
}

/**
 * Найти удаляемые форк-ветки, в которых есть события, отсутствующие у
 * остающихся родственных сессий (родитель, соседний форк, копия с тем же id).
 *
 * @returns {Promise<Array<{id:string,title:string,events:number,uniqueEvents:number,comparedWith:string[]}>>}
 */
export async function findUniqueBranches({ home, config = {}, ids = [] } = {}) {
  const deleting = new Set((Array.isArray(ids) ? ids : []).map(canonicalSessionKey).filter(Boolean))
  if (deleting.size === 0) return []
  const pool = await sessionPool({ home, config })
  const remaining = pool.filter(({ item }) => {
    const key = idKeyOf(item)
    return key !== '' && !deleting.has(key) && !isSubagent(item)
  })
  const targets = new Map()
  for (const entry of pool) {
    const key = idKeyOf(entry.item)
    if (key === '' || !deleting.has(key) || isSubagent(entry.item)) continue
    const list = targets.get(key) ?? []
    list.push(entry)
    targets.set(key, list)
  }
  const branches = []
  for (const [key, entries] of targets) {
    let targetEvents
    let targetSession
    for (const entry of entries) {
      if (idKeyOf(entry.item) !== key) continue
      const events = readSessionEvents(entry.item)
      if (events === undefined) continue
      if (targetEvents === undefined || events.length > targetEvents.length) {
        targetEvents = events
        targetSession = entry.item
      }
    }
    if (targetEvents === undefined || targetEvents.length === 0) continue
    const targetParent = parentKeyOf(targetSession)
    const related = remaining.filter(({ item }) => {
      const candidateKey = idKeyOf(item)
      const candidateParent = parentKeyOf(item)
      if (candidateKey === key) return true
      if (targetParent !== '' && candidateKey === targetParent) return true
      if (candidateParent === key) return true
      if (targetParent !== '' && candidateParent === targetParent) return true
      return false
    })
    if (related.length === 0) continue
    const known = new Set()
    const comparedWith = []
    for (const { item } of related) {
      const events = readSessionEvents(item)
      if (events === undefined) continue
      for (const event of events) known.add(event)
      if (typeof item.id === 'string' && item.id !== '') comparedWith.push(item.id)
    }
    if (comparedWith.length === 0) continue
    const uniqueEvents = targetEvents.filter(event => !known.has(event)).length
    if (uniqueEvents === 0) continue
    branches.push({
      id: typeof targetSession.id === 'string' && targetSession.id !== '' ? targetSession.id : key,
      title: titleOf(targetSession),
      events: targetEvents.length,
      uniqueEvents,
      comparedWith: [...new Set(comparedWith)],
    })
  }
  return branches.sort((left, right) => right.uniqueEvents - left.uniqueEvents || left.id.localeCompare(right.id))
}

/** Короткое предупреждение для плана/CLI. */
export function uniqueBranchesMessage(branches) {
  const list = Array.isArray(branches) ? branches : []
  if (list.length === 0) return ''
  const parts = list.map(branch => `${branch.id}: ${branch.uniqueEvents} уник. событий из ${branch.events} (остаётся: ${branch.comparedWith.join(', ')})`)
  return `ветки с уникальными событиями — ${parts.join('; ')}`
}

/**
 * Сохранить логи уникальных веток до безвозвратного удаления.
 * Копируются все найденные версии лога (локальная и зеркальная), рядом —
 * branch.json и README.txt с ручной инструкцией восстановления.
 */
export async function archiveUniqueBranches({ home, config = {}, branches = [], now = new Date() } = {}) {
  const list = Array.isArray(branches) ? branches : []
  if (list.length === 0) return { ok: true, dir: '', archived: [] }
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const root = join(home, 'dsh-sync', UNIQUE_BRANCH_ARCHIVE_DIR, stamp)
  const pool = await sessionPool({ home, config })
  const archived = []
  try {
    await mkdir(root, { recursive: true })
    for (const branch of list) {
      const key = canonicalSessionKey(branch.id)
      const matches = pool.filter(({ item }) => idKeyOf(item) === key)
      if (matches.length === 0) {
        return { ok: false, message: `не найден лог ветки ${branch.id}: архив не создан, удаление остановлено` }
      }
      const dir = join(root, branch.id)
      await mkdir(dir, { recursive: true })
      const saved = []
      let localIndex = 0
      let mirrorIndex = 0
      for (const { item, source } of matches) {
        let bytes
        try {
          bytes = item.bytes
        } catch {
          continue
        }
        const index = source === 'local' ? localIndex++ : mirrorIndex++
        const name = `${source}${index === 0 ? '' : `-${index + 1}`}.session.v4.jsonl.zstd`
        await writeFile(join(dir, name), bytes)
        saved.push(name)
        // Рядом с логом DSH может лежать session.json — сохраняем и его.
        const sourceDir = source === 'local'
          ? (typeof item.dir === 'string' ? item.dir : dirname(item.path ?? ''))
          : (typeof item.path === 'string' ? dirname(item.path) : '')
        for (const sidecar of ['session.json', 'deleted-at.json']) {
          if (sourceDir === '' || !existsSync(join(sourceDir, sidecar))) continue
          try {
            await writeFile(join(dir, `${source === 'local' ? 'local' : 'mirror'}-${sidecar}`), await readFile(join(sourceDir, sidecar)))
          } catch {
            // sidecar не критичен для сохранности событий
          }
        }
      }
      if (saved.length === 0) {
        return { ok: false, message: `не удалось прочитать лог ветки ${branch.id}: архив не создан, удаление остановлено` }
      }
      await writeFile(join(dir, 'branch.json'), `${JSON.stringify({
        id: branch.id,
        title: branch.title ?? '',
        events: branch.events,
        uniqueEvents: branch.uniqueEvents,
        comparedWith: branch.comparedWith,
        files: saved,
        archivedAt: new Date(now).toISOString(),
      }, null, 2)}\n`, 'utf8')
      archived.push({ id: branch.id, dir, files: saved })
    }
    await writeFile(join(root, 'README.txt'), [
      'Архив уникальных веток dsh-sessions (создан перед безвозвратным удалением).',
      'В каждой папке <id>/ лежит лог *.session.v4.jsonl.zstd и branch.json.',
      '',
      'Как восстановить вручную:',
      '  1. Создайте каталог сессии в локальном сторе DSH:',
      '     ~/.dsh/sessions/<bucket>/<id>/ (bucket — проект, например --C-harness--).',
      '  2. Скопируйте local.session.v4.jsonl.zstd (или его зеркальную версию)',
      '     в этот каталог под именем session.v4.jsonl.zstd.',
      '  3. Если есть local-session.json, переименуйте его в session.json.',
      '  4. Запустите DSH; при необходимости уберите id из журнала удалений.',
      '',
      'Важно: архив лежит в ~/.dsh/dsh-sync/unique-branch-archive и не синхронизируется.',
      '',
    ].join('\n'), 'utf8')
    return { ok: true, dir: root, archived }
  } catch (error) {
    return { ok: false, message: `не удалось сохранить архив веток: ${error instanceof Error ? error.message : String(error)}; ничего не удалено` }
  }
}
