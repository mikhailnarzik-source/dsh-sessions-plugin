/**
 * Общие хелперы плана «Проверить» и движка синхронизации.
 *
 * До этого модуля `lib/plan.mjs` держал собственные копии `headerOf`,
 * `groupsOf`, `relationOf`, `selectedProjects` и разбора версий, а `lib/sync.mjs`
 * — свои (аудит 23, п. 6). Копии расходились молча: план показывал бы одно,
 * push/pull делал другое. Теперь у обоих движков один экземпляр этих функций.
 *
 * Модуль — чистые чтения: ничего не пишет на диск и не ходит в сеть, поэтому
 * его можно использовать и из плана (read-only), и из push/pull.
 *
 * Намеренно НЕ вынесено (разное поведение, см. отчёт задачи):
 * - проверка формата зеркала: план смотрит только явную отметку `dsh.format`,
 *   а push/pull — `readMirrorFormat()` (у старых зеркал ещё и схему
 *   `projects.json`);
 * - сводка плана внутри push: шесть корзин без «дублей» и без удалений — это
 *   отчёт о действии прогона, а не план «Проверить».
 */
import { splitLog } from './store.mjs'
import { buildSessionGroups } from './session-groups.mjs'
import { isPullOnlyProject, projectEntries, validateProjects } from './config.mjs'

/**
 * Заголовок лога сессии; undefined — лог не читается (битый/пустой).
 *
 * @param bytes байты лога или undefined.
 */
export function headerOf(bytes) {
  if (bytes === undefined) return undefined
  try {
    return splitLog(bytes).header
  } catch {
    return undefined
  }
}

/**
 * Связи «родитель + субагенты» по набору сессий (стор или зеркало).
 *
 * Сессия берётся либо байтами лога (заголовок с `parentSession`), либо полем
 * `parent` — его отдаёт host-часть, когда байтов под рукой нет.
 *
 * @param sessions массив сессий `[{ id, bytes?, parent? }]`.
 * @returns {{ parentById: Map<string,string>, childrenByParent: Map<string,string[]> }}
 */
export function groupsOf(sessions) {
  return buildSessionGroups((sessions ?? []).map(session => ({
    id: session.id,
    // Заголовок предпочтительно готовый (`header`): у ленивых сессий стора
    // обращение к `bytes` читает файл целиком, а для связей хватает заголовка.
    header: session.header
      ?? headerOf(session.bytes)
      ?? (typeof session.parent === 'string' && session.parent.trim() !== ''
        ? { id: session.id, parentSession: session.parent.trim() }
        : undefined),
  })))
}

/** `prefix` — префикс `whole` по байтам. */
function isPrefix(prefix, whole) {
  return whole.length >= prefix.length && whole.subarray(0, prefix.length).equals(prefix)
}

/**
 * Отношение локального лога к зеркальному по хвосту событий:
 * - `same` — хвосты совпадают (логи равны по смыслу, заголовок не важен);
 * - `localAhead` — зеркало является префиксом локального (отправка допишет);
 * - `cloudAhead` — локальный является префиксом зеркального (приём допишет);
 * - `conflicts` — обе стороны дописали разное (склеить нельзя).
 *
 * Порядок аргументов — «локальный, зеркальный»; push планирует по той же
 * функции (`logRelation(canonical, existing)`), поэтому план и действие
 * совпадают по определению.
 *
 * @param localBytes байты локального лога.
 * @param mirrorBytes байты лога в зеркале.
 */
export function logRelation(localBytes, mirrorBytes) {
  let localTail
  let mirrorTail
  try {
    localTail = splitLog(localBytes).tail
    mirrorTail = splitLog(mirrorBytes).tail
  } catch {
    return 'conflicts'
  }
  if (localTail.equals(mirrorTail)) return 'same'
  // Локальный лог — префикс зеркального: в облаке больше событий.
  if (isPrefix(localTail, mirrorTail)) return 'cloudAhead'
  // Зеркальный лог — префикс локального: локально больше событий.
  if (isPrefix(mirrorTail, localTail)) return 'localAhead'
  return 'conflicts'
}

