/**
 * Поиск существующих путей с учётом Unicode-эквивалентности и регистра имён.
 *
 * macOS отдаёт имена из файловой системы в NFD (`й` = `и` + U+0306), Windows и
 * настройки — в NFC. Прямой `join()` с NFC-именем на macOS обычно работает
 * (APFS сравнивает имена без учёта Unicode-формы), но на Windows/в тестах и для
 * сегментов DSH (`~0439` против `~0438~0306`) — нет. Поэтому при чтении
 * каталогов ищем запись по NFC-ключу:
 *
 * - имя совпадает, если совпадает после `normalize('NFC')`;
 * - если имя содержит `~XXXX`-кодирование DSH, сравниваем ещё и декодированные
 *   имена: сегмент, записанный из NFD-id, находится по NFC-id и наоборот;
 * - на регистронезависимой ФС (APFS по умолчанию, NTFS) последний fallback —
 *   NFC+нижний регистр: `CaseName` находится запросом `casename`. На
 *   регистрочувствительной ФС (Linux, case-sensitive APFS) fallback выключен,
 *   иначе два разных каталога/сессии случайно совпали бы.
 *
 * Чувствительность ФС определяется один раз на процесс: по env-переменной
 * `DSH_FS_CASE_INSENSITIVE` (тесты и редкие случаи: `1`/`true`/`on` —
 * нечувствительна, `0`/`false`/`off` — чувствительна) либо пробным файлом в
 * `os.tmpdir()` со сменой регистра. Без возможности записать пробу берётся
 * платформенный дефолт (win32/darwin — нечувствительна, остальные — нет).
 *
 * Файлы и каталоги при этом не переименовываются: возвращается реальный путь
 * на диске (реальный регистр имени из `readdir`). Если ничего не найдено,
 * возвращается исходный путь — его можно создавать (запись новой сессии).
 */
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { decodeSegment, normalizeUnicode } from './format.mjs'

/** Есть ли в имени `~XXXX`-кодирование DSH (`encodeSegment`/`projectKey`). */
const ENCODED_SEGMENT_RE = /~[0-9A-Fa-f]{4}/

/** Переменная для тестов: `1`/`true` — ФС нечувствительна к регистру, `0`/`false` — чувствительна. */
export const FS_CASE_ENV = 'DSH_FS_CASE_INSENSITIVE'

/** Платформы, где ФС по умолчанию регистронезависима (APFS/NTFS). */
const DEFAULT_INSENSITIVE_PLATFORMS = new Set(['win32', 'darwin'])

const INSENSITIVE_VALUES = new Set(['1', 'true', 'yes', 'on', 'insensitive', 'case-insensitive'])
const SENSITIVE_VALUES = new Set(['0', 'false', 'no', 'off', 'sensitive', 'case-sensitive'])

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
 * Имена эквивалентны без учёта регистра (NFC-форма, затем нижний регистр).
 *
 * Используется только как fallback на регистронезависимой ФС: тогда `CaseName`
 * и `casename` — одна и та же запись, и запрос должен её найти, сохранив
 * реальное имя из `readdir`.
 *
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function sameEntryNameIgnoringCase(left, right) {
  if (left === right) return true
  return normalizeUnicode(left).toLowerCase() === normalizeUnicode(right).toLowerCase()
}

/** Переопределение чувствительности из env; undefined — определять пробой. */
function envCaseSensitivity() {
  const raw = process.env[FS_CASE_ENV]
  if (typeof raw !== 'string') return undefined
  const value = raw.trim().toLowerCase()
  if (value === '') return undefined
  if (INSENSITIVE_VALUES.has(value)) return true
  if (SENSITIVE_VALUES.has(value)) return false
  return undefined
}

let probedSensitivity

/**
 * Регистронезависима ли ФС для временного каталога.
 *
 * Env-переопределение читается при каждом вызове (тесты переключают режим в
 * одном процессе), проба — один раз на процесс. Результат — boolean.
 *
 * @returns {boolean}
 */
export function isCaseInsensitiveFs() {
  const override = envCaseSensitivity()
  if (override !== undefined) return override
  if (probedSensitivity === undefined) probedSensitivity = probeCaseInsensitiveFs()
  return probedSensitivity
}

/**
 * Проба: создать файл со смешанным регистром в `os.tmpdir()` и проверить, виден
 * ли он под именем в другом регистре. Ошибка записи/удаления не ломает поиск:
 * берётся платформенный дефолт.
 * @returns {boolean}
 */
function probeCaseInsensitiveFs() {
  const name = `DshCaseProbe-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`
  const file = join(tmpdir(), name)
  try {
    writeFileSync(file, '')
  } catch {
    return DEFAULT_INSENSITIVE_PLATFORMS.has(process.platform)
  }
  try {
    return existsSync(join(tmpdir(), name.toUpperCase()))
  } catch {
    return DEFAULT_INSENSITIVE_PLATFORMS.has(process.platform)
  } finally {
    try {
      rmSync(file, { force: true })
    } catch {
      // уборка необязательна
    }
  }
}

/**
 * Существующий путь для NFC-запроса.
 *
 * Точное совпадение возвращается без обхода. При промахе каждый сегмент
 * разрешается отдельно по списку каталога (родитель → имя), поэтому находятся
 * и NFD-имена, и DSH-сегменты, записанные из NFD-id, и (на регистронезависимой
 * ФС) имена в другом регистре. Несуществующий хвост возвращается в исходном
 * виде — путь пригоден для `mkdir` новой сессии.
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
  if (hit !== undefined) return join(resolvedParent, hit.name)
  // APFS/NTFS: имя с другим регистром — та же запись. Возвращаем реальное имя
  // из readdir, ничего не переименовывая. На чувствительной ФС — не ищем.
  if (isCaseInsensitiveFs()) {
    const loose = entries.find(entry => sameEntryNameIgnoringCase(entry.name, name))
    if (loose !== undefined) return join(resolvedParent, loose.name)
  }
  return candidate
}
