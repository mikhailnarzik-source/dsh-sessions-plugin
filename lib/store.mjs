/**
 * Чтение локального стора и зеркала. Все операции с логами — на уровне первого
 * zstd-фрейма: заголовок переписывается, хвост событий остаётся байт-в-байт,
 * поэтому его можно сравнивать побайтово между устройствами.
 */
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import {
  encodeSegment,
  headerFrameLength,
  isForkHeader,
  normalizeUnicode,
  projectKey,
  readHeader,
  rewriteHeader,
  samePath,
} from './format.mjs'
import { canonicalCwd } from './config.mjs'
import { resolveExistingPath } from './unicode-fs.mjs'

export const LOG_NAME = 'session.v4.jsonl.zstd'
const SESSION_SUFFIX = '.jsonl.zstd'

/** Заголовок + хвост лога (zstd-фреймы или JSONL без сжатия). */
export function splitLog(bytes) {
  const parsed = readHeader(bytes)
  if (!parsed) {
    const magic = Buffer.isBuffer(bytes) ? bytes.subarray(0, 4).toString('hex') : 'not-a-buffer'
    const zstd = typeof zstdDecompressSync === 'function' ? 'yes' : 'no'
    throw new Error(`не удалось прочитать заголовок лога (magic=${magic}, size=${bytes?.length ?? '?'}, zstd=${zstd})`)
  }
  return { header: parsed.header, frameEnd: parsed.frameEnd, tail: bytes.subarray(parsed.frameEnd), plain: parsed.plain === true }
}

/** Лог в переносимом виде: cwd заменён нейтральным путём проекта. */
export function canonicalize(bytes, projectId) {
  const { header, frameEnd } = splitLog(bytes)
  return rewriteHeader(bytes, { ...header, cwd: canonicalCwd(projectId) }, frameEnd)
}

/** Лог для локального устройства: cwd заменён на локальный путь (и, если нужно, id). */
export function remapTo(bytes, targetPath, options = {}) {
  const { header, frameEnd } = splitLog(bytes)
  const next = { ...header, cwd: targetPath }
  if (options.id) next.id = options.id
  // Копия-форк: ссылка на источник в `parentSession` — это историческая запись
  // обычного форка в формате v4 (субагент отличается полем `origin`).
  if (options.forkOf) {
    next.parentSession = options.forkOf
    delete next.origin
    next.delegationDepth = 0
  }
  return rewriteHeader(bytes, next, frameEnd)
}

/**
 * Путь файла в зеркале.
 *
 * Если каталог уже существует под эквивалентным NFD-именем (macOS), возвращается
 * реальный путь на диске: файлы не переименовываются, а чтение/запись попадает
 * в существующий каталог.
 */
export function mirrorLogPath(repoDir, projectId, sessionId) {
  return join(resolveExistingPath(join(repoDir, 'sessions', projectId, encodeSegment(sessionId))), LOG_NAME)
}

async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Ленивые байты лога: свойство `bytes` читает файл только при обращении.
 *
 * Повторное обращение читает заново (без кеша в объекте сессии): вызывающий
 * код не должен держать в памяти логи всех сессий сразу. Кешировать байты
 * разрешено только на время одной операции — список сессий с ленивым полем
 * занимает память заголовков, а не десятков мегабайт логов.
 */
function defineLazyLogBytes(session, path) {
  const counters = storeCounters
  Object.defineProperty(session, 'bytes', {
    enumerable: false,
    configurable: true,
    get() {
      counters.localBytesReads += 1
      const bytes = readFileSync(path)
      counters.localBytesTotal += bytes.length
      return bytes
    },
  })
  return session
}

/**
 * Байты лога сессии без опоры на ленивое свойство: чтение по пути, счётчики и
 * явное освобождение буфера после использования. Для проходов «по одной
 * сессии» (план, отправка, сверка резерва): так пиковая память — один лог.
 *
 * @param {{path?: string}} session сессия из listLocalSessions/listMirrorSessions
 * @returns {Promise<Buffer>}
 */
export async function readSessionBytes(session) {
  const path = typeof session?.path === 'string' ? session.path : ''
  if (path === '') throw new TypeError('readSessionBytes: у сессии нет пути к логу')
  storeCounters.sessionBytesReads += 1
  const bytes = await readFile(path)
  storeCounters.sessionBytesTotal += bytes.length
  return bytes
}

/**
 * Прицепить к объекту-кандидату ленивое (без кеша) поле `bytes`, читающее байты
 * исходной сессии. Нужно планировщику и отчёту о дублях: они сравнивают много
 * сессий, но держать все логи в памяти нельзя.
 *
 * @template T
 * @param {T} target объект-кандидат
 * @param {{bytes: Buffer}} session сессия с ленивым bytes
 * @returns {T}
 */
