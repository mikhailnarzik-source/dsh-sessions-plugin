/**
 * Поиск существующих путей с учётом Unicode-эквивалентности имён.
 *
 * macOS отдаёт имена из файловой системы в NFD (`й` = `и` + U+0306), Windows и
 * настройки — в NFC. Прямой `join()` с NFC-именем на macOS обычно работает
 * (APFS сравнивает имена без учёта Unicode-формы), но на Windows/в тестах и для
 * сегментов DSH (`~0439` против `~0438~0306`) — нет. Поэтому при чтении
 * каталогов ищем запись по NFC-ключу:
 *
 * - имя совпадает, если совпадает после `normalize('NFC')`;
 * - если имя содержит `~XXXX`-кодирование DSH, сравниваем ещё и декодированные
 *   имена: сегмент, записанный из NFD-id, находится по NFC-id и наоборот.
 *
 * Файлы и каталоги при этом не переименовываются: возвращается реальный путь
 * на диске. Если ничего не найдено, возвращается исходный путь — его можно
 * создавать (запись новой сессии/каталога).
 */
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { decodeSegment, normalizeUnicode } from './format.mjs'

/** Есть ли в имени `~XXXX`-кодирование DSH (`encodeSegment`/`projectKey`). */
const ENCODED_SEGMENT_RE = /~[0-9A-Fa-f]{4}/

/**
 * Имена эквивалентны? NFC-форма или (для DSH-сегментов) одно и то же
 * декодированное значение.
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function sameEntryName(left, right) {
  if (left === right) return true
  if (normalizeUnicode(left) === normalizeUnicode(right)) return true
  if (!ENCODED_SEGMENT_RE.test(left) && !ENCODED_SEGMENT_RE.test(right)) return false
  // decodeSegment уже возвращает NFC; ~XXXX-кодирование сравниваем по смыслу.
  return normalizeUnicode(decodeSegment(left)) === normalizeUnicode(decodeSegment(right))
}

/**
 * Существующий путь для NFC-запроса.
 *
 * Точное совпадение возвращается без обхода. При промахе каждый сегмент
 * разрешается отдельно по списку каталога (родитель → имя), поэтому находятся
 * и NFD-имена, и DSH-сегменты, записанные из NFD-id. Несуществующий хвост
 * возвращается в исходном виде — путь пригоден для `mkdir` новой сессии.
 *
 * @param {string} target путь (NFC или NFD; абсолютный или относительный)
 * @returns {string} реальный путь на диске либо исходный, если его нет
 */
export function resolveExistingPath(target) {
  if (typeof target !== 'string' || target === '') return target
  if (existsSync(target)) return target
  const parent = dirname(target)
  // Корень диска/ФС: dirname('/') === '/', dirname('C:\\') === 'C:\\'.
  if (parent === target) return target
  const resolvedParent = resolveExistingPath(parent)
  const name = basename(target)
  const candidate = join(resolvedParent, name)
  if (existsSync(candidate)) return candidate
  let entries
  try {
    entries = readdirSync(resolvedParent, { withFileTypes: true })
  } catch {
    return candidate
  }
  const hit = entries.find(entry => sameEntryName(entry.name, name))
  return hit === undefined ? candidate : join(resolvedParent, hit.name)
}
