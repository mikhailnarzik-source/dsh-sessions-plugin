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
import { decodeFrame, frameSlices } from './frames.mjs'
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

/**
 * Поля-ссылки на последовательность событий (seq). Сравнение потока не должно
 * зависеть от нумерации: после ремонта/переупаковки лога те же события могут
 * получить другие seq, а ссылки (throughSeq, messageSeqs, sourceEventSeqs…)
 * указывают на уже другую нумерацию. Убираем только поля-счётчики/ссылки, а не
 * любые ключи, в которых встречается подстрока «seq» (например, sequence).
 */
function isSeqReferenceKey(key) {
  if (typeof key !== 'string') return false
  if (key === 'seq' || key === 'seqs') return true
  if (/^seq(?:Id|Ids|Ref|Refs|Num|Number)$/.test(key)) return true
  // camelCase-поля: throughSeq, fromSeq, toSeq, sourceEventSeqs, messageSeqs…
  return /^[a-z][A-Za-z0-9]*(?:Seq|Seqs|SeqId|SeqIds|SeqRef|SeqRefs)$/.test(key)
}

/**
 * Стабильная сериализация значения без полей seq и ссылок на seq.
 *
 * Ключи сортируются рекурсивно (порядок полей в JSON не важен), массивы
 * сохраняют порядок. undefined/function/symbol в объекте опускаются так же,
 * как это делает JSON.stringify.
 */
function semanticStringify(value) {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => semanticStringify(item === undefined ? null : item)).join(',')}]`
  }
  const parts = []
  for (const key of Object.keys(value).sort()) {
    if (isSeqReferenceKey(key)) continue
    const item = value[key]
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${semanticStringify(item)}`)
  }
  return `{${parts.join(',')}}`
}

/**
 * Поток событий лога как нормализованные строки (type + time + payload, без
 * seq и ссылок на seq). Заголовок лога в поток не входит.
 *
 * @param bytes байты лога.
 * @returns {string[]} по одной строке на событие в исходном порядке.
 */
function eventLines(bytes) {
  const { tail, plain } = splitLog(bytes)
  const lines = []
  if (plain) {
    lines.push(...tail.toString('utf8').split('\n'))
  } else {
    const slices = frameSlices(tail)
    if (slices.length === 0 && tail.length > 0) {
      throw new Error('хвост лога не содержит читаемых кадров событий')
    }
    for (const [start, end] of slices) {
      lines.push(...decodeFrame(tail, start, end).split('\n'))
    }
  }
  return lines
}

export function semanticEvents(bytes) {
  const lines = eventLines(bytes)
  const events = []
  for (const line of lines) {
    if (line.trim() === '') continue
    const parsed = JSON.parse(line)
    // Название — метаданные, а не транскрипт. Его сливает LWW-журнал
    // session-meta (lib/session-meta.mjs), поэтому два переименования на
    // разных устройствах не должны превращать весь лог в конфликт.
    if (parsed?.type === 'session/title') continue
    events.push(semanticStringify(parsed))
  }
  return events
}

/** Сколько символов последнего события показываем в карточке конфликта. */
const CONFLICT_PREVIEW_LIMIT = 140
/** Содержательные события: по ним видно, что именно добавила ветка. */
const CONFLICT_PREVIEW_TYPES = new Set(['user/message', 'assistant/message', 'tool/call'])

function textBlocksOf(value) {
  if (!Array.isArray(value)) return ''
  const parts = []
  for (const block of value) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text)
  }
  return parts.join(' ')
}

/**
 * Короткое описание события для карточки конфликта: тип, время и обезличенный
 * фрагмент до 140 символов. Полный текст сообщений в inbox не попадает.
 *
 * @param event разобранное событие лога.
 * @returns {{type:string, at:string, preview:string}|undefined}
 */
function conflictPreviewOfEvent(event) {
  if (event === null || typeof event !== 'object') return undefined
  const type = typeof event.type === 'string' ? event.type.trim().slice(0, 60) : ''
  const ms = Number(event.time)
  let at = ''
  if (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) {
    try {
      at = new Date(ms).toISOString()
    } catch {
      at = ''
    }
  }
  const data = event.data
  let text = ''
  if (type === 'user/message') text = textBlocksOf(data?.content) || (typeof data?.text === 'string' ? data.text : '')
  else if (type === 'assistant/message') text = textBlocksOf(data?.message?.content)
  else if (type === 'tool/call') {
    text = [typeof data?.name === 'string' ? data.name : 'инструмент', typeof data?.arguments === 'string' ? data.arguments : '']
      .filter(part => part !== '')
      .join(' ')
  } else if (type === 'tool/result') text = textBlocksOf(data?.message?.content)
  const preview = text.replace(/\s+/g, ' ').trim().slice(0, CONFLICT_PREVIEW_LIMIT)
  return { type, at, preview }
}