export function withLazyLogBytes(target, session) {
  Object.defineProperty(target, 'bytes', {
    enumerable: false,
    configurable: true,
    get() {
      return session.bytes
    },
  })
  return target
}

/**
 * Все сессии локального стора: id, cwd, заголовок, путь; байты — лениво.
 *
 * Раньше список читал каждый лог целиком только ради заголовка: десятки сессий
 * по десятки мегабайт давали сотни мегабайт памяти ещё до первой операции.
 * Теперь, как и в зеркале, читается префикс файла (первый zstd-фрейм), а байты
 * доступны по требованию через `session.bytes`.
 */
export async function listLocalSessions(home) {
  const root = join(home, 'sessions')
  const sessions = []
  storeCounters.localLists += 1
  for (const bucket of await listDir(root)) {
    if (!bucket.isDirectory()) continue
    const bucketDir = join(root, bucket.name)
    for (const entry of await listDir(bucketDir)) {
      if (!entry.isDirectory()) continue
      const dir = join(bucketDir, entry.name)
      const files = (await listDir(dir)).filter(file => file.isFile() && file.name.endsWith(SESSION_SUFFIX))
      const log = files.find(file => file.name === LOG_NAME) ?? files.sort((a, b) => b.name.localeCompare(a.name))[0]
      if (!log) continue
      const path = join(dir, log.name)
      let info
      try {
        info = await stat(path)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      let header
      const cachedHeader = localHeaderCache.get(path)
      if (cachedHeader !== undefined && cachedHeader.mtimeMs === info.mtimeMs && cachedHeader.size === info.size) {
        storeCounters.localMetadataHits += 1
        // LRU: прочитанный заголовок снова «свежий».
        localHeaderCache.delete(path)
        localHeaderCache.set(path, cachedHeader)
        header = cachedHeader.header
      } else {
        storeCounters.localMetadataMisses += 1
        header = await readLogHeaderPrefix(path, info.size, localHeaderCounters).catch(() => undefined)
        if (header !== undefined && header !== null) {
          cacheLocalHeader(path, { mtimeMs: info.mtimeMs, size: info.size, header })
        }
      }
      if (header === undefined || header === null
        || typeof header.id !== 'string' || header.id === ''
        || typeof header.cwd !== 'string') continue
      storeCounters.localEntries += 1
      sessions.push(defineLazyLogBytes({
        // id из заголовка канонизируем (NFC): на macOS имя каталога и заголовок
        // могут быть в NFD, а настройки/зеркало — в NFC.
        id: normalizeUnicode(header.id),
        cwd: header.cwd,
        createdAt: header.createdAt,
        bucket: bucket.name,
        dir,
        path,
        size: info.size,
        // Нужен кешам быстрого пути (план/дубли): ключ — path+size+mtime.
        mtimeMs: info.mtimeMs,
        // Заголовок целиком: панель читает связи и признак форка без повторного
        // разбора первого фрейма лога.
        header,
        parent: typeof header.parentSession === 'string' ? normalizeUnicode(header.parentSession) : '',
        isFork: isForkHeader(header),
      }, path))
    }
  }
  return sessions
}

// --- метаданные зеркала с кэшем по (path, mtime, size) ----------------------
//
// Панель опрашивает /state каждые 30 секунд. Читать на каждый опрос все логи
// зеркала целиком (десятки сессий × десятки мегабайт) нельзя: для счётчиков
// нужен только заголовок — первый zstd-фрейм в начале файла. Поэтому:
// - заголовок читается префиксом (обычно 512 байт), а не файлом целиком;
// - результат кэшируется по пути, mtime и размеру: пока файл не менялся,
//   заголовок не читается повторно;
// - байты лога доступны по требованию (`session.bytes`) — операции
//   синхронизации получают их лениво, когда лог действительно нужен.

/** Сколько записей метаданных зеркала держим в памяти. */
export const MIRROR_CACHE_LIMIT = 500
/** Сколько заголовков локальных логов держим в памяти (ключ — путь). */
export const LOCAL_HEADER_CACHE_LIMIT = 500
/** Пределы чтения префикса при разборе заголовка (растут, пока фрейм не влез). */
const HEADER_READ_STEPS = [512, 8 * 1024, 64 * 1024]

/** Счётчики чтений: тесты и отчёт «сколько читали до/после». */
const storeCounters = {
  mirrorLists: 0,
  mirrorEntries: 0,
  metadataHits: 0,
  metadataMisses: 0,
  metadataEvictions: 0,
  headerReads: 0,
  headerBytes: 0,
  mirrorFullReads: 0,
  mirrorFullBytes: 0,
  localLists: 0,
  localEntries: 0,
  localHeaderReads: 0,
  localHeaderBytes: 0,
  localMetadataHits: 0,
  localMetadataMisses: 0,
  localMetadataEvictions: 0,
  localFullReads: 0,
  localFullBytes: 0,
  localBytesReads: 0,
  localBytesTotal: 0,
  sessionBytesReads: 0,
  sessionBytesTotal: 0,
}

const localHeaderCounters = {
  headerReads: 'localHeaderReads',
  headerBytes: 'localHeaderBytes',
  fullReads: 'localFullReads',
  fullBytes: 'localFullBytes',
}

/** Кэш метаданных: ключ — путь к логу зеркала. */
const mirrorCache = new Map()
let mirrorCacheLimit = MIRROR_CACHE_LIMIT

/**
 * Кэш заголовков локальных логов по (path, mtime, size). Раньше
 * listLocalSessions на каждый вызов открывал и читал первый фрейм каждого
 * лога (138 сессий — 138 open/read); теперь при неизменённом файле заголовок
 * берётся из памяти, как у зеркала. Байты логов в кэше не хранятся.
 */
const localHeaderCache = new Map()
let localHeaderCacheLimit = LOCAL_HEADER_CACHE_LIMIT

function cacheLocalHeader(path, entry) {
  localHeaderCache.delete(path)
  localHeaderCache.set(path, entry)
  while (localHeaderCache.size > localHeaderCacheLimit) {
    const oldest = localHeaderCache.keys().next()
    if (oldest.done) break
    localHeaderCache.delete(oldest.value)
    storeCounters.localMetadataEvictions += 1
  }
}

/** Сбросить кэш заголовков локальных логов (тесты, смена домашнего каталога). */
export function clearLocalHeaderCache() {
  localHeaderCache.clear()
}

/** Размер кэша заголовков локальных логов — для тестов/диагностики. */
export function localHeaderCacheSize() {
  return localHeaderCache.size
}

/** Счётчики чтений и размер кэша метаданных. */
export function storeStats() {
  return { ...storeCounters, mirrorCacheSize: mirrorCache.size, mirrorCacheLimit, localHeaderCacheSize: localHeaderCache.size }
}

/** Обнулить счётчики (тесты и замеры). Кэш при этом остаётся. */
export function resetStoreStats() {
  for (const key of Object.keys(storeCounters)) storeCounters[key] = 0
}

/** Сбросить кэш метаданных зеркала (смена устройства/каталога, тесты). */
export function clearMirrorCache() {
  mirrorCache.clear()
}

/** Граница кэша метаданных: меньше — дешевле память (тесты используют малое значение). */
export function setMirrorCacheLimit(limit) {
  if (!Number.isFinite(limit) || limit < 1) return mirrorCacheLimit
  mirrorCacheLimit = Math.trunc(limit)
  trimMirrorCache()
  return mirrorCacheLimit
}

function trimMirrorCache() {
  while (mirrorCache.size > mirrorCacheLimit) {
    const oldest = mirrorCache.keys().next()
    if (oldest.done) break
    mirrorCache.delete(oldest.value)
    storeCounters.metadataEvictions += 1
  }
}

const mirrorHeaderCounters = {
  headerReads: 'headerReads',
  headerBytes: 'headerBytes',
  fullReads: 'mirrorFullReads',
  fullBytes: 'mirrorFullBytes',
}

/**
 * Заголовок лога из начала файла: читаем префикс и увеличиваем его, пока
 * первый zstd-фрейм не разберётся. Обычно хватает 512 байт — весь лог не читаем.
 * Если префикс не помог (очень странный лог), дочитываем файл целиком: так
 * список не молча теряет сессию.
 */
async function readLogHeaderPrefix(path, size, counters) {
  const handle = await open(path, 'r')
  try {
    for (const step of HEADER_READ_STEPS) {
      const length = Math.min(size, step)
      if (length <= 0) return undefined
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, 0)
      storeCounters[counters.headerReads] += 1
      storeCounters[counters.headerBytes] += length
      const parsed = readHeader(buffer)
      if (parsed !== undefined) return parsed.header
      if (length >= size) break
    }
  } finally {
    await handle.close().catch(() => {})
  }
  const bytes = await readFile(path)
  storeCounters[counters.fullReads] += 1
  storeCounters[counters.fullBytes] += bytes.length
  const parsed = readHeader(bytes)
  return parsed?.header
}

