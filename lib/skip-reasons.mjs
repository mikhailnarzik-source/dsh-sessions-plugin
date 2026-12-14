/**
 * Причины пропусков синхронизации — одна форма для плана «Проверить» и
 * отправки.
 *
 * Зачем: пользователь видел «к отправке 10» и «отправлено 0» и думал, что
 * данные потерялись. На деле 10 — субагенты проекта «только приём» (pull-only),
 * которые не отправляются по правилам. Поэтому сервер считает не только
 * числа, но и причины по id, а клиент переводит машинные коды в подписи.
 *
 * Коды:
 * - `pullOnly`     — проект только на приём (родитель в pull-only);
 * - `local`        — сессия в режиме «локальная» (своя настройка или правило);
 * - `parentMissing`— ребёнок ждёт родителя: родитель локальный/не едет;
 * - `blank`        — пустая сессия: в зеркало не отправляется;
 * - `tombstone`    — сессия удалена (есть активная метка): старая локальная копия
 *                    не отправляется и не воскрешает её в зеркале;
 * - `same`         — копия в зеркале совпадает: отправлять нечего;
 * - `duplicate`    — лишняя копия одной сессии с другим id;
 * - `ownerBlocked` — правило «только владелец» держит сессию на другом устройстве;
 * - `ruleLocal`    — правило сессии «только локальная»;
 * - `guarded`      — зеркало не перезаписано (там более новый лог);
 * - `failure`      — лог не прочитался: это реальная ошибка.
 *
 * Сводка `{ counts, ids, details, total, actionableTotal }`:
 * - `counts` — число по каждому коду (полное, даже если id не все);
 * - `ids` — до лимита id по каждому коду (для панели «что именно пропущено»);
 * - `details` — плоский список `{ id, projectId, reason }` до лимита;
 * - `total` — все пропуски; `actionableTotal` — без `same`/`duplicate`
 *   (эти две причины означают «уже на месте», а не потерю).
 */

/** Все коды причин в порядке показа. */
export const SKIP_REASON_CODES = Object.freeze([
  'pullOnly',
  'local',
  'parentMissing',
  'blank',
  'tombstone',
  'ownerBlocked',
  'ruleLocal',
  'guarded',
  'failure',
  'same',
  'duplicate',
])

/**
 * Причины, которые объясняют, почему сессия не уехала, хотя должна была:
 * именно их показывает панель в строке «пропущено N: …». `same`/`duplicate`
 * в «пропущено» не входят — это «уже на месте», а не потеря.
 */
export const ACTIONABLE_SKIP_REASONS = Object.freeze([
  'pullOnly',
  'local',
  'parentMissing',
  'blank',
  'tombstone',
  'ownerBlocked',
  'ruleLocal',
  'guarded',
  'failure',
])

/** Сколько id/записей хранить в одной сводке (счётчики при этом полные). */
export const SKIP_REASON_LIST_LIMIT = 100

/** Код входит в «объясняющие» причины (не «уже на месте»)? */
export function isActionableSkipReason(code) {
  return ACTIONABLE_SKIP_REASONS.includes(code)
}

/** Сумма «объясняющих» причин в счётчиках (для «пропущено N»). */
export function actionableTotalOf(counts) {
  let total = 0
  for (const code of ACTIONABLE_SKIP_REASONS) total += Number(counts?.[code] ?? 0) || 0
  return total
}

/**
 * Счётчик причин. Повторное `note` того же id тем же кодом не увеличивает
 * счётчик; один id может попасть в разные причины (например, копия в зеркале
 * и дубль) — это разные вопросы, и подменять один другим нельзя.
 */