/**
 * Связи «родитель + субагенты» по нескольким наборам сессий (стор + зеркало).
 * Списки детей объединяются без повторов.
 *
 * @param views результаты `groupsOf()` в любом количестве.
 * @returns Map<родитель, дети[]>
 */
export function mergeChildren(...views) {
  const byId = new Map()
  for (const view of views) {
    for (const [parentId, children] of view?.childrenByParent ?? []) {
      const list = byId.get(parentId) ?? []
      for (const childId of children) if (!list.includes(childId)) list.push(childId)
      byId.set(parentId, list)
    }
  }
  return byId
}

/**
 * Направления обмена для выбора проектов:
 * - `push` — только writable-проекты: pullOnly-пространства не отправляются;
 * - `pull` — все проекты (принимать можно из любого зеркала);
 * - `all` — все проекты (план и статус смотрят обе стороны).
 */
export const PROJECT_DIRECTIONS = Object.freeze(['push', 'pull', 'all'])

/**
 * Проекты для обхода: один (с фильтром) или все настроенные, в порядке
 * конфига. `config.projects` может отсутствовать (старый/битый конфиг) —
 * тогда проектов нет; явный фильтр по неизвестному проекту — понятная ошибка.
 *
 * Направление `push` дополнительно:
 * - пропускает проекты с `pullOnly: true` (их push не обходит);
 * - проверяет маппинг (validateProjects): два writable-проекта на один путь —
 *   ошибка конфигурации, а не тихое дублирование сессий в два зеркала.
 *
 * @param config настройки синхронизации.
 * @param filter id проекта или undefined — все проекты.
 * @param direction 'push' | 'pull' | 'all' (по умолчанию 'all').
 * @returns {Array<[string, object]>} пары «id проекта, запись конфига».
 */
export function selectedProjects(config, filter, direction = 'all') {
  const entries = projectEntries(config)
  const mode = PROJECT_DIRECTIONS.includes(direction) ? direction : 'all'
  if (mode === 'push') validateProjects(config)
  const allowed = mode === 'push'
    ? entries.filter(([, entry]) => !isPullOnlyProject(entry))
    : entries
  if (!filter) return allowed
  const known = entries.find(([id]) => id === filter)
  if (known === undefined) throw new Error(`проект не настроен: ${filter} (см. project add)`)
  const hit = allowed.find(([id]) => id === filter)
  if (hit === undefined) {
    throw new Error(`проект ${filter} помечен «только приём» (pull-only): отправка в него запрещена — снимите пометку или выберите другой проект`)
  }
  return [hit]
}

/** Проекты для отправки: только writable (pullOnly-проекты пропускаются). */
export function pushProjects(config, filter) {
  return selectedProjects(config, filter, 'push')
}

/** Проекты для приёма: все настроенные, включая pullOnly. */
export function pullProjects(config, filter) {
  return selectedProjects(config, filter, 'pull')
}

/**
 * Числовое сравнение версий вида 1.2.3 или 0.2.3-alpha.2.
 *
 * @returns {number|undefined} >0 если a новее b, 0 — равны, <0 — старее;
 *   undefined — версии не сводятся к числам (в метках есть слова).
 */
export function numericVersionDiff(a, b) {
  const parse = (value) => String(value).trim().split(/[.+-]/).map(part => Number.parseInt(part, 10))
  const left = parse(a)
  const right = parse(b)
  if (!left.every(part => Number.isFinite(part)) || !right.every(part => Number.isFinite(part))) return undefined
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Сравнить версии: >0 если a новее b.
 *
 * Числовые версии сравниваются по компонентам; версии с буквенными метками —
 * лексикографически с числовым порядком (`0.2.3-alpha.1` vs `0.2.3-alpha.2`).
 * Прежнее поведение push/pull сохранено дословно.
 */
export function compareVersions(a, b) {
  const diff = numericVersionDiff(a, b)
  if (diff !== undefined) return diff
  return String(a).localeCompare(String(b), undefined, { numeric: true })
}