async function readMirrorHeader(path, size) {
  return readLogHeaderPrefix(path, size, mirrorHeaderCounters)
}

function cacheMirrorEntry(path, entry) {
  // Map помнит порядок вставки: переставляем в конец, чтобы давно не
  // прочитанные записи уходили первыми (простое LRU).
  mirrorCache.delete(path)
  mirrorCache.set(path, entry)
  trimMirrorCache()
}

function mirrorSessionEntry(meta, withBytes) {
  const session = {
    id: meta.id,
    cwd: meta.cwd,
    path: meta.path,
    dir: meta.dir,
    size: meta.size,
    mtimeMs: meta.mtimeMs,
    // Разобранный заголовок: /state считает субагентов без чтения лога.
    header: meta.header,
    parent: typeof meta.header?.parentSession === 'string' ? normalizeUnicode(meta.header.parentSession) : '',
    isFork: isForkHeader(meta.header),
  }
  if (withBytes) {
    let bytes
    Object.defineProperty(session, 'bytes', {
      enumerable: false,
      configurable: true,
      get() {
        if (bytes === undefined) {
          bytes = readFileSync(meta.path)
          storeCounters.mirrorFullReads += 1
          storeCounters.mirrorFullBytes += bytes.length
        }
        return bytes
      },
    })
    // Освободить закешированные байты: долгие проходы (pull) читают лог каждой
    // сессии один раз и отпускают память, а не держат весь проект в ОЗУ.
    Object.defineProperty(session, 'releaseBytes', {
      enumerable: false,
      configurable: true,
      value() {
        bytes = undefined
      },
    })
  }
  return session
}

