/**
 * Примитивы формата DSH: каталог проекта, первый zstd-фрейм (заголовок) и
 * нормализация путей. Никакого fs — только байты и строки.
 *
 * Формат: `sessions/<projectKey(cwd)>/<encodeSegment(id)>/session.v4.jsonl.zstd`,
 * где первый фрейм содержит одну строку заголовка, а дальше идут фреймы с
 * событиями (append-only).
 */
import { platform } from 'node:os'
import { posix, win32 } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { isCaseInsensitiveFs } from './fs-case.mjs'

export const IS_WIN = platform() === 'win32'
export const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Предел распаковки заголовка лога (первый zstd-фрейм) — 1 МиБ.
 *
 * Без него подменённый/битый лог-«бомба» распаковывался бы в память процесса
 * целиком (zstd сжимает тысячи раз): достаточно 1 МиБ на заголовок сессии.
 */
export const MAX_HEADER_DECOMPRESSED_BYTES = 1 << 20
/** Предел распаковки одного кадра событий — 8 МиБ (кадр = одно событие). */
export const MAX_FRAME_DECOMPRESSED_BYTES = 8 << 20

/** Ошибка формата: кадр/заголовок распаковывается больше разрешённого. */
export class LogFormatError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LogFormatError'
    this.code = 'format/too-large'
  }
}

/**
 * Распаковать zstd-фрейм с пределом выхода.
 *
 * `maxOutputLength` заставляет Node прервать распаковку, как только выход
 * превысил лимит: память не растёт до полного «взрыва». Превышение — ошибка
 * формата с понятным кодом, а не необработанное исключение zlib.
 *
 * @param {Buffer|Uint8Array} bytes zstd-фрейм
 * @param {number} maxOutputLength предел в байтах
 * @param {string} [label] что распаковываем — для сообщения
 * @returns {Buffer}
 */
export function decompressZstd(bytes, maxOutputLength, label = 'кадр лога') {
  try {
    return zstdDecompressSync(bytes, { maxOutputLength })
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength/i.test(String(error?.message ?? ''))) {
      throw new LogFormatError(`формат лога: ${label} распаковывается больше предела ${maxOutputLength} байт — файл повреждён или это не лог DSH`)
    }
    throw error
  }
}