/**
 * Разобрать расхождение двух логов для карточки конфликта (только при
 * конфликтах, не на каждом такте синхронизации).
 *
 * Сравнение — то же, что у `logRelation`: поток событий без seq и
 * `session/end-seed`. Возвращает общий префикс и размеры веток, а также
 * последнее содержательное событие каждой ветки.
 *
 * @param localBytes байты локального лога.
 * @param mirrorBytes байты лога в зеркале.
 */
export function describeLogDivergence(localBytes, mirrorBytes) {
  const parse = (bytes) => {
    const list = []
    for (const line of eventLines(bytes)) {
      if (line.trim() === '') continue
      const event = JSON.parse(line)
      if (event?.type === 'session/end-seed') continue
      list.push({ key: semanticStringify(event), event })
    }
    return list
  }
  const left = parse(localBytes)
  const right = parse(mirrorBytes)
  let common = 0
  while (common < left.length && common < right.length && left[common].key === right[common].key) common += 1
  const lastOf = (list) => {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (CONFLICT_PREVIEW_TYPES.has(list[index].event?.type)) return conflictPreviewOfEvent(list[index].event)
    }
    return list.length > 0 ? conflictPreviewOfEvent(list[list.length - 1].event) : undefined
  }
  const localLast = lastOf(left)
  const remoteLast = lastOf(right)
  const result = {
    baseEvents: common,
    localEvents: left.length,
    remoteEvents: right.length,
    localAdded: Math.max(0, left.length - common),
    remoteAdded: Math.max(0, right.length - common),
  }
  if (localLast !== undefined) result.lastLocal = localLast
  if (remoteLast !== undefined) result.lastRemote = remoteLast
  return result
}

function eventsPrefix(prefix, whole) {
  if (prefix.length > whole.length) return false
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== whole[index]) return false
  }
  return true
}

/**
 * `session/end-seed` — служебная граница поколения лога: DSH дописывает её
 * при перезапуске с новым временем. Это не пользовательское событие, и две
 * метки с разным временем не должны считаться расхождением (иначе каждая
 * перезагрузка создаёт автофорк и дубль сессии).
 */
function withoutEndSeed(events) {
  return events.filter(line => !line.includes('"type":"session/end-seed"'))
}

/** Быстрая проверка байтового префикса (без декомпрессии/разбора JSON). */
function bytesPrefix(prefix, whole) {
  return whole.length >= prefix.length && whole.subarray(0, prefix.length).equals(prefix)
}

/**
 * Отношение локального лога к зеркальному по потоку событий:
 * - `same` — события совпадают по смыслу (type/time/payload без seq-ссылок;
 *   заголовок и нумерация seq не важны);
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
  // Быстрый путь: одинаковые/префиксные сырые хвосты не требуют ни
  // декомпрессии, ни разбора всех событий. Это критично для больших логов
  // (16 архивных автофорков по ~72 МБ): иначе pull сравнивал бы их семантикой
  // на каждом такте и host падал по JS heap OOM.
  let localTail
  let mirrorTail
  try {
    localTail = splitLog(localBytes).tail
    mirrorTail = splitLog(mirrorBytes).tail
  } catch {
    return 'conflicts'
  }
  if (localTail.equals(mirrorTail)) return 'same'
  if (bytesPrefix(mirrorTail, localTail)) return 'localAhead'
  if (bytesPrefix(localTail, mirrorTail)) return 'cloudAhead'
  // Сырые хвосты различаются (например, перенумерация после repair/компакта):
  // только здесь сравниваем поток событий без seq и ссылок на seq.
  let localEvents
  let mirrorEvents
  try {
    localEvents = withoutEndSeed(semanticEvents(localBytes))
    mirrorEvents = withoutEndSeed(semanticEvents(mirrorBytes))
  } catch {
    return 'conflicts'
  }
  if (localEvents.length === mirrorEvents.length
    && eventsPrefix(localEvents, mirrorEvents)) return 'same'
  // Локальный лог — префикс зеркального: в облаке больше событий.
  if (eventsPrefix(localEvents, mirrorEvents)) return 'cloudAhead'
  // Зеркальный лог — префикс локального: локально больше событий.
  if (eventsPrefix(mirrorEvents, localEvents)) return 'localAhead'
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