async function listMirrorSessionMetadata(repoDir, projectId, withBytes) {
  const root = join(repoDir, 'sessions', projectId)
  const result = []
  storeCounters.mirrorLists += 1
  for (const entry of await listDir(root)) {
    if (!entry.isDirectory()) continue
    // Облачные клиенты создают «конфликтующие копии» при одновременной записи:
    // такие каталоги — мусор, а не сессии.
    if (/конфликт|conflicted copy|conflict copy/i.test(entry.name)) continue
    const dir = join(root, entry.name)
    const path = join(dir, LOG_NAME)
    let info
    try {
      info = await stat(path)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    let meta = mirrorCache.get(path)
    if (meta === undefined || meta.mtimeMs !== info.mtimeMs || meta.size !== info.size) {
      const header = await readMirrorHeader(path, info.size).catch(() => undefined)
      if (header === undefined || header === null
        || typeof header.id !== 'string' || header.id === ''
        || typeof header.cwd !== 'string') {
        mirrorCache.delete(path)
        continue
      }
      meta = {
        id: normalizeUnicode(header.id),
        cwd: header.cwd,
        header,
        mtimeMs: info.mtimeMs,
        size: info.size,
        path,
        dir,
      }
      storeCounters.metadataMisses += 1
      cacheMirrorEntry(path, meta)
    } else {
      storeCounters.metadataHits += 1
      // LRU: прочитанный элемент снова становится «свежим».
      mirrorCache.delete(path)
      mirrorCache.set(path, meta)
    }
    storeCounters.mirrorEntries += 1
    result.push(mirrorSessionEntry(meta, withBytes))
  }
  return result
}

/**
 * Сессии проекта в зеркале: id, cwd (нейтральный), размер, mtime и заголовок.
 * Байты лога — лениво через `session.bytes`: без обращения к свойству файл
 * не читается. Заголовок перечитывается только при изменении файла
 * (path + mtime + size).
 */
export async function listMirrorSessions(repoDir, projectId, options = {}) {
  return listMirrorSessionMetadata(repoDir, projectId, options.bytes !== false)
}

/**
 * То же, но строго метаданные: без ленивых `bytes`. Для снапшота состояния и
 * подписи кэша, где байты логов заведомо не нужны.
 */
export async function listMirrorSessionsCached(repoDir, projectId) {
  return listMirrorSessionMetadata(repoDir, projectId, false)
}

export function isLocked(sessionDir) {
  return existsSync(join(sessionDir, 'session.lock'))
}

export function sessionsOfProject(sessions, projectPath) {
  return sessions.filter(session => samePath(session.cwd, projectPath))
}

export function localSessionDir(home, cwd, sessionId) {
  // Каталог, созданный на macOS из NFD-пути/id, находится по NFC-запросу;
  // для новой сессии возвращается канонический путь, который можно создавать.
  return resolveExistingPath(join(home, 'sessions', projectKey(cwd), encodeSegment(sessionId)))
}