/**
 * Канонический вид строки для сравнений: Unicode NFC.
 *
 * macOS отдаёт имена файлов в NFD (`й` = `и` + U+0306), Windows хранит NFC:
 * одна и та же строка в двух формах не равна побайтово. Поэтому все сравнения
 * путей, id и заголовков идут через NFC-ключ. Байты логов, имена файлов и
 * пользовательский текст при этом не переписываются — нормализуется только
 * значение, полученное для сравнения/ключа.
 *
 * Не-строки дают пустую строку: сравнение с «не строкой» не должно случайно
 * совпасть с чем-то и создать фальшивый ключ.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeUnicode(value) {
  return typeof value === 'string' ? value.normalize('NFC') : ''
}

/** Порт `projectKey` из @deepseek-ai/dsh-session-persistence-jsonl. */
export function projectKey(cwd) {
  // NAS-хранилище и зеркало общие: ключ проекта должен быть одинаковым на
  // macOS (NFD-путь из FS) и Windows (NFC-путь), иначе проект распадётся на
  // две папки. Поэтому канонизируем вход, а не отдельные сегменты.
  const text = normalizeUnicode(cwd)
  if (text.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/** Кодирование одного сегмента пути (id сессии) — порт `encodeSegment`. */
export function encodeSegment(raw) {
  // Один id — один каталог на любой ОС: NFD-id с macOS и NFC-id с Windows
  // дают один и тот же сегмент. Не-строка — пустой сегмент (как и раньше).
  const text = normalizeUnicode(raw)
  if (text === '.') return '~002E'
  if (text === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Обратное преобразование сегмента пути: `~0020` → пробел (порт `encodeSegment`).
 *
 * Результат — в NFC: сегмент, записанный старым кодом из NFD-id (macOS),
 * читается как тот же id, что и NFC-запрос.
 */
export function decodeSegment(raw) {
  const text = String(raw ?? '').replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  return normalizeUnicode(text)
}

/**
 * Длина первого zstd-фрейма (заголовка).
 *
 * Границу ищем по началу следующего кадра (магическое число), а не по
 * «усечённому» декодированию: новые сборки Node проверяют контрольную сумму и
 * отвергают кадр без четырёх завершающих байт. Кандидаты проверяются реальным
 * декодированием, поэтому ложное совпадение магического числа внутри данных не
 * ломает разбор.
 */
export function headerFrameLength(buf) {
  if (buf.length < 8 || !buf.subarray(0, 4).equals(MAGIC)) return undefined
  const limit = Math.min(buf.length, 1 << 20)
  const candidates = []

  for (let i = 4; i + 4 <= limit && candidates.length < 8; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) candidates.push(i)
  }
  candidates.push(buf.length)

  for (const end of candidates) {
    if (end < 8) continue
    try {
      const out = decompressZstd(buf.subarray(0, end), MAX_HEADER_DECOMPRESSED_BYTES, 'заголовок сессии')
      if (out.length > 0) return end
    } catch {
      // не граница или кадр-бомба — пробуем следующий кандидат
    }
  }
  return undefined
}

/** Заголовок сессии из первого фрейма + длина фрейма. */
export function readHeader(buf) {
  const frameEnd = headerFrameLength(buf)
  if (frameEnd === undefined) {
    // Лог без сжатия: первая строка — заголовок, дальше обычный JSONL.
    const newline = buf.indexOf(0x0a)
    if (newline <= 0) return undefined
    const line = buf.subarray(0, newline).toString('utf8')
    let plain
    try {
      plain = JSON.parse(line)
    } catch {
      return undefined
    }
    if (plain === null || typeof plain !== 'object' || plain.type !== 'session' || typeof plain.cwd !== 'string') return undefined
    return { header: plain, frameEnd: newline + 1, raw: line, plain: true }
  }
  const text = decompressZstd(buf.subarray(0, frameEnd), MAX_HEADER_DECOMPRESSED_BYTES, 'заголовок сессии').toString('utf8')
  const line = text.split('\n')[0]
  let header
  try {
    header = JSON.parse(line)
  } catch {
    return undefined
  }
  if (header === null || typeof header !== 'object' || header.type !== 'session' || typeof header.cwd !== 'string') return undefined
  return { header, frameEnd, raw: line, plain: false }
}

/**
 * Форк-сессия по заголовку лога DSH.
 *
 * DSH помечает форк двумя способами, оба допустимы в формате v4:
 * - `isSeeded: true` — сессия создана из префикса событий другой сессии
 *   (`SessionStore.fork` / команда «форкнуть»); точная граница префикса лежит
 *   на событии `session/end-seed`, а ссылки на родителя в заголовке может не быть;
 * - `parentSession` без `origin: 'subagent'` — историческая запись обычного форка
 *   (в текущем DSH так же можно пометить копию, у которой есть id источника).
 *
 * Субагент (`origin: 'subagent'`) — не форк, даже когда у него есть `parentSession`.
 *
 * @param {object|undefined} header разобранный заголовок лога
 * @returns {boolean}
 */
export function isForkHeader(header) {
  if (header === null || typeof header !== 'object') return false
  if (header.isSeeded === true) return true
  return typeof header.parentSession === 'string'
    && header.parentSession !== ''
    && header.origin !== 'subagent'
}

/** Форк-сессия по байтам лога; нечитаемый лог — не форк. */
export function isForkLog(buf) {
  try {
    return isForkHeader(readHeader(buf)?.header)
  } catch {
    return false
  }
}

/** Новый лог: переписан только заголовок, хвост байт-в-байт. */
export function rewriteHeader(buf, header, frameEnd) {
  const line = `${JSON.stringify(header)}\n`
  const plain = buf.length < 4 || !buf.subarray(0, 4).equals(MAGIC)
  const head = plain ? Buffer.from(line, 'utf8') : zstdCompressSync(Buffer.from(line, 'utf8'))
  return Buffer.concat([head, buf.subarray(frameEnd)])
}

/** Нормализация пути для сравнения (Unicode NFC; на Windows регистр не значим). */
export function normalizePath(value) {
  // NFC — до нормализации разделителей: NFD-путь с macOS должен совпасть с
  // NFC-путём из Windows-настроек.
  const p = (IS_WIN ? win32 : posix).normalize(normalizeUnicode(value))
  const trimmed = p.length > 1 ? p.replace(/[\\/]+$/, '') : p
  // Windows всегда, macOS/APFS — если ФС нечувствительна к регистру.
  // На Linux и case-sensitive APFS регистр значим.
  return IS_WIN || isCaseInsensitiveFs() ? trimmed.toLowerCase() : trimmed
}

export function samePath(a, b) {
  return normalizePath(a) === normalizePath(b)
}