export function createSkipTracker({ limit = SKIP_REASON_LIST_LIMIT } = {}) {
  const totals = new Map()
  const ids = new Map()
  const owners = new Map()
  const details = []
  const cap = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : SKIP_REASON_LIST_LIMIT

  const bump = (code, count) => {
    const value = Number(count)
    if (typeof code !== 'string' || !SKIP_REASON_CODES.includes(code)) return
    if (!Number.isFinite(value) || value <= 0) return
    totals.set(code, (totals.get(code) ?? 0) + Math.trunc(value))
  }

  return {
    /** Записать пропуск конкретной сессии. */
    note(code, id, projectId) {
      if (typeof code !== 'string' || !SKIP_REASON_CODES.includes(code)) return false
      const key = typeof id === 'string' ? id.trim() : ''
      if (key !== '') {
        const seen = owners.get(code) ?? new Set()
        if (seen.has(key)) return false
        seen.add(key)
        owners.set(code, seen)
      }
      bump(code, 1)
      const list = ids.get(code) ?? []
      if (key !== '' && list.length < cap) {
        list.push(key)
        ids.set(code, list)
      }
      // Подробности — только по «объясняющим» причинам: `same`/`duplicate`
      // означают «уже на месте», их id в плоском списке только мешают.
      if (key !== '' && ACTIONABLE_SKIP_REASONS.includes(code) && details.length < cap) {
        details.push({ id: key, projectId, reason: code })
      }
      return true
    },
    /** Добавить число без id (агрегат по корзинам, у которых список обрезан). */
    bump,
    /** Уже объяснён ли этот id хоть какой-нибудь причиной. */
    has(id) {
      const key = typeof id === 'string' ? id.trim() : ''
      if (key === '') return false
      for (const seen of owners.values()) {
        if (seen.has(key)) return true
      }
      return false
    },
    /** Какие причины уже приписаны id. */
    reasonsOf(id) {
      const key = typeof id === 'string' ? id.trim() : ''
      const result = []
      if (key === '') return result
      for (const [code, seen] of owners.entries()) {
        if (seen.has(key)) result.push(code)
      }
      return result
    },
    count(code) {
      return totals.get(code) ?? 0
    },
    /** Готовая сводка причин: counts/ids/details/total/actionableTotal. */
    summary() {
      const counts = {}
      const idsObject = {}
      let total = 0
      let actionableTotal = 0
      for (const code of SKIP_REASON_CODES) {
        const count = totals.get(code) ?? 0
        counts[code] = count
        idsObject[code] = (ids.get(code) ?? []).slice()
        total += count
        if (ACTIONABLE_SKIP_REASONS.includes(code)) actionableTotal += count
      }
      return {
        counts,
        ids: idsObject,
        details: details.slice(),
        total,
        actionableTotal,
      }
    },
  }
}

/** Пустые счётчики по причинам — для проектов без пропусков. */
export function emptySkipCounts() {
  return Object.fromEntries(SKIP_REASON_CODES.map(code => [code, 0]))
}

/** Пустая сводка причин той же формы, что отдаёт createSkipTracker().summary(). */
export function emptySkipSummary() {
  return {
    counts: emptySkipCounts(),
    ids: Object.fromEntries(SKIP_REASON_CODES.map(code => [code, []])),
    details: [],
    total: 0,
    actionableTotal: 0,
  }
}

/** Сводка из готовых счётчиков (без id) — для старого ответа/агрегата. */
export function makeSkipSummary(counts) {
  const summary = emptySkipSummary()
  let total = 0
  let actionableTotal = 0
  for (const code of SKIP_REASON_CODES) {
    const count = Number(counts?.[code] ?? 0) || 0
    summary.counts[code] = count
    total += count
    if (ACTIONABLE_SKIP_REASONS.includes(code)) actionableTotal += count
  }
  summary.total = total
  summary.actionableTotal = actionableTotal
  return summary
}

/** Свести сводки причин: счётчики складываются, id и details — без повторов. */
export function mergeSkipSummaries(list) {
  const merged = emptySkipSummary()
  const seenIds = new Map()
  const seenDetails = new Set()
  for (const summary of list ?? []) {
    if (summary === null || summary === undefined) continue
    const counts = summary.counts ?? {}
    for (const code of SKIP_REASON_CODES) {
      merged.counts[code] += Number(counts[code] ?? 0) || 0
      const bucket = seenIds.get(code) ?? new Set()
      for (const id of Array.isArray(summary.ids?.[code]) ? summary.ids[code] : []) {
        if (bucket.has(id)) continue
        bucket.add(id)
        if (merged.ids[code].length < SKIP_REASON_LIST_LIMIT) merged.ids[code].push(id)
      }
      seenIds.set(code, bucket)
    }
    for (const item of Array.isArray(summary.details) ? summary.details : []) {
      const key = `${item?.reason ?? ''}\u0000${item?.id ?? ''}`
      if (seenDetails.has(key)) continue
      seenDetails.add(key)
      if (merged.details.length < SKIP_REASON_LIST_LIMIT) merged.details.push(item)
    }
    merged.total += Number(summary.total ?? 0) || 0
    merged.actionableTotal += Number(summary.actionableTotal ?? 0) || 0
  }
  return merged
}
