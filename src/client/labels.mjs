/**
 * Подписи «код → подпись/тон» — только из host-части.
 *
 * Аудит 23, п.9: клиент больше не держит реестров подписей
 * (DELETED_REASON_LABELS, SESSION_BADGES, RULE_SOURCE_LABELS, RESERVE_PHASES,
 * ONBOARDING_STATUS_LABELS, BACKEND_LABELS и т. п.). Host отдаёт их в GET
 * /state полем `labels` (см. lib/labels.mjs), клиент читает снимок и рисует то,
 * что пришло. Смена подписи на host видна без релиза клиента.
 *
 * Fallback здесь намеренно короткий: неизвестный код показывается как есть —
 * пустая подпись хуже технического кода. Копий словаря в файле нет, поэтому
 * grep-сторож (test/labels.test.mjs) проверяет, что в коде нет русских подписей.
 *
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
const EMPTY = Object.freeze({})

/**
 * Фабрика чтения словарей. `getSnapshot` — снимок store: словари приезжают
 * вместе с /state, поэтому читаем их на каждом рендере, а не один раз.
 */
export function makeLabels({ getSnapshot }) {
  const dictionaries = () => {
    const data = typeof getSnapshot === 'function' ? getSnapshot()?.data : undefined
    const labels = data?.labels
    return labels !== null && typeof labels === 'object' ? labels : EMPTY
  }

  /** Запись группы по коду: `{ label, tone?, hint? }` или undefined. */
  const entryOf = (group, code) => {
    const key = typeof code === 'string' ? code : ''
    if (key === '') return undefined
    const dictionary = dictionaries()[group]
    if (dictionary === null || typeof dictionary !== 'object') return undefined
    const entry = dictionary[key]
    if (typeof entry === 'string') return { label: entry }
    return entry !== null && typeof entry === 'object' ? entry : undefined
  }

  /**
   * Подпись по коду. Неизвестный код — сам код (не пусто), пустой код — ''
   * или явный fallback для мест, где иначе останется пустое место.
   */
  const labelOf = (group, code, fallback = '') => {
    const entry = entryOf(group, code)
    if (typeof entry?.label === 'string' && entry.label !== '') return entry.label
    const key = typeof code === 'string' ? code : ''
    return key !== '' ? key : fallback
  }

  /**
   * Подпись по коду с запасной строкой: fallback нужен там, где показать код
   * хуже, чем нейтральную подпись (например, «Без названия»). Для обычных
   * кодов используется labelOf: неизвестный код честно показывается как есть.
   */
  const labelOr = (group, code, fallback = '') => {
    const entry = entryOf(group, code)
    return typeof entry?.label === 'string' && entry.label !== '' ? entry.label : fallback
  }

  /** Тон записи (ло/оформление выбирает клиент по тону). */
  const toneOf = (group, code) => {
    const tone = entryOf(group, code)?.tone
    return typeof tone === 'string' ? tone : ''
  }

  /** Подсказка записи (например, у пресета правила). */
  const hintOf = (group, code) => {
    const hint = entryOf(group, code)?.hint
    return typeof hint === 'string' ? hint : ''
  }

  /** Шаблон с подстановкой `{name}`: «в карантине ещё {days} дн.». */
  const templateOf = (group, code, params = {}, fallback = '') => {
    const template = labelOf(group, code, fallback)
    return String(template).replace(/\{(\w+)\}/g, (match, name) =>
      (params[name] === undefined ? match : String(params[name])))
  }

  return { dictionaries, entryOf, labelOf, labelOr, toneOf, hintOf, templateOf }
}
